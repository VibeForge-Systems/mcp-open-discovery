'use strict';

// Guards the invariant that killed the entire proxmox tool family: MORE THAN ONE PLUGIN READS
// THE CREDENTIAL STORE, AND THEY MUST AGREE ON THE WIRE FORMAT.
//
// The credentials plugin and the proxmox plugin each carried a private copy of the store crypto.
// When the store moved from AES-256-CBC to authenticated AES-256-GCM, only the credentials copy
// followed. The proxmox copy kept splitting every value on the colon and reading segment 0 as a
// CBC IV, so for a gcm:<iv>:<tag>:<ciphertext> value it base64-decoded the literal text gcm into
// two bytes and handed that to createDecipheriv. Node answered ERR_CRYPTO_INVALID_IV — surfacing
// as Invalid initialization vector — and EVERY proxmox tool failed for EVERY credential, while
// the credentials plugin read the same records perfectly.
//
// Byte-identical sync (test_shared_ts_sync.js) proves the SOURCE matches. It cannot prove the
// SHIPPED BUNDLES interoperate: a stale dist, a plugin that stops importing the canonical module,
// or a private helper reintroduced alongside it would all pass a source-equality check. So this
// tests the built artefacts, and it tests them against each other rather than each alone.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const PLUGINS_SRC = path.join(REPO, 'plugins', 'src');

// Independent scan: deliberately not sync-shared.js's discovery, so this still covers the right
// plugins if that discovery regresses.
function pluginsVendoringCredsCrypto() {
  return fs
    .readdirSync(PLUGINS_SRC)
    .filter((name) => fs.existsSync(path.join(PLUGINS_SRC, name, 'src', 'creds-crypto.ts')))
    .sort();
}

function withEnv(dir, key, fn) {
  const saved = { DATA_DIR: process.env.DATA_DIR, MCP_CREDS_KEY: process.env.MCP_CREDS_KEY };
  process.env.DATA_DIR = dir;
  if (key === undefined) delete process.env.MCP_CREDS_KEY;
  else process.env.MCP_CREDS_KEY = key;
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// DATA_DIR is captured at module load inside the vendored creds-crypto.js, so evicting only the
// entry point would leave that module bound to a previous temp dir — and the e2e case would then
// pass for the wrong reason, with writer and reader agreeing on a directory neither test chose.
function freshRequire(modulePath) {
  const distDir = path.dirname(modulePath);
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(distDir + path.sep)) {
      delete require.cache[key];
    }
  }
  return require(modulePath);
}

async function main() {
  const plugins = pluginsVendoringCredsCrypto();
  assert.ok(
    plugins.length >= 2,
    `expected at least two plugins to vendor creds-crypto.ts (found ${plugins.join(', ') || 'none'}) — ` +
      'if only one remains, this cross-plugin contract no longer needs guarding, but check that a ' +
      'reader did not simply stop using the canonical module',
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-xplugin-'));
  const sharedKey = crypto.randomBytes(32).toString('base64');

  try {
    withEnv(dir, sharedKey, () => {
      const mods = plugins.map((name) => ({
        name,
        mod: freshRequire(path.join(PLUGINS_SRC, name, 'dist', 'creds-crypto.js')),
      }));

      // Every copy must PRODUCE the current authenticated format. A copy still emitting legacy
      // CBC would interoperate with the others by accident today and break on the next change.
      for (const { name, mod } of mods) {
        const value = mod.encryptWith('probe', mod.getCredsKey());
        assert.ok(
          value.startsWith('gcm:'),
          `${name} does not emit the authenticated gcm: format — it wrote: ${value.slice(0, 12)}`,
        );
      }

      // The real invariant: what ANY plugin writes, EVERY plugin must read. Ordered pairs, so a
      // one-way incompatibility cannot hide behind a symmetric-looking pass.
      const secret = 'cross-plugin-round-trip-value';
      for (const writer of mods) {
        const ciphertext = writer.mod.encryptWith(secret, writer.mod.getCredsKey());
        for (const reader of mods) {
          let plain;
          try {
            plain = reader.mod.decryptWith(ciphertext, reader.mod.getCredsKey());
          } catch (error) {
            assert.fail(
              `${reader.name} cannot decrypt what ${writer.name} wrote: ${error.message}. ` +
                'This is the exact failure that made every proxmox tool return ' +
                'Invalid initialization vector for every credential.',
            );
          }
          assert.equal(plain, secret, `${reader.name} decrypted ${writer.name}'s value incorrectly`);
        }
      }
      console.log(`  ok ${mods.length} plugins interoperate on the credential wire format (${plugins.join(', ')})`);
    });

    // End-to-end through the two REAL consumers, which is how the bug actually presented:
    // the credentials store writes a record, the proxmox client resolves and decrypts it.
    const e2eDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-xplugin-e2e-'));
    await withEnv(e2eDir, undefined, async () => {
      const store = freshRequire(path.join(PLUGINS_SRC, 'credentials', 'dist', 'store.js'));
      const client = freshRequire(path.join(PLUGINS_SRC, 'proxmox', 'dist', 'client.js'));

      await store.addCredential({
        id: 'xplugin-probe',
        type: 'password',
        username: 'probe',
        password: 'synthetic-value-not-a-secret',
        // 127.0.0.1 refuses fast; the assertion is about getting PAST decryption, not about
        // reaching a Proxmox host.
        url: 'https://127.0.0.1:8006',
      });

      return client
        .proxmoxApiRequest('nodes', 'xplugin-probe')
        .then(
          () => {
            console.log('  ok proxmox read a credentials-plugin record (reached the network)');
          },
          (error) => {
            assert.doesNotMatch(
              error.message,
              /initialization vector|Unrecognised credential format|bad decrypt|Invalid encrypted/i,
              'the proxmox client failed while DECRYPTING a record the credentials plugin wrote — ' +
                'the two plugins have diverged on the credential wire format again',
            );
            console.log(`  ok proxmox got past decryption (failed later, as expected: ${error.message})`);
          },
        )
        .finally(() => fs.rmSync(e2eDir, { recursive: true, force: true }))
        .then(() => {
          console.log(`PASS test_creds_crypto_cross_plugin (${plugins.length} plugins)`);
        });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
