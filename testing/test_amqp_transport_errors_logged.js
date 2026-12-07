'use strict';

// A message the AMQP transport refuses is logged at warn, once, without its body, and the lines
// are rate-limited (src/transports/amqp/amqp-transport.ts, "Transport errors").
//
// WHY: the transport nacks a body that is not JSON, not JSON-RPC, or over maxMessageSize, and
// reports it through Transport.onerror. The SDK hands that to the server's onerror, which this
// server never set, so a client whose requests were all refused left no trace here (found with
// the VS Code bridge's old envelopes, 2026-12-04). The error texts can quote the body (JSON.parse's
// message carries a slice of it), and the body can carry anything a client sent, so only the text
// before the first quote, colon or brace is kept.
//
// Like test_amqp_transport.js, this never dials a broker: the transport's _connectFn is a mock.

const assert = require('node:assert/strict');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { AmqpServerTransport, NativeAmqpRuntimeAdapter } = require('@vibeforge-systems/amqp-mcp-transport');
const {
  createTransportErrorLog,
  describeTransportError,
  startAmqpTransport,
  TRANSPORT_ERROR_LOG_LIMIT,
} = require('../dist-ts/src/transports/amqp/amqp-transport.js');

function createMockChannel() {
  const consumers = new Map();
  return {
    acked: [],
    nacked: [],
    sentToQueue: [],
    on() {},
    async prefetch() {},
    async assertExchange() {},
    async assertQueue(queue) {
      return { queue };
    },
    async bindQueue() {},
    async consume(queue, handler) {
      consumers.set(queue, handler);
      return { consumerTag: `consumer-${queue}` };
    },
    publish() {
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
      this.nacked.push({ message, requeue });
    },
    async close() {},
    deliver(queue, content, properties = {}) {
      consumers.get(queue)({ content, properties });
    },
  };
}

function captureLogger() {
  const lines = [];
  return {
    lines,
    debug() {},
    info() {},
    warn(message, context) {
      lines.push({ message, context });
    },
    error() {},
  };
}

async function testRefusedMessagesAreLoggedWithoutTheirBody() {
  const channel = createMockChannel();
  const connection = {
    async createChannel() {
      return channel;
    },
    on() {},
    async close() {},
  };
  let transport = null;
  const runtime = new NativeAmqpRuntimeAdapter();
  runtime._transportFactory = (options) => {
    transport = new AmqpServerTransport({ ...options, maxMessageSize: 4096 });
    transport._connectFn = async () => connection;
    return transport;
  };
  const logger = captureLogger();
  const serverFactory = { create: async () => new McpServer({ name: 'errors-logged', version: '0.0.0' }) };
  const result = await startAmqpTransport(
    serverFactory,
    { enabled: true, url: 'amqp://guest:guest@localhost:5672', exchange: 'test.exchange', queuePrefix: 'test.queue' },
    runtime,
    logger,
  );
  assert.equal(result.started, true, JSON.stringify(result));
  const queue = `test.queue.requests.${transport.sessionId}`;
  const routed = { correlationId: 'c1', replyTo: 'q1' };

  // Three refusals, each carrying something that must not reach the journal.
  channel.deliver(queue, Buffer.from('SECRET-TOKEN-1 is not json'), routed);
  channel.deliver(
    queue,
    Buffer.from(JSON.stringify({ jsonrpc: 'SECRET-TOKEN-2', id: 1, method: 'tools/list' })),
    routed,
  );
  const oversized = Buffer.from(`{"jsonrpc":"2.0","id":1,"method":"x","params":"${'SECRET-TOKEN-3'.repeat(400)}"}`);
  channel.deliver(queue, oversized, routed);
  // CONTROL: a valid request is served and logs nothing.
  channel.deliver(queue, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })), routed);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(channel.nacked.length, 3, 'the transport refused the three bad messages');
  assert.equal(logger.lines.length, 3, `one warn line per refusal:\n${JSON.stringify(logger.lines, null, 2)}`);
  const text = JSON.stringify(logger.lines);
  assert.ok(!/SECRET-TOKEN/.test(text), `a body reached the log:\n${text}`);
  assert.deepEqual(
    logger.lines.map((line) => line.context.reason),
    [
      'the message body is not valid JSON',
      'Invalid or missing jsonrpc field',
      `Incoming message exceeds maxMessageSize (${oversized.byteLength} bytes)`,
    ],
  );
  assert.ok(logger.lines.every((line) => line.message === 'AMQP transport refused or failed to handle a message'));
  assert.equal(channel.sentToQueue.length, 1, 'the valid request was answered');

  await runtime.stop();
}

function testTheLinesAreRateLimited() {
  const lines = [];
  let clock = 0;
  const log = createTransportErrorLog(
    { warn: (message, context) => lines.push(context) },
    { burst: 5, windowMs: 60_000 },
    () => clock,
  );
  for (let i = 0; i < 8; i += 1) log(new Error('Message is not an object'));
  assert.equal(lines.length, 5, 'at most the burst within one window');
  clock = 60_000;
  log(new Error('Message is not an object'));
  assert.equal(lines.length, 6);
  assert.equal(lines[5].suppressedSinceLastLine, 3, 'the next line counts what was held back');
  log(new Error('Message is not an object'));
  assert.equal(lines[6].suppressedSinceLastLine, undefined);
  assert.deepEqual(TRANSPORT_ERROR_LOG_LIMIT, { burst: 5, windowMs: 60_000 });
}

function testDescriptionsKeepNothingThatCanQuoteTheBody() {
  let parseError;
  try {
    JSON.parse('password=hunter2');
  } catch (error) {
    parseError = error;
  }
  assert.deepEqual(describeTransportError(parseError), {
    name: 'SyntaxError',
    reason: 'the message body is not valid JSON',
  });
  assert.deepEqual(describeTransportError(new Error('Unknown message type: {"secret":1}')), {
    name: 'Error',
    reason: 'Unknown message type',
  });
  assert.deepEqual(describeTransportError(new Error('Message must contain "method"')), {
    name: 'Error',
    reason: 'Message must contain',
  });
  assert.deepEqual(describeTransportError('not an error'), { name: 'Error', reason: 'unspecified' });
  const odd = new Error('x');
  odd.name = 'name with spaces and {"body":1}';
  assert.equal(describeTransportError(odd).name, 'Error');
}

(async () => {
  await testRefusedMessagesAreLoggedWithoutTheirBody();
  testTheLinesAreRateLimited();
  testDescriptionsKeepNothingThatCanQuoteTheBody();
  console.log('PASS test_amqp_transport_errors_logged');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
