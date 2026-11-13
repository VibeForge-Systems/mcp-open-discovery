'use strict';

// THE MODES AN INSTALL WRITES, under one rule for files and directories alike.
//
// copyDirectory (src/plugins/plugin-manager.ts) copies a staged bundle into the install root. It
// requests 0644 for every file and 0755 for every directory when it creates them, so the process
// umask narrows both, exactly as staging extraction does (archive-limits.ts writeExtractedEntry),
// and it never chmods anything wider. An entry that already exists at the destination is narrowed
// to the same ceiling and never widened, and a destination directory that is a symlink is refused.
//
// The copy used to chmod every file to exactly 0644 while its directories followed the umask, so
// under umask 077 an installed tree held 0644 files inside 0700 directories. Before that it kept
// the extractor's 0666, so installed plugin code was world-writable.
//
// What is asserted, through the real install() of a signed archive:
//   1. umask 022: files 0644, directories 0755;
//   2. umask 077: files 0600, directories 0700 (the umask narrows files too);
//   3. umask 000: files 0644, directories 0755 (the ceiling holds with no umask at all);
//   4. under a set-group-ID install root, directories keep set-group-ID (group inheritance, not
//      access) and every other bit follows rule 1;
//   5. a destination that already holds a 0666 file and 0777 directories is narrowed to the ceiling;
//   6. an existing destination file is narrowed before the new content is written into it;
//   7. a destination directory that is a symlink is refused, and nothing lands where it points.
//
// Every key, name and file here is synthetic and generated per run. Binds nothing.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The plugin database and the install roots read their paths at require() time, so the whole suite
// runs against throwaway roots set before anything below is loaded.
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-install-modes-'));
process.env.DATA_DIR = path.join(WORK, 'data');
process.env.PLUGIN_DB_PATH = path.join(WORK, 'data', 'plugin_store.db');
process.env.PLUGINS_ROOT = path.join(WORK, 'plugins');
process.env.PLUGIN_STAGING_DIR = path.join(WORK, 'staging');
for (const dir of [process.env.DATA_DIR, process.env.PLUGINS_ROOT, process.env.PLUGIN_STAGING_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}
for (const name of ['REQUIRE_SIGNATURES', 'PLUGIN_REQUIRE_SIGNED', 'PLUGIN_ALLOW_UNSIGNED_NETWORK']) {
  delete process.env[name];
}

const REPO = path.join(__dirname, '..');
const { distHashOfFiles } = require('./helpers/dist_hash_v2.js');
const { buildRawZip } = require('./helpers/raw-zip.js');
const pluginDb = require(path.join(REPO, 'dist-ts/src/plugins/db/plugin-db.js'));
const pluginManager = require(path.join(REPO, 'dist-ts/src/plugins/plugin-manager.js'));

const INSTALL_ROOT = path.join(process.env.PLUGINS_ROOT, '.installed');
const DIST_FILES = [
  { rel: 'index.js', content: 'module.exports = { tools: [] };\n' },
  { rel: 'sub/util.js', content: 'module.exports = 1;\n' },
];

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error && error.stack ? error.stack : error}`);
  }
}

const keys = crypto.generateKeyPairSync('ed25519');
const KEY_ID = 'install-modes-throwaway-key';
pluginDb.insertTrustedKey({
  id: KEY_ID,
  key_type: 'enterprise',
  algorithm: 'Ed25519',
  public_key_pem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  owner: 'install modes suite',
  enterprise_id: null,
  added_at: new Date().toISOString(),
  added_by: 'suite',
});

/** A signed archive of DIST_FILES. An archive, so install() copies it into the install root. */
function signedBundle(name) {
  const hash = distHashOfFiles(DIST_FILES);
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    description: 'install modes fixture',
    entry: 'dist/index.js',
    dist: { hash },
    signatures: [
      {
        alg: 'Ed25519',
        keyId: KEY_ID,
        signature: crypto.sign(null, Buffer.from(hash, 'utf8'), keys.privateKey).toString('base64'),
      },
    ],
    capabilities: { tools: [], resources: [], prompts: [] },
  };
  const file = path.join(fs.mkdtempSync(path.join(WORK, 'bundle-')), `${name}.zip`);
  fs.writeFileSync(
    file,
    buildRawZip([
      { name: 'mcp-plugin.json', content: JSON.stringify(manifest) },
      ...DIST_FILES.map((entry) => ({ name: `dist/${entry.rel}`, content: entry.content })),
    ]),
  );
  return file;
}

/** Install `name` with the process umask set to `mask` for the duration of the install. */
async function installUnder(mask, name) {
  const previous = process.umask(mask);
  try {
    return await pluginManager.install(signedBundle(name), { actor: 'install-modes' });
  } finally {
    process.umask(previous);
  }
}

/** `{ rel: mode }` for every entry under `root`, `root` itself as '.'. Links are not followed. */
function modesUnder(root) {
  const modes = { '.': fs.lstatSync(root).mode & 0o7777 };
  const walk = (dir, prefix) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stats = fs.lstatSync(full);
      modes[rel] = stats.mode & 0o7777;
      if (stats.isDirectory()) walk(full, rel);
    }
  };
  walk(root, '');
  return modes;
}

const octal = (modes) => Object.fromEntries(Object.entries(modes).map(([rel, mode]) => [rel, mode.toString(8)]));

function expectedModes(fileMode, directoryMode) {
  return octal({
    '.': directoryMode,
    dist: directoryMode,
    'dist/index.js': fileMode,
    'dist/sub': directoryMode,
    'dist/sub/util.js': fileMode,
    'mcp-plugin.json': fileMode,
  });
}

async function main() {
  try {
    for (const [mask, fileMode, directoryMode] of [
      [0o022, 0o644, 0o755],
      [0o077, 0o600, 0o700],
      [0o000, 0o644, 0o755],
    ]) {
      const label = mask.toString(8).padStart(3, '0');
      await check(
        `umask ${label}: installed files are ${fileMode.toString(8)} and directories ${directoryMode.toString(8)}`,
        async () => {
          const result = await installUnder(mask, `modes-umask-${label}`);
          assert.equal(result.signatureVerified, true, 'the fixture must install as a signed plugin');
          assert.deepEqual(
            octal(modesUnder(path.join(INSTALL_ROOT, result.pluginId))),
            expectedModes(fileMode, directoryMode),
          );
        },
      );
    }

    await check(
      'under a set-group-ID install root, directories keep set-group-ID and nothing else widens',
      async () => {
        // The flag is group inheritance, not access, so narrowing keeps it. It is set on a scratch
        // install root, never on anything outside this run's temp directory.
        const previous = fs.statSync(INSTALL_ROOT).mode & 0o7777;
        fs.chmodSync(INSTALL_ROOT, 0o2755);
        try {
          if ((fs.statSync(INSTALL_ROOT).mode & 0o2000) === 0) {
            console.log('  note: this filesystem does not keep set-group-ID on directories; the case did not run');
            return;
          }
          const result = await installUnder(0o022, 'modes-setgid');
          assert.deepEqual(octal(modesUnder(path.join(INSTALL_ROOT, result.pluginId))), expectedModes(0o644, 0o2755));
        } finally {
          fs.chmodSync(INSTALL_ROOT, previous);
        }
      },
    );

    await check('a destination left with a 0666 file and 0777 directories is narrowed, never widened', async () => {
      const id = 'modes-preexisting@1.0.0';
      const target = path.join(INSTALL_ROOT, id);
      fs.mkdirSync(path.join(target, 'dist', 'sub'), { recursive: true });
      fs.writeFileSync(path.join(target, 'dist', 'index.js'), 'stale\n');
      fs.chmodSync(path.join(target, 'dist', 'index.js'), 0o666);
      for (const dir of [target, path.join(target, 'dist'), path.join(target, 'dist', 'sub')]) {
        fs.chmodSync(dir, 0o777);
      }
      // A 0600 file stays 0600: narrowing clears bits, it never adds the ones the ceiling allows.
      fs.writeFileSync(path.join(target, 'mcp-plugin.json'), '{}');
      fs.chmodSync(path.join(target, 'mcp-plugin.json'), 0o600);
      const result = await installUnder(0o022, 'modes-preexisting');
      assert.equal(result.pluginId, id);
      assert.deepEqual(octal(modesUnder(target)), { ...expectedModes(0o644, 0o755), 'mcp-plugin.json': '600' });
      assert.equal(fs.readFileSync(path.join(target, 'dist', 'index.js'), 'utf8'), DIST_FILES[0].content);
    });

    await check('an existing destination file is narrowed before the new content is written into it', async () => {
      const id = 'modes-narrow-first@1.0.0';
      const stale = path.join(INSTALL_ROOT, id, 'dist', 'index.js');
      fs.mkdirSync(path.dirname(stale), { recursive: true });
      fs.writeFileSync(stale, 'stale\n');
      fs.chmodSync(stale, 0o666);
      const staleInode = fs.statSync(stale).ino;
      // The mode each FileHandle write lands under, read from the descriptor being written and keyed
      // by inode, so only the copy into the stale file is judged.
      const probe = await fs.promises.open(stale, 'r');
      const fileHandle = Object.getPrototypeOf(probe);
      await probe.close();
      const realWriteFile = fileHandle.writeFile;
      const modeAtWrite = new Map();
      fileHandle.writeFile = function recordModeThenWrite(...args) {
        const stats = fs.fstatSync(this.fd);
        modeAtWrite.set(stats.ino, stats.mode & 0o7777);
        return realWriteFile.apply(this, args);
      };
      try {
        await installUnder(0o022, 'modes-narrow-first');
      } finally {
        fileHandle.writeFile = realWriteFile;
      }
      assert.ok(modeAtWrite.has(staleInode), 'the copy must have written into the existing file');
      assert.equal(modeAtWrite.get(staleInode).toString(8), '644', 'the new content was written under the old mode');
      assert.equal(fs.readFileSync(stale, 'utf8'), DIST_FILES[0].content);
    });

    await check('a destination directory that is a symlink is refused, and nothing lands where it points', async () => {
      const id = 'modes-symlinked@1.0.0';
      const target = path.join(INSTALL_ROOT, id);
      const elsewhere = fs.mkdtempSync(path.join(WORK, 'elsewhere-'));
      fs.mkdirSync(target, { recursive: true });
      fs.symlinkSync(elsewhere, path.join(target, 'dist'));
      await assert.rejects(installUnder(0o022, 'modes-symlinked'), /is not a directory \(a symlinked directory/);
      assert.deepEqual(fs.readdirSync(elsewhere), [], 'the copy followed the symlinked directory');
    });
  } finally {
    fs.rmSync(WORK, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.error(`FAIL test_install_modes (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_install_modes');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
