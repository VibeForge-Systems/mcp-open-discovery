'use strict';

// WHERE AN EXPORT MAY GO, AND WHAT IT CARRIES.
//
// The settings are checked when the server starts: the scheme, http to another host, the headers and
// the time limit. An export goes to the configured host only, so a redirect is a failure, and a
// configured header is sent without appearing in any message. The collector's answer is read up to a
// limit; the status decides whether the batch was accepted, and an answer over the limit is not read on.
// Neither that answer nor one that breaks off counts as a full acceptance.

const assert = require('node:assert/strict');
const path = require('node:path');

const { startHttp } = require('./helpers/http_fixture.js');

const DIST = path.resolve(__dirname, '..', 'dist-ts', 'src');
const { createAppConfig } = require(path.join(DIST, 'server.js'));
const { exportClaimBatch } = require(path.join(DIST, 'discovery-claims', 'otlp.js'));

const SECRET = 'example-token-not-a-secret-0000';

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.stack}`);
  }
}

/** The claims settings of a server started with these variables and no other CLAIMS_ one. */
function settings(env) {
  const saved = { ...process.env };
  for (const name of Object.keys(process.env)) if (name.startsWith('CLAIMS_')) delete process.env[name];
  Object.assign(process.env, { CLAIMS_ENABLED: 'true', ...env });
  try {
    return createAppConfig().discoveryClaims;
  } finally {
    process.env = saved;
  }
}

function refusal(env) {
  try {
    settings(env);
  } catch (error) {
    return error.message;
  }
  return assert.fail(`accepted: ${Object.keys(env).join(', ')}`);
}

function post(endpoint, options = {}) {
  return exportClaimBatch({ endpoint, payload: { resourceLogs: [] }, recordCount: 2, timeoutMs: 5000, ...options });
}

async function atStart() {
  const ENDPOINTS = ['CLAIMS_OTLP_ENDPOINT', 'CLAIMS_OTLP_LOGS_ENDPOINT'];

  await check('a scheme other than http and https stops the start', () => {
    for (const name of ENDPOINTS) {
      for (const value of ['ftp://collector.example.com', 'file:///tmp/claims', 'data:text/plain,x', 'grpc://h:4317']) {
        assert.equal(refusal({ [name]: value, CLAIMS_ALLOW_INSECURE_HTTP: 'true' }), `${name} must be an https or http URL`); // prettier-ignore
      }
      assert.equal(refusal({ [name]: 'collector:' }), `${name} must be an https or http URL`);
      assert.equal(refusal({ [name]: 'collector.example.com' }), `${name} is not a valid absolute URL`);
    }
  });

  await check('http is accepted for loopback, and elsewhere only with the setting that allows it', () => {
    for (const name of ENDPOINTS) {
      for (const host of ['127.0.0.1:4318', '127.9.9.9', 'localhost:4318', 'LOCALHOST', '[::1]:4318', '0x7f.1']) {
        settings({ [name]: `http://${host}` });
      }
      settings({ [name]: 'https://collector.example.com' });
      for (const host of [
        'collector.example.com',
        '192.0.2.7:4318',
        '0.0.0.0',
        'localhost.example.com',
        '127.0.0.1.example.com',
        '[2001:db8::1]',
        'host.docker.internal:4318',
      ]) {
        const message = refusal({ [name]: `http://${host}` });
        assert.match(message, new RegExp(`^${name} uses http .* CLAIMS_ALLOW_INSECURE_HTTP=true`), host);
        settings({ [name]: `http://${host}`, CLAIMS_ALLOW_INSECURE_HTTP: 'true' });
      }
    }
  });

  await check('only the endpoint that would be used is checked, and nothing is while export is off', () => {
    settings({ CLAIMS_OTLP_LOGS_ENDPOINT: 'https://a.example.com', CLAIMS_OTLP_ENDPOINT: 'http://b.example.com' });
    const off = settings({
      CLAIMS_ENABLED: 'false',
      CLAIMS_OTLP_ENDPOINT: 'http://b.example.com',
      CLAIMS_OTLP_HEADERS: 'nonsense',
      CLAIMS_EXPORT_TIMEOUT_MS: '-5',
    });
    assert.equal(off.enabled, false);
    assert.equal(off.exportTimeoutMs, 10_000);
  });

  await check('the time limit is a whole number inside its range', () => {
    assert.equal(settings({}).exportTimeoutMs, 10_000);
    assert.equal(settings({ CLAIMS_EXPORT_TIMEOUT_MS: ' 2500 ' }).exportTimeoutMs, 2500);
    for (const value of ['0', '99', '300001', '-1', '1.5', '10s', '1e4', 'Infinity', '99999999999999']) {
      assert.match(refusal({ CLAIMS_EXPORT_TIMEOUT_MS: value }), /whole number of milliseconds from 100 to 300000/);
    }
  });

  await check('headers are read as name=value pairs, with percent-encoded values', () => {
    const { headers } = settings({
      CLAIMS_OTLP_HEADERS: `Authorization=Bearer%20${SECRET}, x-list = a%2Cb ,x-pad=YWJj==`,
    });
    assert.deepEqual(headers, { authorization: `Bearer ${SECRET}`, 'x-list': 'a,b', 'x-pad': 'YWJj==' });
    assert.deepEqual(settings({}).headers, {});
  });

  await check('a header that cannot be sent stops the start, and the message does not show it', () => {
    for (const [value, pattern] of [
      [SECRET, /entry 1 is not name=value/],
      [`=${SECRET}`, /entry 1 is not name=value/],
      [`a=1,x y=${SECRET}`, /entry 2 is not name=value/],
      [`a=${SECRET}%`, /percent-encoding/],
      [`a=${SECRET}%0d%0ax-other: 1`, /cannot carry/],
      [`a=${SECRET}%C3%A9`, /cannot carry/],
      ['a=', /empty value/],
      [`a=${SECRET},A=${SECRET}`, /repeats/],
      [`Content-Type=${SECRET}`, /sets itself \(content-type\)/],
      [`host=${SECRET}`, /sets itself \(host\)/],
    ]) {
      const message = refusal({ CLAIMS_OTLP_HEADERS: value });
      assert.match(message, pattern);
      assert.ok(!message.includes(SECRET), message);
    }
  });
}

async function onExport() {
  const target = await startHttp((res) => res.writeHead(200).end('{}'));
  let answer;
  const collector = await startHttp((res, hit) => answer(res, hit));
  const headers = { authorization: `Bearer ${SECRET}`, 'x-api-key': 'second-example-key' };
  try {
    await check('a redirect is a failure, and nothing reaches the host it names', async () => {
      for (const status of [301, 302, 303, 307, 308]) {
        answer = (res) => res.writeHead(status, { Location: `${target.url}/v1/logs` }).end();
        const outcome = await post(`${collector.url}/v1/logs`, { headers });
        assert.equal(outcome.kind, 'failed');
        assert.equal(outcome.status, status);
        assert.match(outcome.message, /redirect .* not followed/);
      }
      assert.equal(target.hits.length, 0);
    });

    await check('the configured headers are sent, and cannot replace the content type', async () => {
      answer = (res) => res.writeHead(200).end('{}');
      const outcome = await post(collector.url, { headers });
      assert.equal(outcome.kind, 'success');
      const sent = collector.hits.at(-1).headers;
      assert.equal(sent.authorization, headers.authorization);
      assert.equal(sent['x-api-key'], headers['x-api-key']);
      assert.equal(sent['content-type'], 'application/json');
    });

    await check('a header value that the collector or the client repeats is hidden', async () => {
      const hidden = (outcome) => {
        assert.match(outcome.message, /\*\*\*/);
        for (const value of [SECRET, 'second-example-key'])
          assert.ok(!outcome.message.includes(value), outcome.message);
      };
      for (const rejectedLogRecords of ['0', '1']) {
        const errorMessage = `no: ${headers.authorization} / ${SECRET} / ${headers['x-api-key']}`;
        answer = (res) => res.writeHead(200).end(JSON.stringify({ partialSuccess: { rejectedLogRecords, errorMessage } })); // prettier-ignore
        hidden(await post(collector.url, { headers }));
      }
      // The HTTP client quotes a value it cannot send. Start-up refuses this one; the export hides it.
      hidden(await post(collector.url, { headers: { authorization: `${SECRET}\u0000` } }));
    });
  } finally {
    await collector.close();
    await target.close();
  }
}

async function onAnswer() {
  const LIMIT = 64 * 1024;
  const PARTIAL = JSON.stringify({ partialSuccess: { rejectedLogRecords: '1', errorMessage: 'one bad record' } });
  let answer;
  const collector = await startHttp((res) => answer(res));
  /** Starts an answer one byte over the limit and never ends it. Resolves when the server drops the connection. */
  const overLimit = (status, headers) =>
    new Promise((resolve) => {
      answer = (res) => {
        res.on('close', resolve);
        res.writeHead(status, headers).write(PARTIAL.padEnd(LIMIT + 1));
      };
    });
  try {
    await check('an answer up to the limit is read', async () => {
      answer = (res) => res.writeHead(200).end('{}'.padEnd(LIMIT));
      assert.deepEqual(await post(collector.url), { kind: 'success', recordCount: 2 });
      for (const text of [PARTIAL, PARTIAL.padEnd(LIMIT), `\uFEFF${PARTIAL}`]) {
        answer = (res) => res.writeHead(200).end(text);
        assert.deepEqual(await post(collector.url), {
          kind: 'partial',
          recordCount: 2,
          rejected: 1,
          message: 'one bad record',
        });
      }
    });

    for (const [sent, headers] of [
      ['with a Content-Length', { 'Content-Length': String(1024 * LIMIT) }],
      ['without a Content-Length', {}],
    ]) {
      await check(`a success answer over the limit, ${sent}, is accepted without its details`, async () => {
        const closed = overLimit(200, headers);
        const started = Date.now();
        const outcome = await post(collector.url);
        assert.equal(outcome.kind, 'accepted-details-unread');
        assert.equal(outcome.recordCount, 2);
        assert.match(outcome.message, /longer than 65536 bytes/);
        await closed;
        assert.ok(Date.now() - started < 4000, 'the connection stayed open until the time limit of the export');
      });

      await check(`a failure answer over the limit, ${sent}, is still that failure`, async () => {
        const closed = overLimit(503, headers);
        const started = Date.now();
        const outcome = await post(collector.url);
        assert.equal(outcome.kind, 'failed');
        assert.equal(outcome.status, 503);
        await closed;
        assert.ok(Date.now() - started < 4000, 'the connection stayed open until the time limit of the export');
      });
    }

    const half = (res, status) => {
      res.writeHead(status, { 'Content-Length': String(PARTIAL.length) });
      res.write(PARTIAL.slice(0, PARTIAL.length / 2));
    };
    for (const [how, breakOff, options] of [
      ['whose connection is cut', (res) => setTimeout(() => res.destroy(), 50), {}],
      ['that does not end within the time limit', () => {}, { timeoutMs: 1000 }],
    ]) {
      await check(`a success answer ${how} is accepted without its details, and a failure stays one`, async () => {
        answer = (res) => {
          half(res, 200);
          breakOff(res);
        };
        assert.deepEqual(await post(collector.url, options), {
          kind: 'accepted-details-unread',
          recordCount: 2,
          message: 'the answer broke off and was not read to its end, so claims it rejects are not counted',
        });
        answer = (res) => {
          half(res, 503);
          breakOff(res);
        };
        const failed = await post(collector.url, options);
        assert.equal(failed.kind, 'failed');
        assert.equal(failed.status, 503);
      });
    }

    await check('a complete answer that is not JSON is still a success', async () => {
      for (const text of ['', 'accepted', PARTIAL.slice(0, -1)]) {
        answer = (res) => res.writeHead(200).end(text);
        assert.deepEqual(await post(collector.url), { kind: 'success', recordCount: 2 });
      }
    });
  } finally {
    await collector.close();
  }
}

async function main() {
  await atStart();
  await onExport();
  await onAnswer();
  if (failures) {
    console.error(`FAIL test_discovery_claims_collector (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_discovery_claims_collector');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
