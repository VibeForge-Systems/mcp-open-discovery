'use strict';

// What happens to a plugin after it is installed: which switches survive, what may run, what an update
// may replace, and what the audit log keeps.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');

const store = require('./helpers/plugin_store.js');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness.js');

const { manager, db, pluginZip, writeZip, writeDirectory, refusal, withEnv, suite } = store;
const { check, finish } = suite('test_plugin_lifecycle_policy');

const newServer = () =>
  new McpServer(
    { name: 'test', version: '0.0.0' },
    {
      capabilities: { tools: { listChanged: true }, resources: { listChanged: true }, prompts: { listChanged: true } },
    },
  );
const template = newServer();
manager.setMcpServer(template);
const enabledOn = (server, tool) => server._registeredTools[tool]?.enabled;

const events = (id, event) => db.getAuditLog(id, 1000).filter((entry) => entry.event === event);
const parsed = (entry) => JSON.parse(entry.detail);
const UNSIGNED = { signatures: [] };
const audited = () => db.getDb().prepare('SELECT COUNT(*) AS n FROM plugin_audit_log').get().n;

/**
 * The longest time the event loop served nobody while `run` ran. The timer is ticking before and after,
 * so a run that never yields counts in full.
 */
async function longestWait(run) {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  let last = performance.now();
  let longest = 0;
  const seen = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(seen, 5);
  await tick();
  seen();
  await run();
  await tick();
  seen();
  clearInterval(timer);
  return Math.round(longest);
}

/** Run `use(url)` against a loopback server that answers with `body`. */
async function served(body, use) {
  const web = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'application/zip' }).end(body));
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
  const host = `127.0.0.1:${web.address().port}`;
  try {
    return await withEnv({ PLUGIN_ALLOW_INSECURE_DOWNLOAD: 'true', PLUGIN_DOWNLOAD_PRIVATE_HOSTS: host }, () =>
      use(`http://${host}/probe.zip?token=secret-in-url`),
    );
  } finally {
    web.close();
  }
}

async function main() {
  await check('a tool that is switched off stays off when the plugin leaves it out for one start', async () => {
    const code = `exports.createPlugin = async (server) => {
  const tool = (name) => server.registerTool(name, { description: 'Probe.' }, async () => ({ content: [] }));
  tool('flaky_always');
  if (!globalThis.__flakyLeavesOut) { tool('flaky_risky'); tool('flaky_other'); }
};`;
    const { pluginId } = await manager.install(writeZip({ name: 'flaky', code }), { autoActivate: true });
    await manager.setCapabilityEnabled(pluginId, 'tool', 'flaky_risky', false);
    const restart = async (leaveOut) => {
      globalThis.__flakyLeavesOut = leaveOut;
      await manager.deactivate(pluginId);
      await manager.activate(pluginId);
    };
    const rows = () =>
      Object.fromEntries(db.getCapabilityStates([pluginId]).map((row) => [row.name, [row.enabled, row.active]]));

    await restart(true);
    assert.deepEqual(rows(), { flaky_always: [true, true], flaky_risky: [false, false] });
    assert.deepEqual(
      db.getActiveToolNames().filter((name) => name.startsWith('flaky')),
      ['flaky_always'],
    );

    await restart(false);
    assert.deepEqual(rows().flaky_risky, [false, true]);
    assert.equal(enabledOn(template, 'flaky_risky'), false);
    assert.equal(enabledOn(template, 'flaky_other'), true, 'control: the other tool that was away is on');
    const session = newServer();
    await manager.attachSessionServer(session);
    assert.equal(enabledOn(session, 'flaky_risky'), false);
    manager.detachSessionServer(session);

    // Removing the plugin removes its switches, and says which there were.
    await manager.uninstall(pluginId);
    assert.deepEqual(parsed(events(pluginId, 'uninstalled')[0]).switchedOff.tools, ['flaky_risky']);
  });

  await check('an update refuses the bundle of another plugin and withdraws nothing', async () => {
    const first = await manager.install(writeZip({ name: 'first' }), { autoActivate: true });
    const source = writeZip({ name: 'second' });
    const error = await refusal(() => manager.update('first', source, { actor: 'oauth:someone' }));
    assert.match(error.message, /"second", not "first"/);
    assert.equal(db.getPlugin(first.pluginId).lifecycle_state, 'active');
    assert.equal(db.getPlugin('second@1.0.0'), undefined);
    assert.equal(events(first.pluginId, 'deactivated').length, 0);
    const failed = events(first.pluginId, 'hot_swap_failed')[0];
    assert.equal(failed.actor, 'oauth:someone');
    assert.equal(parsed(failed).stage, 'install');
    assert.deepEqual(store.staged(), []);
    await manager.update('first', writeZip({ name: 'first', version: '1.1.0' }));
    assert.equal(db.getPlugin('first@1.1.0').lifecycle_state, 'active', 'control: its own release still goes in');
  });

  await check('an unsigned plugin runs only while unsigned plugins are allowed', async () => {
    const allow = { PLUGIN_ALLOW_UNSIGNED_NETWORK: 'true' };
    const id = 'unsigned@1.0.0';
    await withEnv(allow, () =>
      served(pluginZip({ name: 'unsigned', manifest: UNSIGNED }), (url) => manager.install(url)),
    );
    for (const env of [{}, { ...allow, REQUIRE_SIGNATURES: 'true' }, { ...allow, PLUGIN_REQUIRE_SIGNED: 'true' }]) {
      const error = await withEnv(env, () => refusal(() => manager.activate(id)));
      assert.equal(error.code, 'PLUGIN_UNSIGNED', JSON.stringify(env));
      assert.equal(db.getPlugin(id).lifecycle_state, 'installed');
    }
    await withEnv(allow, () => manager.activate(id));
    assert.equal(db.getPlugin(id).lifecycle_state, 'active');
  });

  await check('a revoked key stops what it signed only with PLUGIN_REVERIFY_AT_ACTIVATION', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    db.insertTrustedKey({
      id: 'short-lived',
      key_type: 'enterprise',
      algorithm: 'Ed25519',
      public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }),
      owner: 'test fixtures',
      enterprise_id: null,
      added_at: new Date().toISOString(),
      added_by: 'test',
    });
    // The hash of the default code, which is all this key signs.
    const { hash } = JSON.parse(store.pluginFiles({ name: 'signed-once' })['mcp-plugin.json']).dist;
    const signature = crypto.sign(null, Buffer.from(hash), privateKey).toString('base64');
    const signatures = [{ alg: 'Ed25519', keyId: 'short-lived', signature }];
    const { pluginId } = await manager.install(writeZip({ name: 'signed-once', manifest: { signatures } }));
    const reverify = { PLUGIN_REVERIFY_AT_ACTIVATION: 'true' };
    await withEnv(reverify, () => manager.activate(pluginId));
    await manager.deactivate(pluginId);

    db.revokeTrustedKey('short-lived', 'test');
    await manager.activate(pluginId);
    await manager.deactivate(pluginId);
    // Refused even where unsigned plugins are allowed: this key was taken back.
    const error = await withEnv({ ...reverify, PLUGIN_ALLOW_UNSIGNED_NETWORK: 'true' }, () =>
      refusal(() => manager.activate(pluginId)),
    );
    assert.equal(error.code, 'PLUGIN_SIGNATURE_WITHDRAWN');
    assert.match(error.message, /no active trusted key/);
  });

  await check('a refused install leaves one audit entry: who, where from and why', async () => {
    const refused = () => db.getAuditLog(null, 1000).filter((entry) => entry.event === 'install_refused');
    const actor = 'oauth:installer';
    const forged = [{ alg: 'Ed25519', keyId: store.KEY_ID, signature: Buffer.alloc(64, 1).toString('base64') }];
    const cases = [
      [writeZip({ name: 'refused-a', manifest: UNSIGNED }), 'refused-a@1.0.0', 'plugin.zip'],
      [
        writeZip({ name: 'refused-b', manifest: { dist: { hash: `mcpod-dist-v2:${'0'.repeat(64)}` } } }),
        '-',
        'plugin.zip',
      ],
      [writeZip({ name: 'refused-d', manifest: { signatures: forged } }), 'refused-d@1.0.0', 'plugin.zip'],
      ['/no/such/place/missing.zip', '-', 'missing.zip'],
    ];
    for (const [source, id, shown] of cases) {
      const before = refused().length;
      await refusal(() => manager.install(source, { actor }));
      const [entry] = refused();
      assert.equal(refused().length, before + 1, source);
      assert.equal(entry.actor, actor);
      assert.equal(entry.plugin_id, id);
      assert.equal(parsed(entry).source, shown);
      assert.match(parsed(entry).code, /^(INSTALL_REFUSED|DIST_HASH_MISMATCH|ENOENT)$/);
      assert.ok(parsed(entry).reason);
      assert.doesNotMatch(entry.detail, /\/no\/such|\/tmp\//);
    }
    await served(pluginZip({ name: 'refused-c', manifest: UNSIGNED }), async (url) => {
      await refusal(() => manager.install(url, { actor }));
      assert.equal(parsed(refused()[0]).source, new URL(url).origin, 'no path and no query');
    });

    // A plugin that installs and then does not start is not a refused install.
    const before = refused().length;
    const code = "exports.createPlugin = async () => { throw new Error('will not start'); };";
    await refusal(() => manager.install(writeZip({ name: 'no-start', code }), { actor, autoActivate: true }));
    assert.equal(refused().length, before);
    assert.equal(events('no-start@1.0.0', 'activation_failed').length, 1);
  });

  await check('whatever a caller sends, an audit entry and the answer stay short', async () => {
    const { pluginId } = await manager.install(writeZip({ name: 'brief' }), { autoActivate: true });
    const long = 'x'.repeat(1024 * 1024);
    for (const source of [`/${long}.zip`, `https://${long}/`, writeZip({ name: long })]) {
      const error = await refusal(() => manager.update('brief', source));
      assert.ok(error.message.length < 400, `an answer of ${error.message.length} characters`);
      const [entry] = events(pluginId, 'hot_swap_failed');
      assert.ok(Buffer.byteLength(entry.detail) <= 2048, `a detail of ${entry.detail.length}`);
      await refusal(() => manager.install(source));
      assert.ok(Buffer.byteLength(db.getAuditLog(null, 1)[0].detail) <= 2048);
    }
    db.auditLog('p@1.0.0', 'p', '1.0.0', 'installed', long, {
      ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`field${i}`, `${i} ${'é'.repeat(5000)}`])),
      last: 'kept',
    });
    const [entry] = db.getAuditLog('p@1.0.0', 1);
    assert.ok(Buffer.byteLength(entry.detail) <= 2048 && entry.actor.length < 400);
    assert.equal(parsed(entry).truncated, true);
    assert.equal(parsed(entry).last, 'kept');
  });

  await check('the audit tool pages through one plugin and through all of them, removed ones included', async () => {
    for (let i = 1; i <= 160; i += 1) {
      db.auditLog('gone@1.0.0', 'gone', '1.0.0', 'activated', 'system', { i });
    }
    const plugin = await captureTypedPlugin('registry-tools', { pluginManager: manager, pluginDb: db });
    const page = async (args) => {
      const answer = await plugin
        .findTool('mcp_od_registry_audit_log')
        .handler({ limit: 100, response_format: 'json', ...args });
      return answer.structuredContent ?? JSON.parse(answer.content[0].text);
    };
    const first = await page({ plugin_id: 'gone@1.0.0' });
    assert.equal(first.count, 100);
    const second = await page({ plugin_id: 'gone@1.0.0', before_id: first.next_before_id });
    assert.equal(second.count, 60);
    assert.equal(second.next_before_id, undefined);
    assert.equal(parsed(second.entries[49]).i, 11, 'entry 150, newest first');
    assert.equal(db.getPlugin('gone@1.0.0'), undefined);
    const all = await page({});
    assert.equal(all.entries[0].plugin_id, 'gone@1.0.0');
  });

  await check('the audit log keeps to its size and counts what it drops', async () => {
    const total = audited();
    await withEnv({ PLUGIN_AUDIT_MAX_ROWS: '100' }, async () => {
      for (let i = 0; i < 250; i += 1) {
        db.auditLog('busy@1.0.0', 'busy', '1.0.0', 'activated', 'system', { i });
        assert.ok(audited() <= 100, `${audited()} rows`);
      }
      const entries = db.getAuditLog(null, 1000);
      const summary = entries.at(-1);
      assert.equal(summary.event, 'log_summarised', 'the oldest entry is the summary');
      assert.equal(entries.filter((entry) => entry.event === 'log_summarised').length, 1);
      const { entries: dropped, from, to, events: kinds } = parsed(summary);
      assert.equal(dropped + entries.length - 1, total + 250, 'every entry is there or counted');
      assert.equal(
        Object.values(kinds).reduce((sum, n) => sum + n, 0),
        dropped,
      );
      assert.ok(from <= to);

      // Refused installs have a tenth of the log, and push nothing else out.
      const others = () => db.getAuditLog(null, 1000).filter((entry) => entry.event === 'activated').length;
      while (audited() > 90) db.auditLog('busy@1.0.0', 'busy', '1.0.0', 'activated');
      const before = others();
      for (let i = 0; i < 300; i += 1) await refusal(() => manager.install('/no/such/file.zip'));
      assert.equal(others(), before);
      const refused = db.getAuditLog(null, 1000).filter((entry) => entry.event === 'install_refused').length;
      assert.ok(refused > 0 && refused <= 10, `${refused} refused installs`);
    });
  });

  await check('a plugin row is read without its archive, and none is stored', async () => {
    const { pluginId } = await manager.install(writeZip({ name: 'rowonly' }));
    for (const row of [db.getPlugin(pluginId), db.getPluginByName('rowonly'), db.getLastServedPlugin('rowonly')]) {
      assert.equal(row.id, pluginId);
      assert.ok(!('bundle_blob' in row));
      assert.ok(row.bundle_size_bytes > 0);
    }
    const stored = db.getDb().prepare('SELECT length(bundle_blob) AS n FROM plugins WHERE id = ?').get(pluginId);
    assert.equal(stored.n, 0);
  });

  await check('the server goes on answering while a 200 MB plugin is checked', async () => {
    const line = Buffer.from(`// ${'padding '.repeat(15)}\n`);
    const file = Buffer.alloc(50 * 1024 * 1024, line);
    const extra = { 'a.js': file, 'b.js': file, 'c.js': file, 'd.js': file };
    const { pluginId } = await manager.install(writeDirectory({ name: 'large', extra }));
    const started = Date.now();
    const longest = await longestWait(() => manager.activate(pluginId));
    console.log(`     activation took ${Date.now() - started} ms, and the longest wait was ${longest} ms`);
    assert.ok(longest < 250, `the server did not answer for ${longest} ms`);
    // The check still refuses, with its own code.
    await manager.deactivate(pluginId);
    fs.appendFileSync(`${store.installRoot}/${pluginId}/dist/a.js`, '//');
    assert.equal((await refusal(() => manager.activate(pluginId))).code, 'DIST_HASH_MISMATCH');
    await manager.uninstall(pluginId);
  });

  await check('two activations at once leave require() as it was, and each keeps its own rules', async () => {
    const original = Module._load;
    const gated = (name, needs) => ({
      name,
      code: `exports.createPlugin = async () => {
  globalThis.__waiting.push('${name}');
  await new Promise((resolve) => { globalThis.__release_${name} = resolve; });
  const name = '${needs}'; // Not a literal, which the check before the start would refuse already.
  require(name);
};`,
    });
    globalThis.__waiting = [];
    const a = await manager.install(writeZip(gated('gated_a', 'path')));
    const b = await manager.install(writeZip(gated('gated_b', 'fs')));
    const first = manager.activate(a.pluginId);
    const second = refusal(() => manager.activate(b.pluginId));
    while (globalThis.__waiting.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
    globalThis.__release_gated_a();
    await first;
    globalThis.__release_gated_b();
    assert.match((await second).message, /restricted core module 'fs'/);
    assert.equal(Module._load, original);
  });

  finish();
}

main();
