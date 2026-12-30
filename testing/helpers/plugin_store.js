'use strict';

// A plugin manager on a store of its own, and signed plugins to install into it. Require this before
// anything from dist-ts: the manager reads PLUGINS_ROOT when it is loaded.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const REPO = path.resolve(__dirname, '..', '..');
const KEY_ID = 'fixture-key';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-store-'));
process.on('exit', () => fs.rmSync(workspace, { recursive: true, force: true }));

for (const name of [
  'REQUIRE_SIGNATURES',
  'PLUGIN_REQUIRE_SIGNED',
  'PLUGIN_ALLOW_UNSIGNED_NETWORK',
  'PLUGIN_ALLOW_NETWORK_AUTOACTIVATE',
  'PLUGIN_REVERIFY_AT_ACTIVATION',
  'PLUGIN_AUDIT_MAX_ROWS',
  'PLUGIN_ALLOW_INSECURE_DOWNLOAD',
  'PLUGIN_DOWNLOAD_PRIVATE_HOSTS',
  'PLUGIN_DOWNLOAD_USE_PROXY',
  'PLUGIN_INSTALL_SOURCE_ROOTS',
  'STRICT_CAPABILITIES',
  'PLUGIN_STRICT_CAPABILITIES',
]) {
  delete process.env[name];
}
process.env.DATA_DIR = path.join(workspace, 'data');
process.env.PLUGIN_DB_PATH = path.join(workspace, 'data', 'plugin_store.db');
process.env.PLUGINS_ROOT = path.join(workspace, 'plugins');
process.env.PLUGIN_STAGING_DIR = path.join(workspace, 'staging');
for (const name of ['data', 'plugins', 'staging']) fs.mkdirSync(path.join(workspace, name));

const { distHashOfFiles } = require('./dist_hash_v2.js');
const manager = require(path.join(REPO, 'dist-ts/src/plugins/plugin-manager.js'));
const db = require(path.join(REPO, 'dist-ts/src/plugins/db/plugin-db.js'));

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
db.insertTrustedKey({
  id: KEY_ID,
  key_type: 'enterprise',
  algorithm: 'Ed25519',
  public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }),
  owner: 'test fixtures',
  enterprise_id: null,
  added_at: new Date().toISOString(),
  added_by: 'test',
});

/** The files of a signed plugin. `manifest` overrides any field, after signing. `extra` adds files to dist/. */
function pluginFiles({ name = 'probe', version = '1.0.0', code, manifest = {}, extra = {} } = {}) {
  const content = Buffer.from(code ?? 'exports.createPlugin = async () => {};\n');
  const more = Object.entries(extra);
  const hash = distHashOfFiles([
    { rel: 'index.js', content },
    ...more.map(([rel, bytes]) => ({ rel, content: bytes })),
  ]);
  return {
    'dist/index.js': content,
    ...Object.fromEntries(more.map(([rel, bytes]) => [`dist/${rel}`, bytes])),
    'mcp-plugin.json': Buffer.from(
      JSON.stringify({
        manifestVersion: '2',
        name,
        version,
        entry: 'dist/index.js',
        dist: { hash },
        signatures: [
          {
            alg: 'Ed25519',
            keyId: KEY_ID,
            signature: crypto.sign(null, Buffer.from(hash), privateKey).toString('base64'),
          },
        ],
        ...manifest,
      }),
    ),
  };
}

function pluginZip(options) {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(pluginFiles(options))) zip.addFile(name, content);
  return zip.toBuffer();
}

let sources = 0;
/** A path for a source file or directory, outside the store. */
function sourcePath(name) {
  sources += 1;
  const dir = path.join(workspace, 'sources', String(sources));
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, name);
}

function writeZip(options) {
  const file = sourcePath('plugin.zip');
  fs.writeFileSync(file, pluginZip(options));
  return file;
}

function writeDirectory(options) {
  const dir = sourcePath('plugin');
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  for (const [name, content] of Object.entries(pluginFiles(options))) fs.writeFileSync(path.join(dir, name), content);
  return dir;
}

/** What a call threw, or a failure when it did not. */
async function refusal(run) {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal, and the call succeeded');
}

/** Set environment variables for one call. Undefined unsets. */
async function withEnv(values, run) {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  const apply = (from) => {
    for (const [name, value] of Object.entries(from)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(values);
  try {
    return await run();
  } finally {
    apply(saved);
  }
}

/** Runs checks one after another and exits non-zero when any failed. */
function suite(title) {
  let failures = 0;
  return {
    async check(label, run) {
      try {
        await run();
        console.log(`  ok ${label}`);
      } catch (error) {
        failures += 1;
        console.error(`  FAIL ${label}: ${error.stack ?? error}`);
      }
    },
    finish() {
      console.log(failures === 0 ? `PASS ${title}` : `FAIL ${title} (${failures} check(s) failed)`);
      process.exit(failures === 0 ? 0 : 1);
    },
  };
}

module.exports = {
  REPO,
  KEY_ID,
  manager,
  db,
  installRoot: path.join(workspace, 'plugins', '.installed'),
  /** Staging directories that exist now. */
  staged: () => fs.readdirSync(path.join(workspace, 'staging')).filter((name) => name.startsWith('mcpod-')),
  pluginFiles,
  pluginZip,
  writeZip,
  writeDirectory,
  sourcePath,
  refusal,
  withEnv,
  suite,
};
