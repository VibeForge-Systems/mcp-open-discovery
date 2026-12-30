'use strict';

// How the Proxmox tools use a stored credential:
//
//   1. Which one: by its own id, never by guessing between several, and only one meant for Proxmox.
//   2. Every use is logged first, with the caller and the destination, or it does not happen.
//   3. A secret that a server repeats in its answer reaches neither the tool result nor an error.
//   4. A call is bounded in time and in size, and a cut-off answer is an error at once.
//   5. A login ticket is reused for a short while, and not beyond a change of the credential.
//
// The plugin's https.request is pointed at a plain HTTP server on the loopback interface. What the
// plugin asked for is recorded before that. Built output is read from dist-ts (npm run build:ts).

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const PLUGIN_DIST = path.join(REPO, 'dist-ts', 'plugins', 'src', 'proxmox', 'src');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-proxmox-use-'));
process.env.DATA_DIR = dataDir;
process.env.MCP_CREDS_KEY = crypto.randomBytes(32).toString('base64');

const STORE = path.join(dataDir, 'mcp_creds_store.json');
const AUDIT = path.join(dataDir, 'mcp_creds_audit.log');

const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');
const { listenEphemeral } = require('./helpers/ephemeral');
const { encryptWith, getCredsKey } = require(path.join(PLUGIN_DIST, 'creds-crypto.js'));
const encrypt = (text) => encryptWith(text, getCredsKey());
const client = require(path.join(PLUGIN_DIST, 'client.js'));

// Every character here is one that some encoding writes differently.
const PASSWORD = 'p"w/ü &<+\\%synthetic';
const TOKEN = '0f1e2d3c-synthetic-token-secret';
const TICKET = 'PVE:auditor@pve:65A1B2C3::c3ludGhldGljLXNpZ25hdHVyZQ==';
const CSRF = '65A1B2C3:synthetic-csrf-value';
const CALLER = { authInfo: { clientId: 'client-1', extra: { sub: 'user-42' } } };
const TICKET_PATH = '/api2/json/access/ticket';

const URL_8006 = 'https://pve.invalid:8006';
const TICKET_RECORD = {
  type: 'password',
  username: 'auditor',
  realm: 'pve',
  password: encrypt(PASSWORD),
  url: URL_8006,
};
const TOKEN_RECORD = { type: 'apiKey', username: 'auditor@pve!ro', apiKey: encrypt(TOKEN), url: URL_8006 };

// --- The server -------------------------------------------------------------------------------------

let serverPort;
let requests = [];
let onLogin;
let onGet;

const json = (response, status, body) => {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
};
const normalLogin = (_request, _body, response) =>
  json(response, 200, { data: { ticket: TICKET, CSRFPreventionToken: CSRF } });
const normalGet = (_request, response) => json(response, 200, { data: [] });

const server = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    if (request.url === TICKET_PATH) {
      onLogin(request, Buffer.concat(chunks).toString(), response);
    } else {
      onGet(request, response);
    }
  });
});

const realRequest = https.request;
https.request = (options, onResponse) => {
  requests.push(`${options.method} ${options.hostname}:${options.port}${options.path}`);
  const { method, path: requestPath, headers } = options;
  return http.request(
    { host: '127.0.0.1', port: serverPort, method, path: requestPath, headers, agent: false },
    onResponse,
  );
};

// --- Harness ----------------------------------------------------------------------------------------

let plugin;
let failures = 0;

async function check(label, fn) {
  for (const file of fs.readdirSync(dataDir)) {
    fs.rmSync(path.join(dataDir, file), { recursive: true, force: true });
  }
  client.clearTicketCache?.();
  requests = [];
  onLogin = normalLogin;
  onGet = normalGet;
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

const store = (records) => fs.writeFileSync(STORE, JSON.stringify(records));
const logins = () => requests.filter((request) => request.startsWith('POST ')).length;
const auditLines = () =>
  fs
    .readFileSync(AUDIT, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

/** Call mcp_od_proxmox_list_nodes and return whether it failed, and everything it said. */
async function listNodes(credsId) {
  const tool = plugin.findTool('mcp_od_proxmox_list_nodes');
  const result = await tool.handler({ creds_id: credsId, response_format: 'json' }, CALLER);
  return { failed: result.isError === true, text: JSON.stringify(result) };
}

async function refused(credsId, pattern) {
  const { failed, text } = await listNodes(credsId);
  assert.equal(failed, true, `expected an error, got ${text.slice(0, 300)}`);
  assert.match(text, pattern);
  return text;
}

async function succeeds(credsId) {
  const { failed, text } = await listNodes(credsId);
  assert.equal(failed, false, text);
  return text;
}

// --- 1. Which credential --------------------------------------------------------------------------------

async function testSelection() {
  await check('the only Proxmox credential is used without naming it', async () => {
    store({
      a: TICKET_RECORD,
      other: { type: 'password', password: encrypt('x'), url: 'https://zabbix.invalid' },
      key: { type: 'sshKey', url: URL_8006 },
    });
    await succeeds();
  });

  await check('with several, the call is refused and their ids are listed', async () => {
    store({ 'proxmox-b': TOKEN_RECORD, 'lab-a': TICKET_RECORD });
    await refused(undefined, /Pass creds_id to choose one: .*lab-a.*proxmox-b/);
    assert.deepEqual(requests, []);
    await succeeds('lab-a');
  });

  await check('an id every object inherits is not found', async () => {
    store({ a: TICKET_RECORD });
    for (const id of ['__proto__', 'constructor', 'toString']) {
      await refused(id, /not found/);
    }
    assert.deepEqual(requests, []);
  });

  await check('a credential for something else on the default port is not sent to port 8006', async () => {
    store({ web: { ...TICKET_RECORD, url: 'https://web.invalid' } });
    await refused('web', /does not say that it is for Proxmox/);
    await refused(undefined, /No Proxmox credentials found/);
    assert.deepEqual(requests, []);
  });

  await check('a url without a port means 8006 when the credential says it is for Proxmox', async () => {
    store({ web: { ...TOKEN_RECORD, url: 'https://pve.invalid', notes: 'the Proxmox cluster' } });
    await succeeds('web');
    assert.deepEqual(requests, ['GET pve.invalid:8006/api2/json/nodes']);
  });

  await check('a port in the url is used, and an IPv6 host is connected to without its brackets', async () => {
    store({
      a: { ...TOKEN_RECORD, url: 'https://[2001:db8::1]:8443', notes: 'proxmox' },
      b: { ...TOKEN_RECORD, url: 'https://x.invalid:9000', notes: 'proxmox' },
    });
    await succeeds('b');
    await succeeds('a');
    assert.deepEqual(requests, ['GET x.invalid:9000/api2/json/nodes', 'GET 2001:db8::1:8443/api2/json/nodes']);
  });

  await check('a host and port from before the url field still work, and are checked', async () => {
    const { url: _url, ...rest } = TOKEN_RECORD;
    const record = { ...rest, notes: 'proxmox' };
    store({
      good: { ...record, customField1: 'pve.invalid', customField2: '8443' },
      host: { ...record, customField1: 'pve.invalid/x@y' },
      port: { ...record, customField1: 'pve.invalid', customField2: '99999' },
    });
    await succeeds('good');
    await refused('host', /not a host name/);
    await refused('port', /not a port number/);
    assert.deepEqual(requests, ['GET pve.invalid:8443/api2/json/nodes']);
  });
}

async function testDestinations() {
  await check('a port written in the url is used, the default one included', async () => {
    store({ 'proxmox-a': { ...TOKEN_RECORD, url: 'https://pve.invalid:443' } });
    await succeeds('proxmox-a');
    assert.deepEqual(requests, ['GET pve.invalid:443/api2/json/nodes']);
  });

  await check('a credential for something else is not used, whatever port or field names its host', async () => {
    const { url: _url, ...record } = TICKET_RECORD;
    store({
      port: { ...TICKET_RECORD, url: 'https://zabbix.invalid:8443' },
      field: { ...record, customField1: 'db.invalid' },
    });
    await refused('port', /does not say that it is for Proxmox/);
    await refused('field', /does not say that it is for Proxmox/);
    assert.deepEqual(requests, []);
  });

  await check('a value in the store that is not a record is passed over', async () => {
    store({ broken: null, a: TOKEN_RECORD });
    await succeeds();
    await refused('broken', /not found/);
  });

  await check('an answer that is JSON but not a Proxmox answer is an error', async () => {
    store({ a: TOKEN_RECORD });
    for (const body of ['text', 7, null, [], {}, { message: 'x' }]) {
      onGet = (_request, response) => json(response, 200, body);
      await refused('a', /JSON that is not a Proxmox answer/);
    }
    for (const data of ['text', 7, { a: 1 }]) {
      onGet = (_request, response) => json(response, 200, { data });
      await refused('a', /something other than what was asked for/);
    }
    onGet = (_request, response) => json(response, 200, { data: null });
    await succeeds('a');
  });
}

// --- 2. The audit log ------------------------------------------------------------------------------------

async function testAudit() {
  await check('every call logs one use, with the caller, the destination and the TLS setting', async () => {
    store({ a: { ...TICKET_RECORD, verify_ssl: false } });
    await succeeds('a');
    await succeeds('a');
    const uses = auditLines().filter((line) => line.action === 'use');
    assert.equal(uses.length, 2, 'a call with a reused ticket is a use too');
    for (const use of uses) {
      assert.equal(use.id, 'a');
      assert.equal(use.actor, 'oauth:user-42');
      assert.equal(use.plugin, 'proxmox');
      assert.equal(use.destination, URL_8006);
      assert.equal(use.verify_ssl, false);
      assert.equal(use.request, '/api2/json/nodes');
    }
  });

  await check('an id that is not in the store is logged', async () => {
    store({ a: TICKET_RECORD });
    await refused('missing', /not found/);
    assert.equal(auditLines()[0].outcome, 'not-found');
    assert.equal(auditLines()[0].id, 'missing');
  });

  await check('a call that cannot choose or use a credential logs one line too', async () => {
    store({ web: { type: 'sshKey' } });
    await refused(undefined, /No Proxmox credentials found/);
    store({ a: TICKET_RECORD, b: TOKEN_RECORD, web: { type: 'sshKey' } });
    await refused(undefined, /Pass creds_id/);
    await refused('web', /which Proxmox cannot use/);
    assert.deepEqual(
      auditLines().map(({ action, id, outcome }) => [action, id, outcome]),
      [
        ['use', 'NONE', 'no-default'],
        ['use', 'NONE', 'no-default'],
        ['use', 'web', 'refused'],
      ],
    );
  });

  await check('a use that cannot be logged does not happen', async () => {
    store({ a: TICKET_RECORD, b: TOKEN_RECORD });
    fs.mkdirSync(AUDIT);
    const realError = console.error;
    console.error = () => {};
    try {
      await refused('a', /audit log could not be written/);
      await refused('b', /audit log could not be written/);
    } finally {
      console.error = realError;
    }
    assert.deepEqual(requests, [], 'something was sent');
  });
}

// --- 3. Echoed secrets --------------------------------------------------------------------------------------

/** Everything an answer could hold of what was sent, in the encodings an echo uses. */
function assertNoSecret(text) {
  const plain = JSON.parse(text)
    .content.map((part) => part.text)
    .join('\n');
  for (const secret of [PASSWORD, TOKEN, TICKET, CSRF, 'synthetic']) {
    for (const form of [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]) {
      assert.equal(plain.includes(form), false, `the result holds ${form}: ${plain.slice(0, 500)}`);
    }
  }
}

async function testEchoes() {
  const records = { ticket: TICKET_RECORD, token: TOKEN_RECORD };
  const echoes = {
    'an error page that quotes the headers': (request, response) => {
      response.writeHead(500);
      response.end(`Bad gateway. ${JSON.stringify(request.headers)}`);
    },
    'an error in JSON': (request, response) => json(response, 500, { message: request.headers }),
    'a page that is not JSON': (request, response) => {
      response.writeHead(200);
      response.end(request.headers.authorization ?? request.headers.cookie);
    },
    'an errors list': (request, response) =>
      json(response, 200, { errors: [request.headers.authorization ?? request.headers.cookie] }),
    data: (request, response) =>
      json(response, 200, { data: [{ node: 'n', status: 'online', echo: request.headers }] }),
  };
  for (const [what, handler] of Object.entries(echoes)) {
    for (const id of Object.keys(records)) {
      await check(`${what} does not bring the secret back (${id})`, async () => {
        store(records);
        onGet = handler;
        const { text } = await listNodes(id);
        assertNoSecret(text);
        assert.match(text, /\[redacted\]/, `nothing was redacted: ${text}`);
      });
    }
  }

  const loginEchoes = {
    'the form': (body) => body,
    'the decoded password': (body) => new URLSearchParams(body).get('password'),
    'the password in JSON': (body) => JSON.stringify({ password: new URLSearchParams(body).get('password') }),
    'the password in base64': (body) => Buffer.from(new URLSearchParams(body).get('password')).toString('base64'),
    'the password in lower-case percent encoding': (body) => body.replace(/%[0-9A-F]{2}/g, (x) => x.toLowerCase()),
    // Cut in the middle by the length limit on what an error quotes.
    'the password across the length limit': (body) => 'x'.repeat(190) + new URLSearchParams(body).get('password'),
  };
  for (const [what, echo] of Object.entries(loginEchoes)) {
    await check(`a login answer that repeats ${what} does not bring it back`, async () => {
      store(records);
      onLogin = (_request, body, response) => {
        response.writeHead(401);
        response.end(echo(body));
      };
      const { failed, text } = await listNodes('ticket');
      assert.equal(failed, true);
      assertNoSecret(text);
      assert.doesNotMatch(text, new RegExp(Buffer.from(PASSWORD).toString('base64').slice(0, 12)));
      assert.doesNotMatch(text, /p\\*"w/, 'part of the password is left');
      assert.doesNotMatch(text, /p%22w/i, 'part of the password is left');
    });
  }

  await check('the cause of an error holds no secret either, because the server logs it', async () => {
    store(records);
    onLogin = (_request, body, response) => {
      response.writeHead(200);
      response.end(new URLSearchParams(body).get('password'));
    };
    const error = await client.proxmoxApiRequest('/api2/json/nodes', 'ticket').then(
      () => assert.fail('expected an error'),
      (reason) => reason,
    );
    assert.doesNotMatch(`${error.message} ${error.cause?.message} ${error.cause?.stack}`, /synthetic|p"w/);
  });

  // Some serialisers escape characters that need no escape. Parsing would bring the secret back.
  const escaped = (value) =>
    JSON.stringify(value).replace(/[^\w\s"\\{}[\]:,]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  for (const status of [200, 500]) {
    await check(`JSON escapes do not bring a secret back (HTTP ${status})`, async () => {
      store(records);
      onGet = (request, response) => {
        response.writeHead(status);
        response.end(
          escaped({
            data: [{ node: 'n', status: 'online', headers: request.headers, [request.headers.cookie ?? 'x']: 1 }],
          }),
        );
      };
      for (const id of Object.keys(records)) {
        const { text } = await listNodes(id);
        assertNoSecret(text);
        assert.match(text, /\[redacted\]/);
      }
    });
  }
  await check('JSON escapes in a login answer do not bring the password back', async () => {
    store(records);
    onLogin = (_request, body, response) => {
      response.writeHead(401);
      response.end(escaped({ form: new URLSearchParams(body).get('password') }));
    };
    assert.match(await refused('ticket', /Body: \{\\"form\\":\\"\[redacted\]/), /401/);
  });

  await check('where a long text is cut, no part of a secret is left at the end', () => {
    const { redactForError } = require(path.join(PLUGIN_DIST, 'redact.js'));
    const secret = Array.from({ length: 300 }, (_, index) => String.fromCharCode(0x61 + (index % 26))).join('');
    for (let offset = 0; offset < 300; offset += 7) {
      const text = redactForError('-'.repeat(offset) + secret.repeat(100), [secret]);
      assert.doesNotMatch(text.replaceAll('[redacted]', ''), /[a-z]/, `offset ${offset}: ${text.slice(-80)}`);
      assert.ok(text.length < 5000);
    }
  });

  await check('digits of a password inside a number leave the answer valid', async () => {
    store({ a: { ...TICKET_RECORD, password: encrypt('17179869184') } });
    onGet = (_request, response) =>
      json(response, 200, { data: [{ node: 'n', status: 'online', maxmem: 117179869184 }] });
    assert.match(await succeeds('a'), /117179869184/);
  });

  await check('an errors value that is not a list is reported', async () => {
    store(records);
    onGet = (_request, response) => json(response, 200, { errors: { vmid: 'wrong value' } });
    await refused('token', /Proxmox API error: .*wrong value/);
  });

  await check('a short secret does not damage the data', async () => {
    store({ a: { ...TICKET_RECORD, password: encrypt('n') } });
    onGet = (_request, response) => json(response, 200, { data: [{ node: 'nnn', status: 'online' }] });
    assert.match(await succeeds('a'), /nnn/);
  });

  await check('a redirect is not followed', async () => {
    store(records);
    onGet = (_request, response) => {
      response.writeHead(302, { Location: 'https://other.invalid/' });
      response.end();
    };
    await refused('token', /302/);
    assert.equal(requests.length, 1);
  });
}

// --- 4. Time and size -----------------------------------------------------------------------------------------

/** Run fn with the plugin's 30 second deadline shortened. Its clock is the global setTimeout. */
async function withShortDeadline(fn) {
  const real = global.setTimeout;
  const asked = [];
  global.setTimeout = (callback, delay, ...rest) => {
    if (delay > 20_000) {
      asked.push(delay);
      return real(callback, 300, ...rest);
    }
    return real(callback, delay, ...rest);
  };
  try {
    return { value: await fn(), asked };
  } finally {
    global.setTimeout = real;
  }
}

async function within(milliseconds, promise) {
  let timer;
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no result within ${milliseconds} ms`)), milliseconds);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function testBounds() {
  await check('a server that keeps sending a little is cut off', async () => {
    store({ a: TOKEN_RECORD });
    let drip;
    const closed = new Promise((resolve) => {
      onGet = (_request, response) => {
        response.writeHead(200);
        drip = setInterval(() => response.write(' '), 20);
        response.on('close', resolve);
      };
    });
    try {
      const { value, asked } = await withShortDeadline(() => within(5000, listNodes('a')));
      assert.equal(value.failed, true);
      assert.match(value.text, /within 30 seconds/);
      assert.ok(asked.every((delay) => delay <= 30_000));
      await within(5000, closed);
    } finally {
      clearInterval(drip);
    }
  });

  await check('an answer that is too large is cut off', async () => {
    store({ a: TOKEN_RECORD });
    let sent = 0;
    onGet = (_request, response) => {
      response.writeHead(200);
      const block = Buffer.alloc(1024 * 1024, 0x20);
      const more = () => {
        while (sent < 64 && !response.destroyed) {
          sent += 1;
          if (!response.write(block)) {
            response.once('drain', more);
            return;
          }
        }
        response.end('{"data":[]}');
      };
      more();
    };
    const { failed, text } = await within(20_000, listNodes('a'));
    assert.equal(failed, true, `a 64 MiB answer was read: ${text.slice(0, 200)}`);
    assert.match(text, /larger than 16 MiB/);
    assert.ok(sent < 64, 'the whole answer was read');
  });

  await check('a request that cannot be sent is an error, and nothing is left running', async () => {
    store({ a: { ...TOKEN_RECORD, apiKey: encrypt(`${TOKEN}\n`) } });
    let uncaught;
    const onUncaught = (error) => {
      uncaught = error;
    };
    process.on('uncaughtException', onUncaught);
    try {
      const { value, asked } = await withShortDeadline(() => listNodes('a'));
      assert.equal(value.failed, true);
      assertNoSecret(value.text);
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(uncaught, undefined, `an error was thrown later: ${uncaught}`);
      assert.deepEqual(asked, [], 'a deadline was set for a request that was never made');
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  await check('a ticket that is not a header value is refused and not kept', async () => {
    store({ a: TICKET_RECORD });
    for (const ticket of ['PVE:x\nSet: y', 'e', `PVE:${'x'.repeat(100_000)}`, { a: 1 }]) {
      onLogin = (_request, _body, response) => json(response, 200, { data: { ticket } });
      assert.equal((await listNodes('a')).failed, true, JSON.stringify(ticket).slice(0, 40));
    }
    assert.equal(logins(), 4);
    assert.equal(requests.length, 4, 'a refused ticket was sent');
  });

  await check('a large answer full of a short secret is handled quickly', async () => {
    store({ a: { ...TICKET_RECORD, password: encrypt('e') } });
    onLogin = (_request, _body, response) =>
      json(response, 200, { data: { ticket: TICKET, CSRFPreventionToken: 'd' } });
    onGet = (_request, response) => {
      response.writeHead(500);
      response.end(Buffer.alloc(15 * 1024 * 1024, 0x65));
    };
    const started = Date.now();
    const text = await refused('a', /500/);
    assert.ok(Date.now() - started < 5000, `it took ${Date.now() - started} ms`);
    assert.ok(text.length < 2000);
  });

  await check('an answer cut off in the middle is an error at once', async () => {
    store({ a: TOKEN_RECORD });
    onGet = (request, response) => {
      response.writeHead(200, { 'Content-Length': 1000 });
      response.write('{"data":[');
      setTimeout(() => request.socket.destroy(), 50);
    };
    const { failed, text } = await within(5000, listNodes('a'));
    assert.equal(failed, true);
    assert.match(text, /before the answer was complete/);
  });

  await check('a character split between two packets arrives whole', async () => {
    store({ a: TOKEN_RECORD });
    onGet = (_request, response) => {
      const body = Buffer.from('{"data":[{"node":"ü","status":"online"}]}');
      const cut = body.indexOf(0xc3) + 1;
      response.writeHead(200);
      response.write(body.subarray(0, cut));
      setTimeout(() => response.end(body.subarray(cut)), 50);
    };
    assert.match(await succeeds('a'), /ü/);
  });
}

// --- 5. Tickets --------------------------------------------------------------------------------------------------

async function testTickets() {
  await check('a ticket is reused, so the password is sent once', async () => {
    store({ a: TICKET_RECORD });
    await succeeds('a');
    await succeeds('a');
    assert.equal(logins(), 1);
  });

  await check('a changed credential logs in again, and a removed one is not found', async () => {
    store({ a: TICKET_RECORD });
    await succeeds('a');
    store({ a: { ...TICKET_RECORD, updatedAt: '2026-01-01T00:00:00.000Z' } });
    await succeeds('a');
    assert.equal(logins(), 2);
    store({ a: { ...TICKET_RECORD, updatedAt: '2026-01-01T00:00:00.000Z', url: 'https://new.invalid:8006' } });
    await succeeds('a');
    assert.equal(logins(), 3);
    store({});
    await refused('a', /not found/);
  });

  await check('a ticket is dropped after ten minutes', async () => {
    store({ a: TICKET_RECORD });
    await succeeds('a');
    const realNow = Date.now;
    Date.now = () => realNow() + 11 * 60 * 1000;
    try {
      await succeeds('a');
    } finally {
      Date.now = realNow;
    }
    assert.equal(logins(), 2);
  });

  await check('a reused ticket the server no longer accepts leads to one new login', async () => {
    store({ a: TICKET_RECORD });
    await succeeds('a');
    let refusals = 1;
    onGet = (request, response) => {
      if (refusals > 0) {
        refusals -= 1;
        json(response, 401, {});
      } else {
        normalGet(request, response);
      }
    };
    await succeeds('a');
    assert.equal(logins(), 2);
  });

  await check('a server that refuses every ticket is not asked again and again', async () => {
    store({ a: TICKET_RECORD });
    onGet = (_request, response) => json(response, 401, {});
    await refused('a', /401/);
    assert.equal(requests.length, 2);
    await refused('a', /401/);
    assert.equal(requests.length, 4, 'a refused ticket must not be kept');
  });

  await check('a ticket refused after logging in again is not kept either', async () => {
    store({ a: TICKET_RECORD });
    await succeeds('a');
    onGet = (_request, response) => json(response, 401, {});
    await refused('a', /401/);
    requests = [];
    await refused('a', /401/);
    assert.equal(requests.length, 2, 'expected one login and one request');
  });

  await check('calls made together log in once', async () => {
    store({ a: TICKET_RECORD });
    await Promise.all(Array.from({ length: 8 }, () => succeeds('a')));
    assert.equal(logins(), 1);
  });
}

async function main() {
  try {
    serverPort = await listenEphemeral(server);
    plugin = await captureTypedPlugin('proxmox');
    await testSelection();
    await testDestinations();
    await testAudit();
    await testEchoes();
    await testBounds();
    await testTickets();
  } finally {
    https.request = realRequest;
    server.closeAllConnections();
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_proxmox_credential_use (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_proxmox_credential_use');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
