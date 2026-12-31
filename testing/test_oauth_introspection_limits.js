'use strict';

// WHAT ONE TOKEN MAY COST, AND HOW LONG AN ANSWER ABOUT IT IS TRUSTED.
//
//   1. an accepted token is asked about again after OAUTH_TOKEN_CACHE_TTL, however far away its exp
//      is, and refused once the authorization server says it is no longer active;
//   2. a refused token is remembered for a short while, and requests that arrive together with one
//      token share one call;
//   3. an authorization server that hangs, redirects, answers too much or answers nonsense gets the
//      request a 503 within OAUTH_INTROSPECTION_TIMEOUT_MS, never a pass, and is asked again next time;
//   4. at most MAX_CONCURRENT_INTROSPECTIONS calls run at once;
//   5. the cache holds hashes, never a token, and no more entries than its maximum.
//
// The middleware runs over a real socket against an introspection stub that counts what it is asked.

const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { createOauthMiddlewareFactory } = require('../dist-ts/src/runtime/oauth.js');
const introspection = require('../dist-ts/src/runtime/token-introspection.js');
const { createAppConfig } = require('../dist-ts/src/server.js');
const { listenEphemeral } = require('./helpers/ephemeral');
const { expectCompletion } = require('./helpers/suite-completion');

const done = expectCompletion('test_oauth_introspection_limits');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${name}\n       ${String(error.message).split('\n').join('\n       ')}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function main() {
  console.log('test_oauth_introspection_limits');

  // --- the authorization server ---------------------------------------------------------------------
  const asked = [];
  let running = 0;
  let mostRunning = 0;
  let answer = null;
  const authority = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      asked.push({ path: request.url, token: new URLSearchParams(body).get('token') });
      running += 1;
      mostRunning = Math.max(mostRunning, running);
      response.on('close', () => (running -= 1));
      answer(response, request);
    });
  });
  const authorityPort = await listenEphemeral(authority);
  const json = (value) => (response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(value));
  };
  const active = (extra = {}) =>
    json({ active: true, scope: 'mcp:read', client_id: 'c', exp: nowSeconds() + 3600, ...extra });
  const inactive = json({ active: false });

  // --- the server under test ------------------------------------------------------------------------
  let serial = 0;
  const newToken = () => `limits-token-0123456789-${(serial += 1)}`;

  async function withServer(overrides, fn) {
    const app = express();
    const config = {
      enabled: true,
      realm: 'test',
      supportedScopes: ['mcp:read'],
      authorizationServer: null,
      introspectionEndpoint: `http://127.0.0.1:${authorityPort}/introspect`,
      clientId: 'c',
      clientSecret: 's',
      resourceServerUri: 'http://127.0.0.1',
      audience: null,
      allowedClientIds: null,
      validateIssuer: false,
      tokenCacheTtl: 300,
      introspectionTimeoutMs: 400,
      requireHttps: false,
      ...overrides,
    };
    app.use('/mcp', createOauthMiddlewareFactory(config)({ requiredScope: 'mcp:read', skipPaths: [] }));
    app.post('/mcp', (_request, response) => response.json({ served: true }));
    const server = http.createServer(app);
    const port = await listenEphemeral(server);
    asked.length = 0;
    mostRunning = 0;
    try {
      await fn(async (token) => {
        const startedAt = Date.now();
        const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        });
        return {
          status: response.status,
          body: await response.text(),
          retryAfter: response.headers.get('retry-after'),
          challenge: response.headers.get('www-authenticate'),
          ms: Date.now() - startedAt,
        };
      });
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  try {
    await check('a token that expires in an hour is asked about again after OAUTH_TOKEN_CACHE_TTL', async () => {
      await withServer({ tokenCacheTtl: 1 }, async (call) => {
        const token = newToken();
        answer = active();
        assert.equal((await call(token)).status, 200);
        assert.equal((await call(token)).status, 200);
        assert.equal(asked.length, 1, 'within the TTL the answer is remembered');
        await sleep(1100);
        assert.equal((await call(token)).status, 200);
        assert.equal(asked.length, 2, 'after the TTL the authorization server is asked again');
        await sleep(1100);
        answer = inactive;
        assert.equal((await call(token)).status, 401, 'a token that was revoked meanwhile is refused');
        assert.equal(asked.length, 3);
      });
    });

    await check('exp still ends the memory when it is sooner than the TTL', async () => {
      await withServer({ tokenCacheTtl: 300 }, async (call) => {
        const token = newToken();
        answer = active({ exp: nowSeconds() + 2 });
        assert.equal((await call(token)).status, 200);
        await sleep(2100);
        answer = inactive;
        assert.equal((await call(token)).status, 401);
        assert.equal(asked.length, 2);
      });
    });

    await check('OAUTH_TOKEN_CACHE_TTL=0 asks every time', async () => {
      await withServer({ tokenCacheTtl: 0 }, async (call) => {
        const token = newToken();
        answer = active();
        await call(token);
        await call(token);
        assert.equal(asked.length, 2);
      });
    });

    await check('100 requests with one refused token make one call, together or one after another', async () => {
      await withServer({}, async (call) => {
        answer = (response) => setTimeout(() => inactive(response), 50);
        const together = newToken();
        const answers = await Promise.all(Array.from({ length: 100 }, () => call(together)));
        assert.deepEqual([...new Set(answers.map((entry) => entry.status))], [401]);
        assert.equal(asked.length, 1, `${asked.length} calls for 100 simultaneous requests`);
        for (let index = 0; index < 100; index += 1) await call(together);
        assert.equal(asked.length, 1, `${asked.length} calls after 100 more`);
      });
    });

    await check('an authorization server that never answers gets the request a 503 within the timeout', async () => {
      await withServer({ introspectionTimeoutMs: 300 }, async (call) => {
        const token = newToken();
        answer = () => {};
        const refused = await call(token);
        assert.equal(refused.status, 503, refused.body);
        assert.ok(refused.ms < 2000, `answered after ${refused.ms} ms`);
        assert.ok(refused.retryAfter, 'a 503 says when to try again');
        assert.equal(refused.challenge, null, 'the token was not found bad, so nothing asks for another');
        answer = active();
        assert.equal((await call(token)).status, 200, 'service resumes with the authorization server');
      });
    });

    await check('one that starts to answer and stops is held to the same timeout', async () => {
      await withServer({ introspectionTimeoutMs: 300 }, async (call) => {
        answer = (response) => response.write('{"active":true,');
        const refused = await call(newToken());
        assert.equal(refused.status, 503, refused.body);
        assert.ok(refused.ms < 2000, `answered after ${refused.ms} ms`);
      });
    });

    await check('a redirect is a failure and is not followed', async () => {
      await withServer({}, async (call) => {
        answer = (response, request) => {
          if (request.url === '/elsewhere') return active()(response);
          response.writeHead(307, { Location: '/elsewhere' });
          response.end();
        };
        assert.equal((await call(newToken())).status, 503);
        assert.deepEqual(
          asked.map((entry) => entry.path),
          ['/introspect'],
        );
      });
    });

    await check(
      'an error status, an oversized answer and an answer that is no introspection result are failures',
      async () => {
        await withServer({}, async (call) => {
          const bad = {
            'status 500': (response) => response.writeHead(500).end('{"active":true}'),
            'not JSON': (response) => response.end('<html>'),
            'an array': json([{ active: true }]),
            null: json(null),
            'a bad exp': json({ active: true, scope: 'mcp:read', exp: 'soon' }),
            '1 MiB': json({ active: true, scope: 'mcp:read', padding: 'x'.repeat(1024 * 1024) }),
          };
          for (const [name, respond] of Object.entries(bad)) {
            answer = respond;
            assert.equal((await call(newToken())).status, 503, name);
          }
          answer = json({ active: 'true', scope: 'mcp:read' });
          assert.equal((await call(newToken())).status, 401, 'active has to be true, not a word for it');
        });
      },
    );

    await check('a bounded number of calls run at once, and a token already accepted is still served', async () => {
      const limit = introspection.MAX_CONCURRENT_INTROSPECTIONS;
      await withServer({ introspectionTimeoutMs: 1500 }, async (call) => {
        const known = newToken();
        answer = active();
        assert.equal((await call(known)).status, 200);
        answer = () => {};
        const flood = Array.from({ length: limit + 20 }, () => call(newToken()));
        for (const end = Date.now() + 1000; asked.length < limit + 1 && Date.now() < end;) await sleep(5);
        assert.equal((await call(known)).status, 200, 'an accepted token needs no call');
        const answers = await Promise.all(flood);
        assert.deepEqual([...new Set(answers.map((entry) => entry.status))], [503]);
        assert.equal(asked.length, limit + 1, 'the excess was refused without a call');
        assert.ok(mostRunning <= limit, `${mostRunning} calls ran at once`);
      });
    });

    await check('the cache keys are not tokens', () => {
      const { active: accepted, inactive: refused } = introspection.tokenCacheKeys();
      assert.ok(accepted.length > 0 && refused.length > 0, 'both caches must hold something here');
      for (const key of [...accepted, ...refused]) {
        assert.match(key, /^[A-Za-z0-9_-]{43}$/, 'a SHA-256 in base64url');
      }
    });

    await check('a cache holds no more than its maximum and drops what was used longest ago', () => {
      let clock = 0;
      const cache = new introspection.ExpiringCache(3, () => clock);
      for (const key of ['a', 'b', 'c']) cache.set(key, key, 10);
      assert.equal(cache.get('a'), 'a');
      cache.set('d', 'd', 10);
      assert.equal(cache.size, 3);
      assert.equal(cache.get('b'), null, 'b was used longest ago');
      assert.equal(cache.get('a'), 'a');
      clock = 10_000;
      assert.equal(cache.get('a'), null, 'expired');
      cache.removeExpired();
      assert.equal(cache.size, 0);
    });

    await check('OAUTH_INTROSPECTION_TIMEOUT_MS is read, and a value that would never time out is refused', () => {
      const read = (value) => {
        const saved = process.env.OAUTH_INTROSPECTION_TIMEOUT_MS;
        if (value === undefined) delete process.env.OAUTH_INTROSPECTION_TIMEOUT_MS;
        else process.env.OAUTH_INTROSPECTION_TIMEOUT_MS = value;
        try {
          return createAppConfig().oauth.introspectionTimeoutMs;
        } finally {
          if (saved === undefined) delete process.env.OAUTH_INTROSPECTION_TIMEOUT_MS;
          else process.env.OAUTH_INTROSPECTION_TIMEOUT_MS = saved;
        }
      };
      assert.equal(read(undefined), 5000);
      assert.equal(read('250'), 250);
      for (const bad of ['0', '5s', '-1', '60001']) {
        assert.throws(() => read(bad), /OAUTH_INTROSPECTION_TIMEOUT_MS/, bad);
      }
    });
  } finally {
    authority.closeAllConnections();
    await new Promise((resolve) => authority.close(resolve));
  }

  if (failures > 0) {
    console.error(`FAIL test_oauth_introspection_limits (${failures} check(s) failed)`);
    process.exitCode = 1;
  } else {
    console.log('PASS test_oauth_introspection_limits');
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
  done();
});
