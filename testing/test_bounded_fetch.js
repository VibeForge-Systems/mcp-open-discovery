'use strict';

// The bounded HTTP exchange that zabbix and openapi-bridge share
// (plugins/scripts/bounded-fetch-canonical.ts), against real servers on loopback.

const assert = require('node:assert/strict');
const path = require('node:path');
const zlib = require('node:zlib');
const { runChecks } = require('./helpers/fake_programs');
const { endless, stall, startHttp } = require('./helpers/http_fixture');

const { boundedFetch } = require(path.resolve(__dirname, '..', 'plugins', 'src', 'zabbix', 'dist', 'bounded-fetch.js'));
const LIMITS = { deadlineMs: 10_000, maxBytes: 1024 * 1024 };

async function against(respond, fn) {
  const server = await startHttp(respond);
  try {
    await fn(server);
  } finally {
    await server.close();
  }
}

runChecks('test_bounded_fetch', [
  [
    'returns status, headers and body',
    () =>
      against(
        (res) => res.writeHead(201, { 'X-Test': 'a' }).end('grüß'),
        async ({ url }) => {
          const reply = await boundedFetch(url, {}, LIMITS);
          assert.deepEqual(
            [reply.status, reply.ok, reply.headers.get('x-test'), reply.text()],
            [201, true, 'a', 'grüß'],
          );
        },
      ),
  ],
  [
    'the deadline covers the body, not only the headers',
    () =>
      against(stall, ({ url }) =>
        assert.rejects(boundedFetch(url, {}, { ...LIMITS, deadlineMs: 200 }), /no complete answer within 0.2 seconds/),
      ),
  ],
  [
    'a deadline that started earlier leaves only what is left of it',
    () =>
      against(stall, async ({ url }) => {
        const started = Date.now();
        await assert.rejects(boundedFetch(url, {}, { ...LIMITS, startedAt: started - 9_900 }), /within 10 seconds/);
        assert.ok(Date.now() - started < 5_000);
      }),
  ],
  [
    'a body over the cap is refused, and its connection closed',
    () =>
      new Promise((resolve, reject) => {
        const respond = (res) => {
          res.on('close', resolve);
          endless(res);
        };
        against(respond, async ({ url }) => {
          await assert.rejects(boundedFetch(url, {}, LIMITS), /the answer is larger than 1 MiB/);
          setTimeout(() => reject(new Error('the connection is still open')), 2000).unref();
          await new Promise((done) => setTimeout(done, 2100));
        }).catch(reject);
      }),
  ],
  [
    'the cap counts a compressed body after decompression',
    () =>
      against(
        (res) => res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(zlib.gzipSync(Buffer.alloc(5 * 1024 * 1024))),
        ({ url }) => assert.rejects(boundedFetch(url, {}, LIMITS), /larger than 1 MiB/),
      ),
  ],
  [
    'cancelling the call ends it',
    () =>
      against(stall, async ({ url }) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 100);
        await assert.rejects(boundedFetch(url, {}, { ...LIMITS, signal: controller.signal }), /the call was cancelled/);
      }),
  ],
  [
    'a redirect is returned and not followed',
    () =>
      against(
        (res) => res.writeHead(307, { Location: '/elsewhere' }).end(),
        async ({ url, hits }) => {
          const reply = await boundedFetch(url, { method: 'POST', body: 'x' }, LIMITS);
          assert.equal(reply.status, 307);
          assert.equal(hits.length, 1);
        },
      ),
  ],
  [
    'a failed connection says why',
    async () => {
      const server = await startHttp(() => {});
      await server.close();
      await assert.rejects(boundedFetch(server.url, {}, LIMITS), /ECONNREFUSED/);
    },
  ],
]);
