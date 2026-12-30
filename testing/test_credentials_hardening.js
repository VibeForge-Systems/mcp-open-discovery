'use strict';

// What the credentials tools promise about the secrets they hold, checked through the registered
// tool handlers and against the files they leave behind:
//
//   1. An id finds a stored record or nothing. New ids follow a pattern; older ones keep working.
//   2. A secret stays with the origin it was stored for, and with the certificate check it had.
//   3. Free-text notes are not settings, except in a record from before the settings had fields.
//   4. A secret leaves the store only through a tool the operator turned on, and never unrecorded.
//   5. Values are bounded, and cannot draw anything of their own in markdown.
//   6. Every line of the audit log names the caller. The log rotates, and the files are private.
//
// No network. Built output is read from dist-ts (npm run build:ts).

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const CRYPTO_MODULE = path.join(REPO, 'dist-ts', 'plugins', 'src', 'credentials', 'src', 'creds-crypto.js');

// DATA_DIR is read when the plugin loads. It does not exist yet: the plugin has to create it.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'od-creds-hardening-'));
const dataDir = path.join(root, 'data');
process.env.DATA_DIR = dataDir;
process.env.MCP_CREDS_KEY = crypto.randomBytes(32).toString('base64');
delete process.env.MCP_CREDS_ALLOW_REVEAL;

const STORE = path.join(dataDir, 'mcp_creds_store.json');
const AUDIT = path.join(dataDir, 'mcp_creds_audit.log');

const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');
const { encryptWith, getCredsKey } = require(CRYPTO_MODULE);
const encrypt = (text) => encryptWith(text, getCredsKey());

const SECRET = 'synthetic-secret-value-0001';
const CALLER = { authInfo: { clientId: 'client-1', extra: { sub: 'user-42' } } };
const POSIX = process.platform !== 'win32';

let tools;
let revealTools;
let failures = 0;

async function check(label, fn) {
  fs.rmSync(dataDir, { recursive: true, force: true });
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

/** Call a tool by the last part of its name, as an authenticated caller. */
async function call(name, args, plugin = tools) {
  const tool = plugin.findTool(`mcp_od_credentials_${name}`);
  assert.ok(tool, `mcp_od_credentials_${name} is not registered`);
  const result = await tool.handler({ response_format: 'json', ...args }, CALLER);
  const text = result.content.map((part) => part.text).join('\n');
  return { failed: result.isError === true, text };
}

async function succeeds(name, args, plugin) {
  const { failed, text } = await call(name, args, plugin);
  assert.equal(failed, false, `${name} failed: ${text}`);
  return JSON.parse(text);
}

async function refused(name, args, pattern, plugin) {
  const { failed, text } = await call(name, args, plugin);
  assert.equal(failed, true, `${name} ${JSON.stringify(args).slice(0, 200)} was not refused: ${text.slice(0, 300)}`);
  assert.match(text, pattern);
  return text;
}

function writeStore(records) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(STORE, JSON.stringify(records));
}

const readStore = () => JSON.parse(fs.readFileSync(STORE, 'utf8'));
const auditLines = () =>
  fs
    .readFileSync(AUDIT, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
const modeOf = (file) => fs.statSync(file).mode & 0o777;

// --- 1. Ids ---------------------------------------------------------------------------------------

async function testIds() {
  await check('an id that only names something every object inherits is not found', async () => {
    await succeeds('add', { id: 'real', type: 'password', password: SECRET });
    const before = fs.readFileSync(STORE, 'utf8');
    for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      await refused('get', { id }, /not found/);
      await refused('update', { id, username: 'x' }, /not found/);
      await refused('remove', { id }, /not found/);
    }
    assert.equal(fs.readFileSync(STORE, 'utf8'), before, 'the store changed');
    assert.equal({}.username, undefined, 'Object.prototype was changed');
  });

  await check('a new id must follow the pattern', async () => {
    const bad = ['__proto__', 'constructor', 'toString', '-x', '.x', 'a b', 'a/b', 'a|b', 'a\nb', 'é', 'a'.repeat(129)];
    for (const id of bad) {
      await refused('add', { id, type: 'password', password: SECRET }, /cannot be used as a credential id/);
    }
    for (const id of ['a', 'proxmox-1', 'root@pam:lab_2.x', 'a'.repeat(128)]) {
      await succeeds('add', { id, type: 'password', password: SECRET });
    }
  });

  await check('a stored record whose id the pattern would refuse can still be read, updated and removed', async () => {
    const id = 'old id / with | everything';
    writeStore({ [id]: { id, type: 'password', password: encrypt(SECRET) } });
    assert.equal((await succeeds('get', { id })).id, id);
    await succeeds('update', { id, username: 'someone' });
    assert.equal(readStore()[id].username, 'someone');
    await succeeds('remove', { id });
    assert.deepEqual(readStore(), {});
  });
}

async function testThroughTheSdk() {
  await check('over MCP, the tools are still listed after an id that names something inherited', async () => {
    const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
    const { createPlugin } = require(path.join(path.dirname(CRYPTO_MODULE), 'index.js'));
    const server = new McpServer({ name: 'creds', version: '1.0.0' }, { capabilities: { tools: {} } });
    await createPlugin(server);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'creds-client', version: '1.0.0' }, { capabilities: {} });
    await server.connect(serverSide);
    await mcp.connect(clientSide);
    try {
      writeStore({ real: { id: 'real', type: 'password' } });
      const before = (await mcp.listTools()).tools.length;
      for (const id of ['__proto__', 'constructor']) {
        const result = await mcp.callTool({
          name: 'mcp_od_credentials_update',
          arguments: { id, username: 'x', url: 'https://x.invalid', notes: 'x' },
        });
        assert.equal(result.isError, true, id);
      }
      assert.equal((await mcp.listTools()).tools.length, before);
      assert.equal({}.notes, undefined, 'every object now has notes');
    } finally {
      await mcp.close();
      await server.close();
    }
  });
}

// --- 2. Where a secret may go ----------------------------------------------------------------------

async function testDestination() {
  const add = (extra = {}) =>
    succeeds('add', {
      id: 'c',
      type: 'password',
      username: 'u',
      password: SECRET,
      url: 'https://pve.invalid:8006',
      ...extra,
    });

  await check('another scheme, host or port needs the secret in the same call', async () => {
    await add();
    const before = readStore();
    for (const url of ['https://other.invalid:8006', 'https://pve.invalid:8007', 'https://pve.invalid', '']) {
      await refused('update', { id: 'c', url }, /must supply its stored secrets again\. Missing: password/);
    }
    assert.deepEqual(readStore(), before, 'a refused update changed the store');
    await succeeds('update', { id: 'c', url: 'https://other.invalid:8006', password: 'replacement' });
    assert.equal(readStore().c.url, 'https://other.invalid:8006');
  });

  await check('a record without a url needs the secret for its first one', async () => {
    await add({ url: undefined });
    await refused('update', { id: 'c', url: 'https://other.invalid:8006' }, /Missing: password/);
  });

  await check('every stored secret is needed, and an empty string removes one', async () => {
    await add({ apiKey: 'synthetic-key' });
    const url = 'https://other.invalid:8006';
    await refused('update', { id: 'c', url, password: 'replacement' }, /Missing: apiKey/);
    await succeeds('update', { id: 'c', url, password: 'replacement', apiKey: '' });
    assert.equal('apiKey' in readStore().c, false, 'the key should be gone');
  });

  await check('turning the certificate check off needs the secret, turning it on does not', async () => {
    await add();
    await refused('update', { id: 'c', verify_ssl: false }, /verify_ssl.*Missing: password/);
    assert.notEqual(readStore().c.verify_ssl, false);
    await succeeds('update', { id: 'c', verify_ssl: false, password: SECRET });
    assert.equal(readStore().c.verify_ssl, false);
    await succeeds('update', { id: 'c', verify_ssl: true });
    assert.equal(readStore().c.verify_ssl, true);
  });

  await check('notes that would choose another port need the secret', async () => {
    await add({ url: 'https://web.invalid' });
    await refused(
      'update',
      { id: 'c', notes: 'proxmox' },
      /from https:\/\/web\.invalid to https:\/\/web\.invalid:8006/,
    );
    await succeeds('update', { id: 'c', notes: 'anything else' });
    await refused('update', { id: 'c', url: 'https://web.invalid:8006' }, /Missing: password/);
    await succeeds('update', { id: 'c', url: 'https://web.invalid:443' });
    await succeeds('update', { id: 'c', notes: 'proxmox' });
  });

  await check('a change that sends the secret nowhere else does not need it', async () => {
    await add();
    await succeeds('update', { id: 'c', url: 'https://PVE.invalid:8006/ui', username: 'v', notes: 'n', realm: 'pve' });
    assert.equal(readStore().c.url, 'https://PVE.invalid:8006/ui');
  });

  await check('a refused change is in the audit log, with the old and the new origin', async () => {
    await add();
    await call('update', { id: 'c', url: 'https://other.invalid/x' });
    const line = auditLines().at(-1);
    assert.equal(line.action, 'update');
    assert.equal(line.outcome, 'refused');
    assert.equal(line.actor, 'oauth:user-42');
    assert.equal(line.from, 'https://pve.invalid:8006');
    assert.equal(line.to, 'https://other.invalid');
  });

  await check('a url must be https, and must not carry a password', async () => {
    const base = { id: 'n', type: 'password', password: SECRET };
    await refused('add', { ...base, url: 'http://pve.invalid:8006' }, /must start with https/);
    await refused('add', { ...base, url: 'pve.invalid' }, /not a valid URL/);
    const text = await refused('add', { ...base, url: 'https://u:hunter2hunter2@pve.invalid' }, /must not contain/);
    assert.doesNotMatch(text, /hunter2/, 'the message repeats the password');
  });

  await check('a password in the url of an older record is not shown', async () => {
    writeStore({ old: { id: 'old', type: 'password', url: 'https://u:hunter2hunter2@pve.invalid:8006/x' } });
    for (const { text } of [await call('list', {}), await call('get', { id: 'old' })]) {
      assert.doesNotMatch(text, /hunter2/);
      assert.match(text, /https:\/\/pve\.invalid:8006\/x/);
    }
    for (const url of ['https:/u:hunter2@h:1', 'https:\\\\u:hunter2@h:1', 'https://u:hun/hunter2@h:1', 'u:hunter2@h']) {
      writeStore({ old: { id: 'old', type: 'password', url } });
      assert.doesNotMatch((await call('list', {})).text, /hunter2/, url);
    }
  });
}

// --- 3. Notes ---------------------------------------------------------------------------------------

async function testNotes() {
  await check('notes written now set neither the realm nor the certificate check', async () => {
    const notes = 'lab, realm:pve, verify_ssl:false';
    const added = await succeeds('add', { id: 'a', type: 'password', password: SECRET, notes });
    assert.match(added.message, /notes are not settings/, 'the caller should be told');
    await succeeds('add', { id: 'b', type: 'password', password: SECRET });
    await succeeds('update', { id: 'b', notes });
    for (const credential of (await succeeds('list', {})).credentials) {
      assert.equal(credential.verify_ssl, true, `${credential.id}.verify_ssl`);
      assert.equal(credential.realm, 'pam', `${credential.id}.realm`);
    }
  });

  await check('a marker in an older record becomes the field, and is saved with the next write', async () => {
    writeStore({
      old: { id: 'old', type: 'password', password: encrypt(SECRET), notes: 'realm:pve, verify_ssl:false' },
    });
    const [listed] = (await succeeds('list', {})).credentials;
    assert.equal(listed.realm, 'pve');
    assert.equal(listed.verify_ssl, false);
    await succeeds('update', { id: 'old', notes: 'tidied up' });
    assert.equal(readStore().old.realm, 'pve');
    assert.equal(readStore().old.verify_ssl, false);
  });
}

// --- 4. Reveal --------------------------------------------------------------------------------------

async function testReveal() {
  await check('no tool returns a secret by default', async () => {
    assert.equal(tools.findTool('mcp_od_credentials_reveal'), undefined, 'the reveal tool is registered');
    await succeeds('add', { id: 'c', type: 'password', password: SECRET });
    for (const format of ['json', 'markdown']) {
      const { text } = await call('get', { id: 'c', reveal: true, response_format: format });
      assert.doesNotMatch(text, new RegExp(SECRET));
      assert.doesNotMatch(text, /0001/, 'the end of the secret is shown');
    }
    assert.equal('reveal' in tools.findTool('mcp_od_credentials_get').inputSchema.shape, false);
  });

  await check('with MCP_CREDS_ALLOW_REVEAL a separate tool returns it, and is not marked read-only', async () => {
    await succeeds('add', { id: 'c', type: 'password', password: SECRET });
    assert.equal(revealTools.findTool('mcp_od_credentials_reveal').annotations.readOnlyHint, false);
    assert.equal((await succeeds('reveal', { id: 'c' }, revealTools)).password, SECRET);
    const line = auditLines().at(-1);
    assert.equal(line.action, 'get-reveal');
    assert.equal(line.actor, 'oauth:user-42');
    assert.deepEqual(line.fields, ['password']);
    const { text } = await call('get', { id: 'c', reveal: true }, revealTools);
    assert.doesNotMatch(text, new RegExp(SECRET), 'get still reveals when the flag is on');
  });

  await check('a reveal that cannot be logged is refused; a masked read is not', async () => {
    await succeeds('add', { id: 'c', type: 'password', password: SECRET });
    fs.rmSync(AUDIT);
    fs.mkdirSync(AUDIT);
    const realError = console.error;
    const reported = [];
    console.error = (message) => reported.push(String(message));
    try {
      const text = await refused('reveal', { id: 'c' }, /audit log could not be written/, revealTools);
      assert.doesNotMatch(text, new RegExp(SECRET));
      await succeeds('get', { id: 'c' });
    } finally {
      console.error = realError;
    }
    assert.match(reported.join('\n'), /AUDIT WRITE FAILED/, 'the operator must be told');
    assert.doesNotMatch(reported.join('\n'), new RegExp(SECRET));
  });
}

// --- 5. Bounds and markdown ---------------------------------------------------------------------------

async function testBounds() {
  await check('fields are bounded, in the schema and in the store', async () => {
    const long = {
      notes: 'n'.repeat(100_000),
      password: 'p'.repeat(1_000_000),
      url: `https://x/${'u'.repeat(100_000)}`,
    };
    const schema = tools.findTool('mcp_od_credentials_add').inputSchema;
    for (const [field, value] of Object.entries(long)) {
      const args = { id: 'c', type: 'password', [field]: value };
      assert.equal(schema.safeParse(args).success, false, `the schema accepts a huge ${field}`);
      await refused('add', args, new RegExp(`${field} is \\d+ characters long`));
    }
    await refused('add', { id: 'c', type: 'password', username: 'a\nb' }, /control characters/);
  });

  await check('the number of credentials is bounded', async () => {
    const records = {};
    for (let index = 0; index < 1000; index += 1) {
      records[`c${index}`] = { id: `c${index}`, type: 'password' };
    }
    writeStore(records);
    await refused('add', { id: 'more', type: 'password', password: SECRET }, /which is the limit/);
  });

  await check('a stored value cannot add a row or a cell to the markdown', async () => {
    writeStore({ c: { id: 'c', type: 'password', username: 'u |\n| forged | row \\| x' } });
    const { text } = await call('list', { response_format: 'markdown' });
    const rows = text.split('\n').filter((line) => line.startsWith('|'));
    assert.equal(rows.length, 3, `expected a header, a rule and one row:\n${text}`);
    const cells = rows[2].replace(/\\[\\|]/g, '').split('|').length - 2;
    assert.equal(cells, 6, `expected six cells: ${rows[2]}`);
  });
}

// --- 6. The audit log and the files --------------------------------------------------------------------

async function testAuditAndFiles() {
  await check('every operation is logged with its caller, one that found nothing included', async () => {
    await succeeds('add', { id: 'c', type: 'password', password: SECRET, url: 'https://pve.invalid:8006' });
    await succeeds('get', { id: 'c' });
    await succeeds('list', {});
    await succeeds('update', { id: 'c', notes: 'n' });
    await succeeds('remove', { id: 'c' });
    await call('get', { id: 'missing' });
    const lines = auditLines();
    assert.deepEqual(
      lines.map((line) => line.action),
      ['add', 'get', 'list', 'update', 'remove', 'get'],
    );
    for (const line of lines) {
      assert.equal(line.actor, 'oauth:user-42', JSON.stringify(line));
      assert.equal(line.plugin, 'credentials');
    }
    assert.equal(lines[0].destination, 'https://pve.invalid:8006');
    assert.equal(lines.at(-1).outcome, 'not-found');
    assert.doesNotMatch(fs.readFileSync(AUDIT, 'utf8'), new RegExp(SECRET));
  });

  await check('an operation that is refused or fails logs one line that says so', async () => {
    writeStore({ bad: { id: 'bad', type: 'password', password: 'gcm:AAAA:AAAA:AAAA' }, broken: null });
    const calls = [
      ['add', { id: 'bad', type: 'password' }],
      ['add', { id: 'a b', type: 'password' }],
      ['update', { id: 'bad' }],
      ['update', { id: 'bad', url: 'http://x' }],
      ['remove', { id: 'broken' }],
      ['rotate_key', {}],
      ['get', { id: 'bad' }],
      ['reveal', { id: 'bad' }],
    ];
    for (const [name, args] of calls) {
      assert.equal((await call(name, args, revealTools)).failed, true, name);
    }
    await succeeds('list', {});
    assert.deepEqual(
      auditLines().map(({ action, outcome }) => [action, outcome]),
      [
        ['add', 'refused'],
        ['add', 'refused'],
        ['update', 'refused'],
        ['update', 'refused'],
        ['remove', 'not-found'],
        ['rotate', 'refused'],
        ['get', 'failed'],
        ['get-reveal', 'failed'],
        ['list', undefined],
      ],
    );
  });

  await check('what a caller asks for cannot fill the log or forge a line in it', async () => {
    await call('get', { id: `x\n{"action":"forged"}${'y'.repeat(1_000_000)}` });
    assert.equal(auditLines().length, 1);
    assert.ok(fs.statSync(AUDIT).size < 2000, `one line took ${fs.statSync(AUDIT).size} bytes`);
  });

  await check('the log is rotated at 10 MiB, and five old ones are kept', async () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(AUDIT, 'newest');
    fs.truncateSync(AUDIT, 10 * 1024 * 1024);
    for (let index = 1; index <= 5; index += 1) {
      fs.writeFileSync(`${AUDIT}.${index}`, `old ${index}`);
    }
    await call('list', {});
    assert.equal(auditLines().length, 1);
    assert.equal(fs.statSync(`${AUDIT}.1`).size, 10 * 1024 * 1024);
    assert.equal(fs.readFileSync(`${AUDIT}.5`, 'utf8'), 'old 4');
    assert.equal(fs.existsSync(`${AUDIT}.6`), false);
  });

  if (!POSIX) {
    return;
  }

  await check('the data directory and the audit log are created for this account only', async () => {
    const previous = process.umask(0o022);
    try {
      await succeeds('add', { id: 'c', type: 'password', password: SECRET });
    } finally {
      process.umask(previous);
    }
    assert.equal(modeOf(dataDir).toString(8), '700');
    assert.equal(modeOf(AUDIT).toString(8), '600');
    assert.equal(modeOf(STORE).toString(8), '600');
  });

  await check('an audit log every account can read is closed to them, and stays readable for its group', async () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(AUDIT, '');
    fs.chmodSync(AUDIT, 0o664);
    await call('list', {});
    assert.equal(modeOf(AUDIT).toString(8), '640');
  });

  await check('a log every account can read is closed to them before it is put aside', async () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(AUDIT, '');
    fs.truncateSync(AUDIT, 10 * 1024 * 1024);
    fs.chmodSync(AUDIT, 0o666);
    await call('list', {});
    assert.equal(modeOf(`${AUDIT}.1`).toString(8), '640');
  });

  await check('the server says so when the key file is open to other accounts', () => {
    fs.mkdirSync(dataDir, { recursive: true });
    const key = path.join(dataDir, 'mcp_creds_key');
    const { MCP_CREDS_KEY: _unused, ...env } = process.env;
    const script = `const c = require(${JSON.stringify(CRYPTO_MODULE)}); c.getCredsKey(); c.getCredsKey();`;
    const warningsFor = (mode) => {
      fs.writeFileSync(key, crypto.randomBytes(32));
      fs.chmodSync(key, mode);
      const run = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      return run.stderr.split('\n').filter((line) => line.includes('mcp_creds_key'));
    };
    assert.equal(warningsFor(0o644).length, 1, 'expected exactly one warning');
    assert.equal(warningsFor(0o600).length, 0, 'a private key file needs no warning');
  });
}

async function main() {
  try {
    tools = await captureTypedPlugin('credentials');
    process.env.MCP_CREDS_ALLOW_REVEAL = 'true';
    revealTools = await captureTypedPlugin('credentials');
    delete process.env.MCP_CREDS_ALLOW_REVEAL;

    await testIds();
    await testThroughTheSdk();
    await testDestination();
    await testNotes();
    await testReveal();
    await testBounds();
    await testAuditAndFiles();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_credentials_hardening (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_credentials_hardening');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
