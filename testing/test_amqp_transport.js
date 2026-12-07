// WHY THE FIXED NAMES BELOW ARE SAFE TO RUN CONCURRENTLY, since they look like
// they should not be: 'test.queue', 'test.exchange' and the amqp:// URL never
// reach a broker. Every case here injects either transport._connectFn (which
// replaces amqplib.connect wholesale) or adapter._transportFactory (which
// replaces the transport wholesale), so the names stay in-process — two runs
// have two sets of mock objects and nothing shared to collide over.
//
// A test that DOES open a real connection must not copy these literals: an
// exclusive queue is exclusive per broker, so a fixed name serializes the suite
// and fails as a transport error. testing/test_amqp_broker_smoke.js — the only
// file here that dials a broker — asserts an anonymous ('') server-named queue
// for exactly that reason.

const assert = require('node:assert/strict');

// The transport is the @vibeforge-systems/amqp-mcp-transport package
// (github.com/VibeForge-Systems/amqp-mcp-transport), not a file in this tree. These suites pin the
// behaviour this server relies on, against the installed copy.
const { AmqpServerTransport, NativeAmqpRuntimeAdapter } = require('@vibeforge-systems/amqp-mcp-transport');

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
    prefetchCount: null,
    on(event, listener) {
      events.set(event, listener);
    },
    emit(event, value) {
      const listener = events.get(event);
      if (listener) {
        listener(value);
      }
    },
    async prefetch(count) {
      this.prefetchCount = count;
    },
    async assertExchange(exchange, type, options) {
      this.assertedExchanges.push({ exchange, type, options });
    },
    async assertQueue(queue, options) {
      const resolvedQueue = queue || `amq.gen-${this.assertedQueues.length + 1}`;
      this.assertedQueues.push({ queue: resolvedQueue, options });
      return { queue: resolvedQueue };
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

function createMockConnection(channel, { emitCloseOnClose = false } = {}) {
  const events = new Map();
  return {
    async createChannel() {
      return channel;
    },
    on(event, listener) {
      events.set(event, listener);
    },
    emit(event, value) {
      const listener = events.get(event);
      if (listener) {
        listener(value);
      }
    },
    async close() {
      if (emitCloseOnClose) {
        this.emit('close');
      }
    },
  };
}

async function startTransport(options = {}) {
  const channel = createMockChannel();
  const connection = createMockConnection(channel, options.connectionOptions);
  const transport = new AmqpServerTransport({
    amqpUrl: 'amqp://guest:guest@localhost:5672',
    exchangeName: 'test.exchange',
    queuePrefix: 'test.queue',
    messageTTL: 60_000,
    queueTTL: 120_000,
  });
  transport._connectFn = async () => connection;
  await transport.start();
  return { transport, channel, connection };
}

async function testResponseRoutingRewritesIdAndAvoidsCollision() {
  const { transport, channel } = await startTransport();
  const queueName = `test.queue.requests.${transport.sessionId}`;
  const received = [];
  transport.onmessage = (message) => {
    received.push(message);
  };

  // Two concurrent clients that BOTH use JSON-RPC id=1 — the old code collided on the raw id.
  channel.deliver(queueName, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })), {
    correlationId: 'c1',
    replyTo: 'q1',
  });
  channel.deliver(queueName, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })), {
    correlationId: 'c2',
    replyTo: 'q2',
  });

  assert.equal(received.length, 2, 'both requests should reach onmessage');
  // The transport rewrites the client id to a unique internal id before onmessage.
  const internalId1 = received[0].id;
  const internalId2 = received[1].id;
  assert.notEqual(internalId1, internalId2, 'internal ids must be unique across concurrent clients');

  // Respond to each using the internal id the server saw (as the SDK echoes it back).
  await transport.send({ jsonrpc: '2.0', id: internalId1, result: { ok: 1 } }, { relatedRequestId: internalId1 });
  await transport.send({ jsonrpc: '2.0', id: internalId2, result: { ok: 2 } }, { relatedRequestId: internalId2 });

  assert.equal(channel.sentToQueue.length, 2, 'two responses should be sent');
  // First response -> q1/c1, id rewritten back to the client's original id (1).
  assert.equal(channel.sentToQueue[0].queue, 'q1');
  assert.equal(channel.sentToQueue[0].options.correlationId, 'c1');
  assert.equal(JSON.parse(channel.sentToQueue[0].content.toString()).id, 1, 'outbound id rewritten to original');
  // Second response -> q2/c2 (no collision), id also rewritten back to 1.
  assert.equal(channel.sentToQueue[1].queue, 'q2');
  assert.equal(channel.sentToQueue[1].options.correlationId, 'c2');
  assert.equal(JSON.parse(channel.sentToQueue[1].content.toString()).id, 1, 'second outbound id rewritten to original');

  await transport.close();
}

async function testNotificationRoutingUsesServerNamespace() {
  const { transport, channel } = await startTransport();

  await transport.send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });

  assert.equal(channel.published.length, 1, 'notification should be published');
  assert.equal(channel.published[0].exchange, 'test.exchange.mcp.routing');
  // Server notifications publish under the server-notification namespace, which the server's
  // own consumer queue does NOT bind to (prevents self-loopback).
  assert.equal(channel.published[0].routingKey, 'mcp.server-notification.notifications.tools.list_changed');
  assert.equal(channel.published[0].options.contentType, 'application/json');

  await transport.close();
}

async function testServerDoesNotBindToOwnNotifications() {
  const { transport, channel } = await startTransport();

  // The consumer queue must be bound to requests and client-notifications, NEVER to the
  // server-notification namespace it publishes to.
  const patterns = channel.bindings.map((b) => b.pattern);
  assert.ok(patterns.includes('mcp.request.#'), 'should bind to requests');
  assert.ok(patterns.includes('mcp.client-notification.#'), 'should bind to client notifications');
  assert.ok(!patterns.includes('mcp.notification.#'), 'must NOT bind to the old notification namespace');
  assert.ok(
    !patterns.some((p) => p.startsWith('mcp.server-notification')),
    'must NOT bind to its own server-notification namespace',
  );

  await transport.close();
}

async function testCloseSwallowsBrokerErrors() {
  const channel = createMockChannel();
  channel.close = async () => {
    throw new Error('channel already dead');
  };
  const connection = createMockConnection(channel);
  connection.close = async () => {
    throw new Error('connection already dead');
  };
  const transport = new AmqpServerTransport({
    amqpUrl: 'amqp://guest:guest@localhost:5672',
    exchangeName: 'test.exchange',
    queuePrefix: 'test.queue',
    messageTTL: 60_000,
    queueTTL: 120_000,
  });
  transport._connectFn = async () => connection;
  await transport.start();

  let closed = 0;
  transport.onclose = () => {
    closed += 1;
  };

  // close() must resolve (not throw) even when channel/connection close reject, and still fire onclose.
  await transport.close();
  assert.equal(closed, 1, 'onclose should fire exactly once even when broker close throws');
}

async function testReconnectClosesOldConnection() {
  const channels = [];
  const connections = [];
  const makeConn = () => {
    const ch = createMockChannel();
    let closedCount = 0;
    const conn = createMockConnection(ch);
    conn.close = async () => {
      closedCount += 1;
    };
    Object.defineProperty(conn, 'closedCount', { get: () => closedCount });
    channels.push(ch);
    connections.push(conn);
    return conn;
  };

  const transport = new AmqpServerTransport({
    amqpUrl: 'amqp://guest:guest@localhost:5672',
    exchangeName: 'test.exchange',
    queuePrefix: 'test.queue',
    messageTTL: 60_000,
    queueTTL: 120_000,
    reconnectDelay: 1000,
    maxReconnectAttempts: 10,
  });
  transport._connectFn = async () => makeConn();
  await transport.start();
  assert.equal(connections.length, 1, 'one connection after start');

  // Trigger a reconnect and run the scheduled timer synchronously.
  const originalSetTimeout = global.setTimeout;
  const scheduled = [];
  global.setTimeout = (cb) => {
    scheduled.push(cb);
    return {
      hasRef() {
        return false;
      },
      refresh() {
        return this;
      },
      ref() {
        return this;
      },
      unref() {
        return this;
      },
    };
  };
  try {
    transport.handleConnectionClosed();
  } finally {
    global.setTimeout = originalSetTimeout;
  }
  assert.equal(scheduled.length, 1, 'one reconnect scheduled');
  await scheduled[0]();
  // The reconnect timer fires connect() fire-and-forget; let its async work settle.
  await wait(30);

  assert.equal(connections.length, 2, 'a new connection should be created on reconnect');
  assert.equal(connections[0].closedCount, 1, 'the old connection should be closed exactly once');

  await transport.close();
}

async function testReconnectSchedulingIsDeduped() {
  const { transport } = await startTransport();
  const originalSetTimeout = global.setTimeout;
  const scheduled = [];

  global.setTimeout = (callback, delay) => {
    scheduled.push({ callback, delay });
    return {
      hasRef() {
        return false;
      },
      refresh() {
        return this;
      },
      ref() {
        return this;
      },
      unref() {
        return this;
      },
    };
  };

  try {
    transport.handleConnectionError(new Error('boom'));
    transport.handleConnectionClosed();
  } finally {
    global.setTimeout = originalSetTimeout;
  }

  assert.equal(scheduled.length, 1, 'error and close should schedule only one reconnect');

  await transport.close();
}

async function testExplicitCloseNotifiesOnce() {
  const { transport } = await startTransport({ connectionOptions: { emitCloseOnClose: true } });
  let closed = 0;
  transport.onclose = () => {
    closed += 1;
  };

  await transport.close();

  assert.equal(closed, 1, 'explicit close should emit onclose once');
}

function createMockServer() {
  return {
    connections: [],
    async connect(transport) {
      this.connections.push(transport);
      if (typeof transport.start === 'function') {
        await transport.start();
      }
    },
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function testInitialStartSchedulesBackgroundRecovery() {
  const adapter = new NativeAmqpRuntimeAdapter();
  let creationCount = 0;

  adapter._transportFactory = () => {
    creationCount += 1;
    let connected = false;

    return {
      async start() {
        if (creationCount === 1) {
          throw new Error('broker unavailable');
        }
        connected = true;
      },
      async close() {
        connected = false;
      },
      getStatus() {
        return {
          enabled: true,
          connected,
          exchange: 'test.exchange',
          queuePrefix: 'test.queue',
          error: connected ? undefined : 'broker unavailable',
        };
      },
    };
  };

  const attachedServers = [];
  const result = await adapter.start(
    {
      create: async () => {
        const s = createMockServer();
        attachedServers.push(s);
        return s;
      },
    },
    {
      enabled: true,
      mode: 'amqp',
      url: 'amqp://guest:guest@localhost:5672',
      exchange: 'test.exchange',
      queuePrefix: 'test.queue',
      reconnectDelay: 5_000,
      maxReconnectAttempts: 10,
      recoveryRetryInterval: 10,
      recoveryMaxRetries: 2,
      recoveryBackoffMultiplier: 1,
      recoveryMaxRetryInterval: 10,
      autoRecoveryEnabled: true,
    },
  );

  assert.equal(result.started, false, 'initial AMQP start should report failure when broker is unavailable');
  assert.match(result.details ?? '', /background recovery scheduled/i);

  await wait(40);

  const status = adapter.getStatus();
  assert.equal(status.connected, true, 'background recovery should connect AMQP after initial failure');
  assert.equal(status.recovery?.state, 'idle', 'recovery state should reset to idle after success');
  // Two attaches (initial failure + retry) must use two DISTINCT servers, each
  // bound to exactly one transport. Counting connections on a shared instance
  // would pass against the pre-refactor code this test exists to guard.
  assert.equal(attachedServers.length, 2, 'recovery should request a distinct server per attach');
  assert.ok(
    attachedServers.every((s) => s.connections.length === 1),
    'each server must be bound to exactly one transport',
  );
  assert.strictEqual(new Set(attachedServers).size, 2, 'attaches must not reuse one server instance');

  await adapter.stop();
}

async function testPermanentCloseTriggersBackgroundRecovery() {
  const adapter = new NativeAmqpRuntimeAdapter();
  const transports = [];

  adapter._transportFactory = () => {
    let connected = false;
    const transport = {
      ontransportclosed: undefined,
      async start() {
        connected = true;
      },
      async close() {
        connected = false;
        transport.ontransportclosed?.(new Error('closed'));
      },
      getStatus() {
        return {
          enabled: true,
          connected,
          exchange: 'test.exchange',
          queuePrefix: 'test.queue',
          error: connected ? undefined : 'closed',
        };
      },
    };
    transports.push(transport);
    return transport;
  };

  const attachedServers = [];
  const result = await adapter.start(
    {
      create: async () => {
        const s = createMockServer();
        attachedServers.push(s);
        return s;
      },
    },
    {
      enabled: true,
      mode: 'amqp',
      url: 'amqp://guest:guest@localhost:5672',
      exchange: 'test.exchange',
      queuePrefix: 'test.queue',
      reconnectDelay: 5_000,
      maxReconnectAttempts: 10,
      recoveryRetryInterval: 10,
      recoveryMaxRetries: 2,
      recoveryBackoffMultiplier: 1,
      recoveryMaxRetryInterval: 10,
      autoRecoveryEnabled: true,
    },
  );

  assert.equal(result.started, true, 'initial AMQP start should succeed');

  await transports[0].close();
  await wait(40);

  const status = adapter.getStatus();
  assert.equal(status.connected, true, 'adapter should reconnect after permanent transport closure');
  assert.equal(attachedServers.length, 2, 'reconnect should request a distinct server per attach');
  assert.ok(
    attachedServers.every((s) => s.connections.length === 1),
    'each server must be bound to exactly one transport',
  );
  assert.strictEqual(new Set(attachedServers).size, 2, 'reconnect must not reuse one server instance');

  await adapter.stop();
}

async function main() {
  await testResponseRoutingRewritesIdAndAvoidsCollision();
  await testNotificationRoutingUsesServerNamespace();
  await testServerDoesNotBindToOwnNotifications();
  await testCloseSwallowsBrokerErrors();
  await testReconnectClosesOldConnection();
  await testReconnectSchedulingIsDeduped();
  await testExplicitCloseNotifiesOnce();
  await testInitialStartSchedulesBackgroundRecovery();
  await testPermanentCloseTriggersBackgroundRecovery();
  console.log('PASS test_amqp_transport');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
