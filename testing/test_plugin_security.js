'use strict';

// Regression tests for the plugin/tool-surface security hardening (launch-readiness audit):
// zip-slip extraction guard, memory-cmdb regex-injection/ReDoS safety + confined migrate path,
// and credentials AES-256-GCM (auth tag, tamper detection, legacy-CBC back-compat).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const AdmZip = require('adm-zip');

const { assertSafeZipEntry } = require('../dist-ts/src/plugins/marketplace/local-import.js');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function testZipSlipRejected() {
  // The extraction guard must reject traversal / absolute / drive-letter entry names. (adm-zip's
  // addFile normalizes traversal out on write, so a genuine zip-slip archive comes from an
  // external crafting tool; the guard is what protects extractAllTo, tested directly here.)
  const malicious = [
    '../../evil.js',
    '..\\..\\evil.js',
    '/etc/passwd',
    'C:/Windows/win.ini',
    'dist/../../escape.js',
  ];
  for (const name of malicious) {
    assert.throws(() => assertSafeZipEntry(name), /unsafe zip entry|path traversal/i,
      `must reject unsafe entry: ${name}`);
  }

  // Legitimate relative entries must pass.
  for (const name of ['dist/index.js', 'dist/sub/util.js', 'mcp-plugin.json', 'plugin@1.0.0/dist/index.js']) {
    assert.doesNotThrow(() => assertSafeZipEntry(name), `must allow safe entry: ${name}`);
  }

  console.log('  ok zip-slip guard rejects traversal/absolute/drive entries, allows safe ones');
}

async function testMemoryCmdbRegexSafety() {
  // Isolate the memory store to a temp data dir.
  const dir = tmpDir('mcpod-mem-');
  process.env.DATA_DIR = dir;
  process.env.MEMORY_DB_PATH = path.join(dir, 'mem.db');
  process.env.MEMORY_AUTO_SAVE = 'false';
  const store = require('../dist-ts/plugins/src/memory-cmdb/src/store.js');

  store.setMemoryValue('ci:host:1', { name: 'h1' });
  store.setMemoryValue('ci:host:2', { name: 'h2' });
  store.setMemoryValue('ci:switch:1', { name: 's1' });

  // Wildcard semantics preserved.
  assert.equal(store.queryMemory('ci:host:*').count, 2, 'ci:host:* matches both hosts');
  // Unanchored partial match preserved.
  assert.equal(store.queryMemory('host').count, 2, 'partial match preserved');

  // ReDoS / injection payload is treated as literal (parens/plus escaped) → no hang, no match.
  const start = Date.now();
  const res = store.queryMemory('(a+)+$');
  assert.ok(Date.now() - start < 500, 'ReDoS payload must not hang');
  assert.equal(res.count, 0, 'regex metacharacters treated as literals → no match');

  // Over-length pattern rejected.
  assert.throws(() => store.queryMemory('x'.repeat(600)), /too long/i, 'over-length pattern rejected');

  // Arbitrary-file-read confinement: an escaping migrate path is rejected.
  assert.throws(
    () => store.migrateMemoryFromFilesystem('../../package.json'),
    /within the data directory/i,
    'migrate path escaping the data dir must be rejected',
  );

  console.log('  ok memory-cmdb regex safety + confined migrate path');
}

function testCredentialsCrypto() {
  const dir = tmpDir('mcpod-creds-');
  const key = crypto.randomBytes(32).toString('base64');
  process.env.MCP_CREDS_KEY = key;
  const prevCwd = process.cwd();
  const prevDataDir = process.env.DATA_DIR;
  process.chdir(dir);
  // The store resolves DATA_DIR first and only falls back to cwd/data, so set it
  // explicitly. Relying on cwd alone silently picked up the value an earlier
  // test in this process left behind, and wrote the store somewhere else.
  process.env.DATA_DIR = path.join(dir, 'data');
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });

  try {
    const store = require('../dist-ts/plugins/src/credentials/src/store.js');
    const storePath = path.join(dir, 'data', 'mcp_creds_store.json');

    store.addCredential({ id: 'c1', type: 'password', password: 's3cret' });
    assert.equal(store.getCredential('c1').password, 's3cret', 'roundtrip decrypt works');

    const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    assert.ok(raw.c1.password.startsWith('gcm:'), 'stored value uses authenticated gcm: format');

    // Tamper the ciphertext → auth tag must reject.
    const parts = raw.c1.password.split(':');
    const ct = Buffer.from(parts[3], 'base64');
    ct[0] ^= 0xff;
    parts[3] = ct.toString('base64');
    raw.c1.password = parts.join(':');
    fs.writeFileSync(storePath, JSON.stringify(raw));
    assert.throws(() => store.getCredential('c1'), 'tampered ciphertext must fail auth');

    // Legacy CBC back-compat: hand-write a CBC value with the same key and assert it still reads.
    const rawKey = Buffer.from(key, 'base64');
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', rawKey, iv);
    let enc = cipher.update('legacy-secret', 'utf8', 'base64');
    enc += cipher.final('base64');
    const legacy = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    legacy.c2 = { id: 'c2', type: 'password', password: `${iv.toString('base64')}:${enc}`, createdAt: new Date().toISOString() };
    fs.writeFileSync(storePath, JSON.stringify(legacy));
    // Fresh require to reload the store from disk on next call is not needed; getCredential reads file.
    assert.equal(store.getCredential('c2').password, 'legacy-secret', 'legacy CBC value still decrypts');

    console.log('  ok credentials GCM + tamper-detection + legacy-CBC back-compat');
  } finally {
    process.chdir(prevCwd);
    if (prevDataDir === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = prevDataDir;
    }
    delete process.env.MCP_CREDS_KEY;
  }
}

async function main() {
  testZipSlipRejected();
  await testMemoryCmdbRegexSafety();
  testCredentialsCrypto();
  console.log('PASS test_plugin_security');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
