'use strict';

// The server of testing/helpers/real_server.js: startServer with the configuration of the environment,
// as src/main.ts runs it. What it adds is a way to be talked to by a test: it reports the port the
// kernel gave it, and with FAKE_BROKER it puts a broker made of IPC messages where amqplib would dial.

const { EventEmitter } = require('node:events');

if (process.env.FAKE_BROKER) {
  const consumers = [];
  const channel = Object.assign(new EventEmitter(), {
    prefetch: async () => {},
    assertExchange: async () => {},
    assertQueue: async (queue) => ({ queue: queue || 'anonymous' }),
    bindQueue: async () => {},
    consume: async (_queue, handler) => ({ consumerTag: `consumer-${consumers.push(handler)}` }),
    publish: () => true,
    sendToQueue: (_queue, content) => process.send({ reply: JSON.parse(content.toString()) }),
    ack: () => {},
    nack: () => {},
    cancel: async () => {},
    close: async () => {},
  });
  const connection = Object.assign(new EventEmitter(), {
    createChannel: async () => channel,
    createConfirmChannel: async () => channel,
    close: async () => {},
  });
  // Before the transport package loads amqplib, so that it finds this.
  require('amqplib').connect = async () => connection;
  process.on('message', ({ request }) => {
    const message = {
      content: Buffer.from(JSON.stringify(request)),
      properties: { correlationId: String(request.id), replyTo: 'test', contentType: 'application/json', headers: {} },
      fields: { routingKey: `mcp.request.${request.method.replace(/\//g, '.')}` },
    };
    for (const deliver of consumers) deliver(message);
  });
}

const { createAppConfig, startServer } = require('../../dist-ts/src/server.js');
const { getManagedTransports } = require('../../dist-ts/src/runtime/transport-state.js');

startServer(createAppConfig()).then(
  () => process.send({ ready: true, port: getManagedTransports()?.http?.server?.address()?.port ?? null }),
  (error) => process.send({ failed: error.message }),
);
process.on('disconnect', () => process.exit(0));
