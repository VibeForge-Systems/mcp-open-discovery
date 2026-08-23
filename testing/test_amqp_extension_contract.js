'use strict';

// The AMQP extension-transport contract, pinned. docs/AMQP_SESSION_MODEL.md §6 is the normative
// text; this file is the part of it that fails a build.
//
// WHY THIS FILE EXISTS. MCP 2026-07-28 removes protocol-level sessions and the HTTP path follows
// it. AMQP is this project's own transport and the spec decides nothing for it, so on 2026-08-19
// the maintainer ratified Option 3 of that document: AMQP is a formal EXTENSION TRANSPORT with its
// own session semantics. Nothing changed in the code, because the measured finding (§1) was that
// AMQP is ALREADY sessionless per request at the wire level — every message carries its own
// correlation context (`replyTo`, `correlationId`), and the identifier the code calls `sessionId`
// never appears on the wire, is never negotiated, and gates nothing.
//
// The failure mode the decision exists to prevent is someone later reading the sessionless HTTP
// path, assuming house style, and half-migrating AMQP — landing back in the window where the
// cross-client response leak (`amqp-routing-store-id-collision`, fixed in `7ba522f`) was live.
// That someone is, by construction, a person who did not read the prose. So §7 of the document
// asks for pins: a sessionless-by-assumption edit must fail a NAMED ASSERTION instead of shipping.
// Every case below cites the §6 clause it carries; the last two cases pin the document itself, so
// the citations cannot rot into fiction.
//
// NO BROKER. Not one case here dials AMQP. The transport is driven through a mock channel exactly
// as testing/test_amqp_transport.js drives it (that file's header explains why the fixed
// 'test.queue'/'test.exchange' literals are safe: `_connectFn` replaces amqplib.connect wholesale,
// so the names never leave the process), plus static assertions against the COMPILED declaration
// output — the pattern of testing/test_ordering_contract.js and
// testing/test_marketplace_signature_provenance.js. The mock is a local copy rather than an import
// because the sibling exports nothing; keeping it local also means a change to the smoke suite's
// fixture cannot silently move what this contract pins.
//
// WHAT IS DELIBERATELY NOT PINNED HERE, because a mock cannot honestly prove it:
//
//   - §6.1 "Exactly one AMQP-enabled server may serve a given exchange." Two processes and a real
//     topic exchange are the only way to observe the double-answer. Broker-gated work; see §7.
//   - §6.6 broker-side expiry. The queue ARGUMENTS (`x-message-ttl`, `x-expires`) are pinned below
//     as declared, but whether the broker honours them is the broker's behaviour, not this repo's.
//   - §6.6 "on endpoint recovery, in-flight requests are never answered." That is adapter-level
//     orchestration; testing/test_amqp_transport.js already pins the per-attach transport/server
//     replacement the property follows from.
//
// Every literal here is synthetic: no real host, address, credential or queue name appears.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const DIST_AMQP = path.join(REPO, 'dist-ts', 'src', 'transports', 'amqp');
const SRC_AMQP = path.join(REPO, 'src', 'transports', 'amqp');
const TRANSPORT_DTS = path.join(DIST_AMQP, 'amqp-server-transport.d.ts');
const TRANSPORT_SRC = path.join(SRC_AMQP, 'amqp-server-transport.ts');
const CONTRACT_DOC = path.join(REPO, 'docs', 'AMQP_SESSION_MODEL.md');
const LEAK_GUARD_SUITE = path.join(REPO, 'testing', 'test_amqp_transport.js');

if (!fs.existsSync(TRANSPORT_DTS)) {
  console.error(`FAIL test_amqp_extension_contract: ${TRANSPORT_DTS} is missing. Run \`npm run build:ts\` first.`);
  process.exit(1);
}

// PRESENCE IS NOT FRESHNESS, and the difference is not cosmetic. tsc never cleans its outDir —
// tsconfig.json sets no `incremental`, and neither package.json nor .vibeforge/gates.yaml has a
// clean step — so renaming the transport module leaves the OLD dist-ts output behind forever.
// Every pin in this file, and testing/test_amqp_transport.js beside it, would then keep reading a
// build artefact that no source emits: all twelve cases go green over a live §6 violation, even
// after a full `npm run build:ts`, which is exactly what the bar's ci-suite runs. So refuse to
// test dead code. First the module this file is about, by name...
if (!fs.existsSync(TRANSPORT_SRC)) {
  console.error(
    `FAIL test_amqp_extension_contract: ${TRANSPORT_DTS} exists but ${TRANSPORT_SRC} does not. The compiled ` +
      `declarations this file pins are a stale orphan of a renamed or deleted module, so every assertion below ` +
      `would be testing dead code. Run \`rm -rf dist-ts && npm run build:ts\`, and repoint this suite at the ` +
      `module's new name.`,
  );
  process.exit(1);
}

// ...then the same rule for the rest of the AMQP output, so a sibling module cannot rot silently
// either.
const orphans = fs
  .readdirSync(DIST_AMQP)
  .filter((entry) => entry.endsWith('.js'))
  .filter((entry) => !fs.existsSync(path.join(SRC_AMQP, `${entry.slice(0, -'.js'.length)}.ts`)));
if (orphans.length > 0) {
  console.error(
    `FAIL test_amqp_extension_contract: ${DIST_AMQP} still holds ${orphans.join(', ')}, which nothing in ` +
      `${SRC_AMQP} emits. tsc does not clean its outDir, so these are stale artefacts of a renamed or deleted ` +
      `module. Run \`rm -rf dist-ts && npm run build:ts\`.`,
  );
  process.exit(1);
}

const { AmqpServerTransport } = require('../dist-ts/src/transports/amqp/amqp-server-transport.js');

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

// --- mock broker ------------------------------------------------------------------------------

function createMockChannel() {
  const consumers = new Map();
  const events = new Map();

  return {
    published: [],
    sentToQueue: [],
    assertedExchanges: [],
    assertedQueues: [],
    bindings: [],
    acked: [],
    nacked: [],
    on(event, listener) {
      events.set(event, listener);
    },
    async prefetch() {},
    async assertExchange(exchange, type, options) {
      this.assertedExchanges.push({ exchange, type, options });
    },
    async assertQueue(queue, options) {
      this.assertedQueues.push({ queue, options });
      return { queue };
    },
    async bindQueue(queue, exchange, pattern) {
      this.bindings.push({ queue, exchange, pattern });
    },
    async consume(queue, handler) {
      consumers.set(queue, handler);
      return { consumerTag: `consumer-${queue}` };
    },
    publish(exchange, routingKey, content, options) {
      this.published.push({ exchange, routingKey, content, options });
      return true;
    },
    sendToQueue(queue, content, options) {
      this.sentToQueue.push({ queue, content, options });
      return true;
    },
    ack(message) {
      this.acked.push(message);
    },
    nack(message, allUpTo, requeue) {
      this.nacked.push({ message, allUpTo, requeue });
    },
    async close() {},
    deliver(queue, content, properties = {}) {
      const handler = consumers.get(queue);
      if (!handler) {
        throw new Error(`No consumer registered for ${queue}`);
      }
      handler({ content, properties });
    },
  };
}

function createMockConnection(channel) {
  return {
    async createChannel() {
      return channel;
    },
    on() {},
    async close() {},
  };
}

async function startTransport(options = {}) {
  const channel = createMockChannel();
  const connection = createMockConnection(channel);
  const transport = new AmqpServerTransport({
    amqpUrl: 'amqp://guest:guest@localhost:5672',
    exchangeName: 'test.exchange',
    queuePrefix: 'test.queue',
    ...options,
  });
  transport._connectFn = async () => connection;
  await transport.start();
  const queueName = `test.queue.requests.${transport.sessionId}`;
  return { transport, channel, queueName };
}

const encode = (message) => Buffer.from(JSON.stringify(message));

// Every byte and property this endpoint hands the broker, in one flat list, so a pin can ask
// "does X ever leave the process?" without knowing which publish path carried it.
function outboundSurface(channel) {
  const surface = [];
  for (const entry of channel.published) {
    surface.push({ what: `publish(${entry.routingKey}) payload`, text: entry.content.toString('utf8') });
    surface.push({ what: `publish(${entry.routingKey}) routing key`, text: entry.routingKey });
    surface.push({ what: `publish(${entry.routingKey}) exchange`, text: String(entry.exchange) });
    surface.push({ what: `publish(${entry.routingKey}) properties`, text: JSON.stringify(entry.options ?? {}) });
  }
  for (const entry of channel.sentToQueue) {
    surface.push({ what: `sendToQueue(${entry.queue}) payload`, text: entry.content.toString('utf8') });
    surface.push({ what: `sendToQueue(${entry.queue}) queue`, text: String(entry.queue) });
    surface.push({ what: `sendToQueue(${entry.queue}) properties`, text: JSON.stringify(entry.options ?? {}) });
  }
  return surface;
}

// AMQP topic pattern -> RegExp. '*' is exactly one word, '#' is zero or more words, '.' separates.
// '#' matching zero words has to swallow the separator in front of it, so 'mcp.request.#' matches
// 'mcp.request' as well as 'mcp.request.tools.list'.
function topicPatternToRegExp(pattern) {
  const body = pattern
    .split('.')
    .map((word) => (word === '#' ? '#' : word === '*' ? '[^.]+' : word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('\\.')
    .replace(/\\\.#/g, '(?:\\..*)?')
    .replace(/^#/, '.*');
  return new RegExp(`^${body}$`);
}

// Read the WHOLE declared type of a .d.ts parameter, from the colon to the top-level comma or
// closing paren, with whitespace collapsed. A regex that stops at the first identifier reads
// `JsonRpcNotification` out of `JsonRpcNotification | { id: string | number; ... }` and so lets
// the smallest, most natural widening of a signature through; the scanner below reads the union
// whole. Depth is tracked over (), [], {} and <> so a generic or an inline object literal cannot
// end the parameter early; `=>` is not a closing angle bracket.
function readParameterType(declarations, fromIndex, parameterPrefix) {
  const head = declarations.indexOf(parameterPrefix, fromIndex);
  if (head === -1) {
    return null;
  }
  const openers = { '(': true, '[': true, '{': true, '<': true };
  const closers = { ')': true, ']': true, '}': true, '>': true };
  let depth = 0;
  let text = '';
  for (let i = head + parameterPrefix.length; i < declarations.length; i += 1) {
    const character = declarations[i];
    if (depth === 0 && (character === ',' || character === ')')) {
      return text.replace(/\s+/g, ' ').trim();
    }
    if (openers[character]) {
      depth += 1;
    } else if (closers[character] && !(character === '>' && declarations[i - 1] === '=')) {
      depth -= 1;
    }
    text += character;
  }
  return null;
}

// --- §6.1 the endpoint ------------------------------------------------------------------------

// One endpoint per process: one exclusive, auto-deleting queue, bound to exactly the two inbound
// namespaces. The binding SET is asserted whole (not `includes`), because the contract's
// "notifications are broadcast" clause (§6.4) only holds while the endpoint refuses to consume its
// own outbound namespace, and a third binding is how that stops being true.
async function testEndpointShapeIsOneExclusiveQueue() {
  const { transport, channel, queueName } = await startTransport();
  try {
    assert.equal(channel.assertedQueues.length, 1, 'the endpoint must assert exactly one queue (§6.1)');
    const [queue] = channel.assertedQueues;
    assert.equal(queue.queue, queueName, 'the endpoint queue is named ${queuePrefix}.requests.${sessionId} (§6.1)');
    assert.equal(queue.options.exclusive, true, 'the endpoint queue must be exclusive (§6.1)');
    assert.equal(queue.options.autoDelete, true, 'the endpoint queue must be auto-deleting (§6.1)');
    assert.equal(queue.options.durable, false, 'the endpoint queue must not be durable (§6.1)');

    assert.equal(channel.assertedExchanges.length, 1, 'the endpoint must assert exactly one exchange (§6.1)');
    assert.equal(channel.assertedExchanges[0].exchange, 'test.exchange.mcp.routing');
    assert.equal(channel.assertedExchanges[0].type, 'topic', 'the routing exchange must be a topic exchange (§6.1)');

    const patterns = channel.bindings.map((binding) => binding.pattern).sort();
    assert.deepEqual(
      patterns,
      ['mcp.client-notification.#', 'mcp.request.#'],
      'the endpoint binds exactly the request and client-notification namespaces, and nothing else (§6.1)',
    );
  } finally {
    await transport.close();
  }
}

// --- §6.2 / §1 the central finding: sessionId is server-internal --------------------------------

// THE pin. `sessionId` names the queue and prefixes the internal correlation id, and neither of
// those may reach a client: the response path rewrites the internal id back to the client's own id
// before publishing. Drive a full conversation — initialize, a second request, a broadcast
// notification — and assert the identifier appears in NO outbound byte, property or routing key.
//
// Mutating `handleResponseMessage` to publish the internal id it looked up (the obvious
// "simplification" once someone decides the rewrite is session cruft) fails this case.
async function testSessionIdNeverReachesTheWire() {
  const { transport, channel, queueName } = await startTransport();
  try {
    const received = [];
    transport.onmessage = (message) => received.push(message);

    channel.deliver(queueName, encode({ jsonrpc: '2.0', id: 1, method: 'initialize' }), {
      correlationId: 'corr-a',
      replyTo: 'reply.a',
    });
    channel.deliver(queueName, encode({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), {
      correlationId: 'corr-b',
      replyTo: 'reply.b',
    });
    assert.equal(received.length, 2, 'both requests should reach onmessage');

    await transport.send({ jsonrpc: '2.0', id: received[0].id, result: {} }, { relatedRequestId: received[0].id });
    await transport.send({ jsonrpc: '2.0', id: received[1].id, result: {} }, { relatedRequestId: received[1].id });
    await transport.send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });

    const { sessionId } = transport;
    assert.ok(sessionId && sessionId.length > 0, 'the transport must have a sessionId to test against');
    // It is genuinely internal: the server DOES see it, prefixed onto the internal request id.
    assert.ok(
      received.some((message) => String(message.id).includes(sessionId)),
      'the internal request id is where sessionId is used, so this pin is testing something real',
    );

    for (const entry of outboundSurface(channel)) {
      assert.ok(
        !entry.text.includes(sessionId),
        `sessionId must never appear on the wire (§6.2), but it is in ${entry.what}`,
      );
    }
    assert.ok(channel.sentToQueue.length + channel.published.length > 0, 'the outbound surface must not be empty');
  } finally {
    await transport.close();
  }
}

// §6.2: the response carries the client's own JSON-RPC id and correlationId, and NOTHING that
// looks like a session handle. The property set is asserted whole: an `mcp-session-id` header
// bolted onto the reply — the reflex of anyone porting HTTP session code — fails here by name.
async function testResponseCarriesOnlyPerRequestCorrelation() {
  const { transport, channel, queueName } = await startTransport();
  try {
    let internalId = null;
    transport.onmessage = (message) => {
      internalId = message.id;
    };

    channel.deliver(queueName, encode({ jsonrpc: '2.0', id: 7, method: 'tools/list' }), {
      correlationId: 'corr-only',
      replyTo: 'reply.only',
    });
    await transport.send({ jsonrpc: '2.0', id: internalId, result: { ok: true } }, { relatedRequestId: internalId });

    assert.equal(channel.sentToQueue.length, 1, 'exactly one response should be published (§6.2)');
    const [response] = channel.sentToQueue;
    assert.equal(response.queue, 'reply.only', 'the response is published to the request replyTo (§6.2)');
    assert.equal(response.options.correlationId, 'corr-only', 'the response carries the request correlationId (§6.2)');
    assert.equal(JSON.parse(response.content.toString()).id, 7, 'the response carries the client JSON-RPC id (§6.2)');
    assert.deepEqual(
      Object.keys(response.options).sort(),
      ['contentType', 'correlationId', 'persistent'],
      'no identifier beyond per-request correlation may ride on a response (§6.2)',
    );
  } finally {
    await transport.close();
  }
}

// §6.2 tail: "Requests without both properties receive no response." The request is still served —
// there is no gate — but the endpoint has nowhere to send the answer and says so instead of
// guessing. Guessing is what a shared reply channel keyed by client id would do, and that is the
// leak of §2 rebuilt.
async function testUncorrelatedRequestIsNeverAnswered() {
  const { transport, channel, queueName } = await startTransport();
  try {
    const received = [];
    transport.onmessage = (message) => received.push(message);

    // replyTo but no correlationId.
    channel.deliver(queueName, encode({ jsonrpc: '2.0', id: 11, method: 'tools/list' }), { replyTo: 'reply.orphan' });
    // correlationId but no replyTo.
    channel.deliver(queueName, encode({ jsonrpc: '2.0', id: 12, method: 'tools/list' }), { correlationId: 'corr-x' });

    assert.equal(received.length, 2, 'an uncorrelated request is still served — there is no gate (§6.3)');
    assert.deepEqual(
      received.map((message) => message.id),
      [11, 12],
      'an uncorrelated request keeps its own id: no routing entry was created for it (§6.2)',
    );

    for (const message of received) {
      await assert.rejects(
        () => transport.send({ jsonrpc: '2.0', id: message.id, result: {} }, { relatedRequestId: message.id }),
        /No routing info for related request/,
        'a request without both replyTo and correlationId must not be answerable (§6.2)',
      );
    }
    assert.equal(channel.sentToQueue.length, 0, 'no response may be published for an uncorrelated request (§6.2)');
  } finally {
    await transport.close();
  }
}

// §6.2: correlation is per REQUEST, so its routing entry is consumed by the one response it
// belongs to. A surviving entry is a reply address left lying around for whatever quotes that id
// next — the shape of the cross-client leak, one step removed.
async function testRoutingEntryIsConsumedExactlyOnce() {
  const { transport, channel, queueName } = await startTransport();
  try {
    let internalId = null;
    transport.onmessage = (message) => {
      internalId = message.id;
    };

    channel.deliver(queueName, encode({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), {
      correlationId: 'corr-once',
      replyTo: 'reply.once',
    });
    await transport.send({ jsonrpc: '2.0', id: internalId, result: { first: true } }, { relatedRequestId: internalId });

    await assert.rejects(
      () =>
        transport.send({ jsonrpc: '2.0', id: internalId, result: { second: true } }, { relatedRequestId: internalId }),
      /No routing info for related request/,
      'a routing entry must be consumed by exactly one response (§6.2)',
    );
    assert.equal(channel.sentToQueue.length, 1, 'a consumed correlation must not publish a second time (§6.2)');
  } finally {
    await transport.close();
  }
}

// --- §6.3 no protocol session -------------------------------------------------------------------

// The whole point of the ratification, stated as behaviour: the endpoint negotiates nothing at
// start, and serves a request that no `initialize` preceded. §7.3 names this as currently true and
// untested.
async function testRequestIsServedWithNoPriorInitialize() {
  const { transport, channel, queueName } = await startTransport();
  try {
    assert.equal(channel.published.length, 0, 'the endpoint performs no session handshake at start (§6.3)');
    assert.equal(channel.sentToQueue.length, 0, 'the endpoint sends nothing to any queue at start (§6.3)');

    let internalId = null;
    transport.onmessage = (message) => {
      internalId = message.id;
    };

    // The first message this endpoint ever sees, and it is not an initialize.
    channel.deliver(queueName, encode({ jsonrpc: '2.0', id: 99, method: 'tools/list' }), {
      correlationId: 'corr-first',
      replyTo: 'reply.first',
    });
    assert.notEqual(internalId, null, 'a request with no prior initialize must be served (§6.3)');

    await transport.send({ jsonrpc: '2.0', id: internalId, result: { tools: [] } }, { relatedRequestId: internalId });
    assert.equal(channel.sentToQueue.length, 1, 'a request with no prior initialize must be answered (§6.3)');
    assert.equal(channel.sentToQueue[0].queue, 'reply.first', 'the answer goes to the replyTo of that request (§6.3)');
    assert.equal(
      JSON.parse(channel.sentToQueue[0].content.toString()).id,
      99,
      'the answer carries the client JSON-RPC id, with no initialize having happened (§6.3)',
    );
  } finally {
    await transport.close();
  }
}

// --- §6.4 notifications are broadcast -----------------------------------------------------------

// Progress is the tempting one: the requester's replyTo is RIGHT THERE in the routing store, so
// "route progress to the requester" looks like a fix rather than a contract change. It is a
// contract change (§6.4: there is no per-client addressing), and it also consumes the correlation
// the eventual response needs — which is why the third assertion is here.
async function testNotificationsAreBroadcastNotAddressed() {
  const { transport, channel, queueName } = await startTransport();
  try {
    let internalId = null;
    transport.onmessage = (message) => {
      internalId = message.id;
    };

    channel.deliver(queueName, encode({ jsonrpc: '2.0', id: 5, method: 'tools/call' }), {
      correlationId: 'corr-prog',
      replyTo: 'reply.prog',
    });

    await transport.send(
      { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1, total: 2 } },
      { relatedRequestId: internalId },
    );

    assert.equal(channel.sentToQueue.length, 0, 'a progress notification must not be addressed to a replyTo (§6.4)');
    assert.equal(channel.published.length, 1, 'a progress notification must be published, not dropped (§6.4)');
    assert.equal(
      channel.published[0].routingKey,
      'mcp.server-notification.notifications.progress',
      'server notifications publish under the broadcast namespace (§6.4)',
    );
    assert.equal(channel.published[0].exchange, 'test.exchange.mcp.routing');

    await transport.send({ jsonrpc: '2.0', id: internalId, result: {} }, { relatedRequestId: internalId });
    assert.equal(channel.sentToQueue.length, 1, 'a broadcast notification must not consume the request routing entry');
    assert.equal(channel.sentToQueue[0].queue, 'reply.prog');
  } finally {
    await transport.close();
  }
}

// --- §6.5 no server-initiated requests ----------------------------------------------------------

// Two independent statements of "sampling and elicitation are not available over this transport":
// the adapter's send signature admits only notifications, and a request-shaped outbound message
// has no namespace of its own — it routes straight back onto the endpoint's own queue. Adding
// sampling means adding an outbound request namespace, which fails the second assertion and sends
// the author to §6.5 to amend it, which is the entire mechanism this file is.
async function testNoServerInitiatedRequestPath() {
  const declarations = fs.readFileSync(TRANSPORT_DTS, 'utf8');
  const adapterIndex = declarations.indexOf('declare class NativeAmqpRuntimeAdapter');
  assert.notEqual(adapterIndex, -1, 'NativeAmqpRuntimeAdapter must exist in the compiled declarations');
  const sendParameterType = readParameterType(declarations, adapterIndex, 'send(message:');
  assert.notEqual(sendParameterType, null, 'NativeAmqpRuntimeAdapter must declare a send(message: ...) method');
  // The whole declared type, not its first identifier: widening this to
  // `JsonRpcNotification | { jsonrpc: '2.0'; id: ...; method: string }` is a smaller edit than
  // introducing a named alias, and it is exactly the edit §6.5 exists to stop.
  assert.equal(
    sendParameterType,
    'JsonRpcNotification',
    'the AMQP adapter must accept only notifications, never server-initiated requests (§6.5)',
  );

  const { transport, channel } = await startTransport();
  try {
    await transport.send({ jsonrpc: '2.0', id: 'srv-1', method: 'sampling/createMessage', params: {} });
    assert.equal(channel.published.length, 1, 'the outbound message should have been published somewhere');
    const routingKey = channel.published[0].routingKey;
    const ownBindings = channel.bindings.map((binding) => binding.pattern);
    assert.ok(
      ownBindings.some((pattern) => topicPatternToRegExp(pattern).test(routingKey)),
      `a server-initiated request has no outbound namespace: '${routingKey}' must still land on the endpoint's own ` +
        `queue, so sampling/elicitation stay structurally absent (§6.5)`,
    );
  } finally {
    await transport.close();
  }
}

// --- §6.6 delivery bounds -------------------------------------------------------------------

// Oversize, unparseable and JSON-RPC-invalid messages are DROPPED: nacked without requeue, never
// forwarded, never dead-lettered. "Dropped" is a promise to the client (it owns timeout and retry),
// so requeue:true — which would redeliver a poison message forever — is a contract change.
async function testUndeliverableMessagesAreDroppedNotRequeued() {
  const { transport, channel, queueName } = await startTransport({ maxMessageSize: 128 });
  try {
    const received = [];
    transport.onmessage = (message) => received.push(message);

    channel.deliver(
      queueName,
      encode({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { pad: 'x'.repeat(200) } }),
      {
        correlationId: 'corr-big',
        replyTo: 'reply.big',
      },
    );
    channel.deliver(queueName, Buffer.from('{not json'), { correlationId: 'corr-bad', replyTo: 'reply.bad' });
    channel.deliver(queueName, encode({ id: 2, method: 'tools/list' }), {
      correlationId: 'corr-nover',
      replyTo: 'reply.nover',
    });

    assert.equal(received.length, 0, 'oversize, unparseable and invalid messages must never reach the server (§6.6)');
    assert.equal(channel.nacked.length, 3, 'each undeliverable message must be nacked (§6.6)');
    assert.ok(
      channel.nacked.every((entry) => entry.requeue === false),
      'an undeliverable message must be dropped, never requeued (§6.6)',
    );
    assert.equal(channel.acked.length, 0, 'an undeliverable message must not be acked (§6.6)');
    assert.equal(channel.sentToQueue.length, 0, 'a dropped message must produce no response (§6.6)');
  } finally {
    await transport.close();
  }
}

// §6.6 the declared bounds themselves. Defaults are part of the contract text (1 h message TTL,
// 2 h queue TTL) and a dead-letter exchange is explicitly absent — a DLX would make "dropped" a lie.
async function testDeclaredDeliveryBounds() {
  const { transport, channel } = await startTransport();
  try {
    const args = channel.assertedQueues[0].options.arguments;
    assert.equal(args['x-message-ttl'], 3600000, 'the default message TTL is 1 h (§6.6)');
    assert.equal(args['x-expires'], 7200000, 'the default endpoint queue TTL is 2 h (§6.6)');
    assert.ok(
      !Object.keys(args).some((key) => key.startsWith('x-dead-letter')),
      'the endpoint queue must declare no dead-letter exchange (§6.6)',
    );
  } finally {
    await transport.close();
  }
}

// --- §7.2 the leak guard, and §6 the document ---------------------------------------------------

// Strip line and block comments, quote-aware, so a brace or an identifier inside a comment cannot
// be mistaken for code. Line structure is preserved.
function stripComments(source) {
  let out = '';
  let quote = null;
  for (let i = 0; i < source.length; i += 1) {
    const character = source[i];
    if (quote) {
      out += character;
      if (character === '\\') {
        out += source[i + 1] ?? '';
        i += 1;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
      out += character;
      continue;
    }
    if (character === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end - 1;
      continue;
    }
    if (character === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    out += character;
  }
  return out;
}

// The body of the function declared at `declarationIndex`, by brace matching from its first '{'.
// Quote-aware, so a brace inside a string literal cannot close the body early.
function readFunctionBody(source, declarationIndex) {
  if (declarationIndex === -1) {
    return null;
  }
  const open = source.indexOf('{', declarationIndex);
  if (open === -1) {
    return null;
  }
  let depth = 0;
  let quote = null;
  for (let i = open; i < source.length; i += 1) {
    const character = source[i];
    if (quote) {
      if (character === '\\') {
        i += 1;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
      continue;
    }
    if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open + 1, i);
      }
    }
  }
  return null;
}

// The FIRST argument of every assert.* call in a body, as collapsed text — the SUBJECT of the
// assertion, not its message. Reading the subject is the only thing that tells a real check apart
// from `assert.ok(true, '<the same message as before>')`.
function assertionSubjects(body) {
  const subjects = [];
  const call = /\bassert\.(\w+)\s*\(/g;
  let match;
  while ((match = call.exec(body)) !== null) {
    let depth = 0;
    let quote = null;
    let text = '';
    for (let i = call.lastIndex; i < body.length; i += 1) {
      const character = body[i];
      if (quote) {
        text += character;
        if (character === '\\') {
          text += body[i + 1] ?? '';
          i += 1;
        } else if (character === quote) {
          quote = null;
        }
        continue;
      }
      if (character === "'" || character === '"' || character === '`') {
        quote = character;
        text += character;
        continue;
      }
      if (depth === 0 && (character === ',' || character === ')')) {
        break;
      }
      if (character === '(' || character === '[' || character === '{') {
        depth += 1;
      } else if (character === ')' || character === ']' || character === '}') {
        depth -= 1;
      }
      text += character;
    }
    subjects.push(text.replace(/\s+/g, ' ').trim());
  }
  return subjects;
}

// A subject that is a bare literal asserts nothing about the code under test.
const VACUOUS_SUBJECT = /^(?:true|false|null|undefined|-?\d+(?:\.\d+)?|'[^']*'|"[^"]*"|`[^`]*`)$/;

// How much the guard asserted when this pin was written. Named so an amendment that genuinely
// needs to change the guard has one number to move, in the same commit that amends §7.2.
const LEAK_GUARD_ASSERTION_FLOOR = 9;

// §7.2: "Any future PR that must edit testResponseRoutingRewritesIdAndAvoidsCollision is prima
// facie the half-migration this document forbids and needs this file amended first." That sentence
// is unenforceable as prose, so it is enforced here. This is not a second copy of the behaviour —
// the guard proves it, and §6.2 above pins it independently — it is a floor under the guard's
// EXISTENCE, in the manner of testing/test_suite_coverage.js's MUST_EXIST list.
//
// What that floor has to be made of: this pin used to be `guard.includes(needle)` over four
// literal strings, three of which were assertion MESSAGES. That is wrong in both directions. It
// stayed green when the guard was dropped from main() and when its checks were replaced with
// `assert.ok(true, '<the same message>')` — the message literals survive both edits — and it went
// red on a pure reword, which is a real edit this project makes (commit 8e2e2b9 on this very
// branch fixed the grammar of two assertion messages). So read the guard's STRUCTURE instead: it
// must still be declared, must still be run, must still assert as much as it did about values the
// transport produced, and must still be the concurrent-clients scenario. Message text is free.
async function testCrossClientLeakGuardStillExists() {
  const GUARD = 'testResponseRoutingRewritesIdAndAvoidsCollision';
  const suite = stripComments(fs.readFileSync(LEAK_GUARD_SUITE, 'utf8'));
  const forbids =
    `editing the cross-client leak guard is the half-migration docs/AMQP_SESSION_MODEL.md §7.2 forbids, and ` +
    `needs that document amended first`;

  // 1. It still exists.
  const declaration = suite.indexOf(`async function ${GUARD}(`);
  assert.notEqual(declaration, -1, `testing/test_amqp_transport.js must still declare ${GUARD}() — ${forbids}`);
  const body = readFunctionBody(suite, declaration);
  assert.notEqual(body, null, `${GUARD}()'s body must be readable in testing/test_amqp_transport.js`);

  // 2. It is still RUN. A guard main() no longer calls is deleted in every sense that matters, and
  //    the suite around it still reports PASS, so nothing else notices.
  const mainBody = readFunctionBody(suite, suite.indexOf('async function main('));
  assert.notEqual(mainBody, null, 'testing/test_amqp_transport.js must still have a main() that runs its cases');
  assert.match(
    mainBody,
    new RegExp(`(?:^|[^\\w.$])${GUARD}\\s*\\(`),
    `testing/test_amqp_transport.js's main() must still call ${GUARD}() — a guard that never runs guards ` +
      `nothing, and ${forbids}`,
  );

  // 3. It still ASSERTS, about values the transport produced rather than about constants.
  const subjects = assertionSubjects(body);
  assert.ok(
    subjects.length >= LEAK_GUARD_ASSERTION_FLOOR,
    `${GUARD}() must still carry at least ${LEAK_GUARD_ASSERTION_FLOOR} assertions, and carries ` +
      `${subjects.length} — ${forbids}`,
  );
  assert.deepEqual(
    subjects.filter((subject) => VACUOUS_SUBJECT.test(subject)),
    [],
    `every assertion in ${GUARD}() must test a value the transport produced, not a constant: replacing a check ` +
      `with assert.ok(true, '<the same message>') neuters the guard while leaving its message text untouched, ` +
      `and ${forbids}`,
  );

  // 4. It is still the CONCURRENT-CLIENTS scenario — two deliveries under two different correlation
  //    contexts. That, not any particular literal, is the collision the guard exists to catch.
  const deliveries = body.match(/channel\.deliver\(/g) ?? [];
  assert.ok(
    deliveries.length >= 2,
    `${GUARD}() must still deliver at least two concurrent requests, and delivers ${deliveries.length} — ${forbids}`,
  );
  const correlationIds = new Set(body.match(/correlationId:\s*(?:'[^']*'|"[^"]*"|`[^`]*`)/g) ?? []);
  assert.ok(
    correlationIds.size >= 2,
    `${GUARD}() must still deliver those requests under at least two DIFFERENT correlation ids, and uses ` +
      `${correlationIds.size} — ${forbids}`,
  );
}

// The clause numbers cited all over this file are load-bearing: a reader who hits a failure is
// sent to §6.N. Pin that §6.N still says what the assertion thinks it says, and that the document
// still declares the ratified extension-transport status a reader arrives looking for.
async function testContractDocumentStillDeclaresTheClauses() {
  const doc = fs.readFileSync(CONTRACT_DOC, 'utf8');
  const header = doc.slice(0, doc.indexOf('## The question'));
  assert.match(header, /\*\*Status:\*\*\s*Ratified/, 'docs/AMQP_SESSION_MODEL.md must record the ratified status');
  assert.match(header, /extension transport/i, 'the document must declare AMQP a formal extension transport (§5)');

  const start = doc.indexOf('## 6. The extension contract');
  assert.notEqual(start, -1, 'docs/AMQP_SESSION_MODEL.md must still contain §6, the extension contract');
  const end = doc.indexOf('## 7.', start);
  assert.notEqual(end, -1, 'docs/AMQP_SESSION_MODEL.md must still contain §7');
  const section = doc.slice(start, end);

  const clauses = [
    'Endpoint, not session.',
    'Per-request correlation.',
    'No protocol session.',
    'Notifications are broadcast.',
    'No server-initiated requests.',
    'Delivery bounds.',
  ];
  clauses.forEach((title, index) => {
    const number = index + 1;
    assert.ok(
      section.includes(`${number}. **${title}**`),
      `§6.${number} must still be "${title}" — the assertions in this file cite it by number`,
    );
  });
}

async function main() {
  await check('§6.1 endpoint is one exclusive queue with exactly two bindings', testEndpointShapeIsOneExclusiveQueue);
  await check('§6.2 sessionId never reaches the wire', testSessionIdNeverReachesTheWire);
  await check('§6.2 a response carries only per-request correlation', testResponseCarriesOnlyPerRequestCorrelation);
  await check('§6.2 an uncorrelated request is never answered', testUncorrelatedRequestIsNeverAnswered);
  await check('§6.2 a routing entry is consumed exactly once', testRoutingEntryIsConsumedExactlyOnce);
  await check('§6.3 a request with no prior initialize is served', testRequestIsServedWithNoPriorInitialize);
  await check('§6.4 notifications are broadcast, never addressed', testNotificationsAreBroadcastNotAddressed);
  await check('§6.5 no server-initiated request path exists', testNoServerInitiatedRequestPath);
  await check('§6.6 undeliverable messages are dropped, not requeued', testUndeliverableMessagesAreDroppedNotRequeued);
  await check('§6.6 declared delivery bounds', testDeclaredDeliveryBounds);
  await check('§7.2 the cross-client leak guard still exists', testCrossClientLeakGuardStillExists);
  await check('§6 the contract document still declares the clauses', testContractDocumentStillDeclaresTheClauses);

  if (failures > 0) {
    console.error(`FAIL test_amqp_extension_contract (${failures} failing case(s))`);
    process.exit(1);
  }
  console.log('PASS test_amqp_extension_contract');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
