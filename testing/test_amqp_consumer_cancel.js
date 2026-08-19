'use strict';

// A broker can take our consumer away without closing anything.
//
// amqplib delivers that as a NULL message to the consume callback — its own source says so:
//   case defs.BasicCancel: // The broker can send this if e.g., the queue is deleted.
//     return this.emit('cancel', f.fields);
// which reaches handleCancel -> dispatchMessage(fields, null) -> unregisterConsumer.
//
// The callback used to be a bare `if (message) { ... }`, and the SILENCE was the defect. A
// basic.cancel closes neither the channel nor the connection, so neither the 'error' nor the
// 'close' listener fires, connectionState.connected stays true, and /health went on reporting
//
//     amqp: { connected: true, recovery: { state: 'idle' } }
//
// indefinitely, while the server could no longer receive a single MCP request over AMQP. A health
// field that says "connected" when nothing can arrive is worse than no field at all — it is the
// same class as a tool count that looked measured and was stale.
//
// WHY THE EXISTING AMQP SUITES MISSED IT, which is the more useful lesson: both
// test_amqp_health_recovery.js and test_amqp_transport.js replace the whole transport via
// adapter._transportFactory with a stub holding a local `connected` boolean. They assert the
// ADAPTER's plumbing and never execute the real consume callback, so the branch under test here
// had no coverage at all. This drives the REAL AmqpServerTransport through its _connectFn
// injection point with a fake broker — no network, no container, no ports.

const assert = require('node:assert/strict');
const path = require('node:path');

const { AmqpServerTransport } = require(
  path.resolve(__dirname, '..', 'dist-ts', 'src', 'transports', 'amqp', 'amqp-server-transport.js'),
);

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

// The smallest fake broker that satisfies connect(): it records the consume callback so the test
// can deliver a cancel through the real code path, and it deliberately stays OPEN afterwards —
// that openness is the whole point, since a channel/connection teardown would have been noticed.
function createFakeBroker() {
  const state = { consumeCallback: null, closed: false, listeners: {} };

  const channel = {
    assertExchange: async () => ({}),
    assertQueue: async () => ({ queue: 'test.requests' }),
    bindQueue: async () => ({}),
    prefetch: async () => ({}),
    publish: () => true,
    ack: () => {},
    nack: () => {},
    close: async () => {},
    on: (event, handler) => {
      state.listeners[`channel:${event}`] = handler;
    },
    consume: async (queue, callback) => {
      state.consumeCallback = callback;
      return { consumerTag: 'fake-consumer-tag' };
    },
  };

  const connection = {
    createChannel: async () => channel,
    close: async () => {
      state.closed = true;
    },
    on: (event, handler) => {
      state.listeners[`connection:${event}`] = handler;
    },
  };

  return { state, channel, connection };
}

async function buildStartedTransport() {
  const broker = createFakeBroker();
  const transport = new AmqpServerTransport({
    amqpUrl: 'amqp://fake',
    exchangeName: 'test.exchange',
    queuePrefix: 'test',
    // No reconnect storm during the test; one attempt is enough to observe the state change.
    maxReconnectAttempts: 1,
    reconnectDelay: 1000,
  });
  transport._connectFn = async () => broker.connection;
  await transport.start();
  return { transport, broker };
}

async function main() {
  await check('guard: the fake broker actually reaches the real consume callback', async () => {
    const { transport, broker } = await buildStartedTransport();
    assert.equal(typeof broker.state.consumeCallback, 'function', 'consume() must have been called with a callback');
    assert.equal(transport.getStatus().connected, true, 'a started transport reports connected');
    await transport.close();
  });

  await check('a broker cancel (null message) marks the transport NOT connected', async () => {
    // THE REGRESSION. Before the fix this assertion failed: connected stayed true forever.
    const { transport, broker } = await buildStartedTransport();
    assert.equal(transport.getStatus().connected, true, 'baseline');

    broker.state.consumeCallback(null);

    assert.equal(
      transport.getStatus().connected,
      false,
      'a cancelled consumer cannot receive requests, so the transport must not claim to be connected',
    );
    await transport.close();
  });

  await check('the cancel is reported as an error naming the queue and the cause', async () => {
    const { transport, broker } = await buildStartedTransport();
    const seen = [];
    transport.onerror = (error) => seen.push(error);

    broker.state.consumeCallback(null);

    assert.equal(seen.length, 1, `exactly one error should surface, got ${seen.length}`);
    assert.match(seen[0].message, /cancelled the consumer/i, 'must say what happened');
    assert.match(seen[0].message, /queue was deleted|operator policy/i, 'must offer the likely cause');
    assert.match(seen[0].message, /connection is still open/i, 'must explain why nothing else noticed');
    await transport.close();
  });

  await check('a real message still flows — the fix did not break the normal path', async () => {
    const { transport, broker } = await buildStartedTransport();
    // A non-null delivery must NOT be treated as a cancel.
    broker.state.consumeCallback({
      content: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })),
      properties: { replyTo: 'reply.q', correlationId: 'c1' },
      fields: { deliveryTag: 1 },
    });
    assert.equal(transport.getStatus().connected, true, 'an ordinary message must not disconnect the transport');
    await transport.close();
  });

  await check('a cancel during intentional shutdown is ignored', async () => {
    // close() sets `closing`. A cancel arriving then is expected, not a fault, and must not
    // schedule a reconnect against a transport that is going away.
    const { transport, broker } = await buildStartedTransport();
    const seen = [];
    transport.onerror = (error) => seen.push(error);
    await transport.close();

    broker.state.consumeCallback(null);
    assert.deepEqual(seen, [], 'a cancel during shutdown must not be reported as a transport error');
  });

  if (failures > 0) {
    console.error(`FAIL test_amqp_consumer_cancel (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_amqp_consumer_cancel');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
