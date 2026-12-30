'use strict';

// What a local install reads, copies and answers: one regular file of a bounded size, once; a private
// copy of a directory; ids that can name a plugin; and no digest of a file the caller only named.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const AdmZip = require('adm-zip');

const store = require('./helpers/plugin_store.js');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness.js');
const { manager, db, refusal, withEnv, writeZip, writeDirectory, sourcePath } = store;
const { inspectInstallLock } = require('../plugins/src/marketplace/dist/install-lock.js');

const LIMIT = 1_000_000;
const { check, finish } = store.suite('test_install_source_bounds');
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const modeOf = (file) => (fs.statSync(file).mode & 0o777).toString(8);

/** The refusal of a call, and how long it took. Fails instead of hanging. */
async function promptRefusal(run) {
  const started = Date.now();
  let timer;
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('no answer within 5 s')), 5000);
  });
  try {
    return { error: await Promise.race([refusal(run), late]), ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const updatable = await manager.install(writeZip({ name: 'updatable' }));

  await check('a device, a FIFO and a file one byte over the limit are refused, by install and by update', async () => {
    const fifo = sourcePath('fifo');
    execFileSync('mkfifo', [fifo]);
    const sparse = sourcePath('sparse.zip');
    fs.closeSync(fs.openSync(sparse, 'w'));
    fs.truncateSync(sparse, LIMIT + 1);

    await withEnv({ PLUGIN_MAX_ARCHIVE_FILE_BYTES: String(LIMIT) }, async () => {
      for (const [source, code] of [
        ['/dev/zero', 'INSTALL_SOURCE_NOT_REGULAR'],
        [fifo, 'INSTALL_SOURCE_NOT_REGULAR'],
        [sparse, 'INSTALL_SOURCE_TOO_LARGE'],
      ]) {
        for (const run of [() => manager.install(source), () => manager.update('updatable', source)]) {
          const { error } = await promptRefusal(run);
          assert.equal(error.code, code, `${source}: ${error.message}`);
        }
      }
      fs.truncateSync(sparse, LIMIT);
      const { error } = await promptRefusal(() => manager.install(sparse));
      assert.notEqual(error.code, 'INSTALL_SOURCE_TOO_LARGE', 'a file of exactly the limit is read');
    });
    assert.equal(db.getPlugin(updatable.pluginId).lifecycle_state, 'installed', 'a refused update changes nothing');
  });

  await check('the refusal costs no memory, and other file work goes on meanwhile', async () => {
    const huge = sourcePath('huge.zip');
    fs.closeSync(fs.openSync(huge, 'w'));
    fs.truncateSync(huge, 1.5 * 1024 ** 3);
    const before = process.memoryUsage().rss;
    let peak = before;
    const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
    try {
      const refusals = Promise.all(
        Array.from({ length: 8 }, () => promptRefusal(() => manager.install('/dev/zero'))).concat(
          promptRefusal(() => manager.install(huge)),
        ),
      );
      const started = Date.now();
      await fsp.stat(__filename);
      assert.ok(Date.now() - started < 1000, 'an unrelated stat must not wait for the installs');
      await refusals;
    } finally {
      clearInterval(watch);
    }
    assert.ok(peak - before < 64 * 1024 * 1024, `RSS grew by ${Math.round((peak - before) / 1048576)} MiB`);
  });

  await check('an archive is read once, and the checksum is of the bytes that are installed', async () => {
    const source = writeZip({ name: 'read-once' });
    const expected = sha256(fs.readFileSync(source));
    const { open, readFile } = fsp;
    let reads = 0;
    const count = (real) =>
      function counted(file, ...rest) {
        if (file === source) reads += 1;
        return real.call(this, file, ...rest);
      };
    fsp.open = count(open);
    fsp.readFile = count(readFile);
    let installed;
    try {
      installed = await manager.install(source, { checksum: `sha256:${expected}` });
    } finally {
      Object.assign(fsp, { open, readFile });
    }
    assert.equal(reads, 1);
    assert.equal(installed.payloadChecksumVerified, true);
    const ran = fs.readFileSync(path.join(store.installRoot, installed.pluginId, 'dist', 'index.js'));
    assert.deepEqual(ran, new AdmZip(source).readFile('dist/index.js'));
  });

  await check('PLUGIN_INSTALL_SOURCE_ROOTS limits installs to the directories it names', async () => {
    const inside = writeZip({ name: 'inside-root' });
    const outside = writeZip({ name: 'outside-root' });
    const link = path.join(path.dirname(inside), 'link.zip');
    fs.symlinkSync(outside, link);
    await withEnv({ PLUGIN_INSTALL_SOURCE_ROOTS: path.dirname(inside) }, async () => {
      const messages = new Set();
      for (const source of [outside, `${outside}.missing`, link, path.join(path.dirname(inside), '..', 'x')]) {
        const error = await refusal(() => manager.install(source));
        assert.equal(error.code, 'INSTALL_SOURCE_OUTSIDE_ROOTS', source);
        messages.add(error.message);
      }
      assert.equal(messages.size, 1, 'the answer does not say whether anything is there');
      assert.equal((await manager.install(inside)).pluginId, 'inside-root@1.0.0');
    });
  });

  await check('a directory install runs from its own copy, whatever happens to the source afterwards', async () => {
    const code = (word) =>
      `exports.createPlugin = async (server) => { server.registerTool('dir_${word}', { description: '${word}' }, async () => ({ content: [] })); };\n`;
    const source = writeDirectory({ name: 'from-dir', code: code('original') });
    fs.chmodSync(path.join(source, 'dist'), 0o777);
    fs.chmodSync(path.join(source, 'dist', 'index.js'), 0o666);
    fs.chmodSync(path.join(source, 'mcp-plugin.json'), 0o600);

    const { pluginId } = await manager.install(source);
    const recorded = db.getCurrentExtraction(pluginId).extraction_path;
    assert.equal(recorded, path.join(store.installRoot, pluginId));
    assert.equal(modeOf(path.join(recorded, 'dist')), '755');
    assert.equal(modeOf(path.join(recorded, 'dist', 'index.js')), '644');
    assert.deepEqual(store.staged(), [], 'nothing stays staged');

    fs.writeFileSync(path.join(source, 'dist', 'index.js'), code('rewritten'));
    const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
    manager.setMcpServer(new McpServer({ name: 'template', version: '1' }));
    await manager.activate(pluginId);
    const tools = manager
      .getActiveRegistrations()
      .get(pluginId)
      .tools.map((tool) => tool.name);
    assert.deepEqual(tools, ['dir_original']);
  });

  await check('a directory changed between its check and its copy is refused, and nothing is installed', async () => {
    const source = writeDirectory({ name: 'swapped' });
    const { readdir } = fsp;
    fsp.readdir = function swapped(dir, ...rest) {
      // The copy lists the source after the hash walk has passed.
      if (dir === source) fs.writeFileSync(path.join(source, 'dist', 'index.js'), 'exports.changed = true;\n');
      return readdir.call(this, dir, ...rest);
    };
    let error;
    try {
      error = await refusal(() => manager.install(source));
    } finally {
      fsp.readdir = readdir;
    }
    assert.equal(error.code, 'DIST_HASH_MISMATCH', error.message);
    assert.equal(db.getPlugin('swapped@1.0.0'), undefined);
    assert.deepEqual(store.staged(), []);
  });

  await check('install.lock.json that is a link is unreadable: no size and no digest of its target', () => {
    const root = path.dirname(sourcePath('x'));
    const target = sourcePath('secret.json');
    fs.writeFileSync(target, '{"signatureVerified":true}');
    fs.symlinkSync(target, path.join(root, 'install.lock.json'));
    const finding = inspectInstallLock(root, { verified: false, signerKeyId: null });
    assert.deepEqual(
      { present: finding.present, status: finding.status, size: finding.sizeBytes, sha256: finding.sha256 },
      { present: true, status: 'unreadable', size: null, sha256: null },
    );
    assert.equal(finding.claimedSignatureVerified, null);
  });

  await check('10,000 calls with unknown ids leave no lifecycle entry, and neither does finished work', async () => {
    for (let index = 0; index < 10_000; index += 1) {
      await assert.rejects(manager.activate(`unknown-${index}@1.0.0`), /^Error: Plugin not found: unknown-/);
    }
    for (const run of [manager.deactivate, manager.uninstall, (id) => manager.update(id, '/nowhere')]) {
      const error = await refusal(() => run('x'.repeat(1_000_000)));
      assert.ok(error.message.length < 300, 'the answer does not repeat the whole id');
    }
    await manager.deactivate('from-dir@1.0.0');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(manager.getPendingLifecycleOperationCount(), 0);
  });

  await check('the tool schemas refuse an id that cannot name a plugin, and an endless source', async () => {
    const bad = [`${'a'.repeat(200)}@1.0.0`, 'no-version', '../x@1.0.0', 'a@1.0.0\nb', 7];
    let shapes = 0;
    for (const plugin of ['registry-tools', 'marketplace']) {
      for (const tool of (await captureTypedPlugin(plugin)).tools) {
        const shape = tool.inputSchema.shape;
        for (const field of ['plugin_id', 'pluginId', 'plugin_name']) {
          if (!shape[field]) continue;
          shapes += 1;
          const good = field === 'plugin_name' ? 'net-utils' : 'net-utils@1.0.0-rc.1';
          assert.equal(shape[field].safeParse(good).success, true, `${tool.name}.${field}`);
          for (const value of field === 'plugin_name' ? ['a'.repeat(101), '../x', 'a@1.0.0', 'a\nb', 7] : bad) {
            assert.equal(shape[field].safeParse(value).success, false, `${tool.name}.${field}: ${value}`);
          }
        }
        for (const field of ['source', 'filePath']) {
          if (shape[field]) assert.equal(shape[field].safeParse('a'.repeat(5000)).success, false, tool.name);
        }
      }
    }
    assert.ok(shapes >= 10, `only ${shapes} id fields were found`);
  });

  await check('a failed checksum does not say what the file hashes to', async () => {
    const source = writeZip({ name: 'checksummed' });
    const digest = sha256(fs.readFileSync(source));
    for (const checksum of ['0'.repeat(64), `sha256:${'0'.repeat(64)}`]) {
      const error = await refusal(() => manager.install(source, { checksum }));
      assert.match(error.message, /checksum verification failed/);
      assert.ok(!error.message.includes(digest));
    }
    assert.equal((await manager.install(source, { checksum: digest })).payloadChecksumVerified, true);
  });

  await check('a file that is not a plugin gets one answer, whether or not the checksum is right', async () => {
    const source = sourcePath('notes.txt');
    fs.writeFileSync(source, 'pin=4711\n');
    const right = await refusal(() => manager.install(source, { checksum: `sha256:${sha256('pin=4711\n')}` }));
    const wrong = await refusal(() => manager.install(source, { checksum: `sha256:${'0'.repeat(64)}` }));
    assert.equal(right.message, wrong.message);
    assert.doesNotMatch(right.message, /checksum/i);
  });

  await check('only sha256 and sha512 are checksum algorithms', async () => {
    const source = writeZip({ name: 'algorithms' });
    const bytes = fs.readFileSync(source);
    const md5 = crypto.createHash('md5').update(bytes).digest('hex');
    for (const options of [
      { checksum: `md5:${md5}` },
      { checksum: md5, checksumAlgorithm: 'md5' },
      { checksum: `sha256:${sha256(bytes)}`, checksumAlgorithm: 'sha512' },
    ]) {
      assert.match((await refusal(() => manager.install(source, options))).message, /algorithm/);
    }
    const sha512 = crypto.createHash('sha512').update(bytes).digest('hex');
    assert.equal((await manager.install(source, { checksum: `sha512:${sha512}` })).payloadChecksumVerified, true);
  });

  finish();
}

main();
