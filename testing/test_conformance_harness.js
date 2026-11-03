'use strict';

// What this server actually serves, asserted against the wire.
//
// This is the suite that answers "are we done?" — and it exists because this codebase has
// repeatedly reported states nobody checked. A /health tool count that looked measured and was
// stale bookkeeping. A plugin declaring five tools while serving two. A rotate_key reporting
// success while doing nothing. Every one of those passed the tests that existed, because those
// tests asked the server what it believed rather than what it does.
//
// So everything here boots the REAL plugin set and drives a REAL MCP client over
// InMemoryTransport. Nothing reads an internal counter to check an internal counter.
//
// Two halves, and the split is deliberate:
//
//   ASSERTED — the protocol currently in force (2025-11-25) and the claims this server makes
//   about itself. These fail the build.
//
//   BASELINED — 2026-07-28 requirements that are deliberately not implemented yet. A report that
//   can only say "still not done" is decoration, so the expected answers are pinned: implement
//   one and this suite FAILS, telling you to update the baseline. That turns migration progress
//   into something the build notices instead of something someone remembers to check.
//
// The one thing this suite must never do is assert SORTEDNESS of a wire order. The spec asks for
// determinism. See helpers/ordering.js — three separate bugs came from conflating the two.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertDeterministicAsync } = require('./helpers/ordering');

const REPO = path.resolve(__dirname, '..');

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

/**
 * What 2026-07-28 requires that this server does not do yet.
 *
 * Pinned rather than merely printed. `expected: false` means "known gap"; when it becomes true
 * this suite fails and asks for the baseline to be updated, which is the only way a migration
 * checklist stays honest without someone policing it.
 */
const READINESS_BASELINE = [
  { id: 'server/discover', expected: false, note: 'MUST for 2026-07-28 servers. Needs the 2.0 SDK.' },
  { id: 'resultType on tools/call', expected: true, note: 'Emitted by the canonical response builders.' },
  {
    id: 'resultType on tools/list',
    expected: false,
    note: 'List results are SDK-built and unreachable until the 2.0 migration.',
  },
  { id: 'CacheableResult (ttlMs + cacheScope) on tools/list', expected: false, note: 'SDK-built result envelope.' },
  {
    id: 'CacheableResult (ttlMs + cacheScope) on prompts/list',
    expected: false,
    // Same SDK-built envelope as tools/list, but worth pinning separately: the 2.0 migration could
    // land the envelope on one list method and not the other, and one pin covering both would
    // report "done" on a half-done job. Real plugins register prompts here, so this reads a live
    // response rather than an empty one — see the non-vacuity guard in the asserted half.
    note: 'SDK-built result envelope, same gap as tools/list.',
  },
  { id: 'deterministic tools/list', expected: true, note: 'Landed via the capability-ordering work.' },
];

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-conformance-'));
  const saved = {
    DATA_DIR: process.env.DATA_DIR,
    PLUGIN_DB_PATH: process.env.PLUGIN_DB_PATH,
    PLUGINS_ROOT: process.env.PLUGINS_ROOT,
  };
  const cwd = process.cwd();

  process.env.DATA_DIR = dir;
  process.env.PLUGIN_DB_PATH = path.join(dir, 'plugin_store.db');
  process.env.PLUGINS_ROOT = path.join(dir, 'plugins');
  delete process.env.REQUIRE_SIGNATURES;
  delete process.env.PLUGIN_REQUIRE_SIGNED;
  // The host resolves schema.sql and the builtin tree from its app root, not the cwd; the plugins'
  // host-adapter fallbacks still resolve the typed host as <cwd>/dist-ts/..., so pin the cwd anyway.
  process.chdir(REPO);

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const types = require('@modelcontextprotocol/sdk/types.js');
  const registry = require('../dist-ts/src/plugins/plugin-registry');
  const manager = require('../dist-ts/src/plugins/plugin-manager');

  const buildServer = (name) =>
    new McpServer(
      { name, version: '1.0.0' },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: { listChanged: true },
          prompts: { listChanged: true },
        },
      },
    );

  try {
    // The REAL builtin set, installed and activated exactly as a first boot does it.
    await registry.initialize(buildServer('conformance-template'));
    await registry.bootstrapBuiltinPlugins();

    const openSession = async (label) => {
      const server = buildServer(label);
      await manager.attachSessionServer(server);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: `${label}-client`, version: '1.0.0' }, { capabilities: {} });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      return { server, client };
    };

    const primary = await openSession('conformance-session');
    const wireTools = (await primary.client.listTools()).tools;
    const wireNames = wireTools.map((tool) => tool.name);

    // ---- ASSERTED: what the server says about itself must match what it serves --------------

    await check('the registry tool count equals what the wire actually lists', () => {
      // THE historic bug, in one line. /health reported 79 tools: 77 real, plus 3 phantom, minus
      // 1 missing. It looked measured. Only a wire comparison catches that class.
      const stats = registry.getStats();
      assert.equal(
        stats.activeTools,
        wireNames.length,
        `/health claims ${stats.activeTools} tools, tools/list serves ${wireNames.length}`,
      );
    });

    await check('the registry names and the wire names are the same SET, not just the same size', () => {
      // A count can match while the membership is wrong — two errors cancelling is exactly how
      // the 79 figure looked plausible for so long.
      const db = require('../dist-ts/src/plugins/db/plugin-db');
      assert.deepEqual([...wireNames].sort(), [...db.getActiveToolNames()].sort(), 'wire and registry disagree');
    });

    await check('the prompt count matches the wire too', () => {
      return primary.client.listPrompts().then((result) => {
        assert.equal(result.prompts.length, registry.getStats().activePrompts);
      });
    });

    await check('every listed tool carries a usable input schema', () => {
      // "Listed" is a promise a client acts on. A tool with no schema, or an unserialisable one,
      // is advertised and unusable.
      for (const tool of wireTools) {
        assert.ok(tool.inputSchema, `${tool.name}: no inputSchema`);
        assert.equal(tool.inputSchema.type, 'object', `${tool.name}: inputSchema must be an object schema`);
        assert.doesNotThrow(() => JSON.stringify(tool.inputSchema), `${tool.name}: inputSchema is not serialisable`);
        assert.ok(tool.description && tool.description.length > 0, `${tool.name}: no description`);
      }
    });

    await check('an unknown tool is refused', async () => {
      let refused = false;
      try {
        const result = await primary.client.callTool({ name: 'definitely_not_a_tool', arguments: {} });
        refused = result.isError === true;
      } catch (error) {
        refused = /not found|unknown/i.test(String(error.message));
      }
      assert.ok(refused, 'calling a name the server does not serve must fail');
    });

    await check('a listed tool is genuinely reachable, and its result carries resultType', async () => {
      // Deliberately ONE read-only tool rather than all of them: this server's tools run nmap scans,
      // SNMP walks and hypervisor calls, so invoking every one would be a side-effecting sweep of
      // whatever network the test happens to sit on. Registration is already proven by tools/list;
      // what this adds is that the path from wire to handler to response actually completes.
      assert.ok(wireNames.includes('mcp_od_registry_list_plugins'), 'guard: the probe tool must be served');
      const result = await primary.client.callTool({
        name: 'mcp_od_registry_list_plugins',
        arguments: { response_format: 'markdown' },
      });
      assert.ok(!result.isError, `the probe tool failed: ${JSON.stringify(result.content)}`);
      assert.match(result.content[0].text, /Installed Plugins/);
      assert.equal(result.resultType, 'complete', 'a completed call must say so');
    });

    await check('tools/list is DETERMINISTIC across sessions (not sorted — never assert sorted)', async () => {
      // Client-visible determinism is what the spec is about, and sessions are what clients get.
      // Each call opens a NEW session and replays registrations onto a fresh server, so this is a
      // genuine re-derivation rather than reading one array twice.
      const order = await assertDeterministicAsync(async () => {
        const extra = await openSession('conformance-determinism');
        const names = (await extra.client.listTools()).tools.map((tool) => tool.name);
        await extra.client.close();
        await extra.server.close();
        manager.detachSessionServer(extra.server);
        return names;
      }, 'tools/list across independent sessions');

      assert.deepEqual(order, wireNames, 'a later session must see the same order as the first');
      // Guard that the assertion above is not vacuous in the direction that matters: this list is
      // genuinely NOT alphabetical, so a sortedness check here would fail a conformant server.
      assert.notDeepEqual(order, [...order].sort(), 'guard: the wire order is grouped by plugin, not sorted');
    });

    await check('no custom error code sits in the range 2026-07-28 reserves', () => {
      // -32020..-32099 is reserved for the SPEC as of 2026-07-28; -32000..-32019 stays
      // implementation-defined with existing usage grandfathered. Picking a reserved code today
      // would collide with a future spec-defined error and be discovered by a client, not by us.
      // A source scan rather than a wire probe: the point is to catch the code being CHOSEN.
      const roots = ['src'];
      const offenders = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (entry.isFile() && entry.name.endsWith('.ts')) {
            const source = fs.readFileSync(full, 'utf8');
            for (const match of source.matchAll(/-320(\d\d)\b/g)) {
              const code = Number(match[0]);
              if (code <= -32020 && code >= -32099) {
                offenders.push(`${path.relative(REPO, full)}: ${code}`);
              }
            }
          }
        }
      };
      for (const root of roots) {
        walk(path.join(REPO, root));
      }
      assert.deepEqual(offenders, [], `reserved for the MCP spec — pick one in -32000..-32019 instead`);
    });

    // ---- ASSERTED: the ground the baselined half stands on -----------------------------------
    //
    // A pin that reads an empty surface is not coverage, it is a "not met" that can never move.
    // These two keep the baselined half from quietly becoming that.

    await check('prompts/list serves prompts, so the prompts/list pin is reading a live response', async () => {
      // The CacheableResult pin below asks whether prompts/list carries ttlMs + cacheScope. With
      // no prompts registered that pin would answer "not met" forever for the wrong reason, and
      // would go on answering it after the SDK started emitting the envelope.
      const result = await primary.client.listPrompts();
      assert.ok(
        result.prompts.length > 0,
        'no prompts are registered: the CacheableResult pin on prompts/list is now vacuous',
      );
    });

    await check('NO plugin registers a resource — the resources/* pins cannot be written until one does', async () => {
      // Three 2026-07-28 items are missing from READINESS_BASELINE for exactly one reason: there is
      // nothing to read. ttlMs + cacheScope on resources/list, the same on resources/read, and
      // resource-not-found answering -32602 rather than the old -32002 all need a registered
      // resource to probe. Until this line that reason was an assumption nobody had written down.
      //
      // So it is asserted instead: the day a plugin registers its first resource, this fails, and
      // the fix is to WRITE THOSE THREE PINS — not to relax this check.
      let served;
      try {
        served = (await primary.client.listResources()).resources.length;
      } catch (error) {
        // SDK 1.30 only installs the resources/* handlers once something registers one, so a
        // server with no resources answers "method not found". That is zero, definitively.
        if (error.code !== -32601) throw error;
        served = 0;
      }
      assert.equal(
        served,
        0,
        `resources/list now serves ${served} resource(s): add the resources/list, resources/read and ` +
          'resource-not-found (-32602) pins to READINESS_BASELINE',
      );
      // Both sides, for the same reason the tool count is checked both ways up at the top: a
      // resource registered into the DB but not onto the session server is still a resource, and
      // it still makes those three pins writable.
      assert.equal(
        registry.getStats().activeResources,
        0,
        'the registry counts resources the wire does not serve: add the resources/list, resources/read ' +
          'and resource-not-found (-32602) pins to READINESS_BASELINE',
      );
    });

    // ---- BASELINED: the 2026-07-28 gap, pinned so progress is noticed --------------------------

    const probe = {
      'server/discover': async () => {
        try {
          await primary.client.request(
            { method: 'server/discover', params: {} },
            types.EmptyResultSchema ?? types.ResultSchema,
          );
          return true;
        } catch {
          return false;
        }
      },
      'resultType on tools/call': async () => {
        const result = await primary.client.callTool({
          name: 'mcp_od_registry_list_plugins',
          arguments: { response_format: 'markdown' },
        });
        return result.resultType === 'complete';
      },
      'resultType on tools/list': async () => 'resultType' in (await primary.client.listTools()),
      'CacheableResult (ttlMs + cacheScope) on tools/list': async () => {
        const result = await primary.client.listTools();
        return 'ttlMs' in result && 'cacheScope' in result;
      },
      'CacheableResult (ttlMs + cacheScope) on prompts/list': async () => {
        const result = await primary.client.listPrompts();
        return 'ttlMs' in result && 'cacheScope' in result;
      },
      'deterministic tools/list': async () => {
        const a = (await primary.client.listTools()).tools.map((t) => t.name);
        const b = (await primary.client.listTools()).tools.map((t) => t.name);
        return JSON.stringify(a) === JSON.stringify(b);
      },
    };

    const report = [];
    for (const entry of READINESS_BASELINE) {
      const actual = await probe[entry.id]();
      report.push({ ...entry, actual });
    }

    await check('the 2026-07-28 readiness baseline still matches reality', () => {
      const drifted = report.filter((entry) => entry.actual !== entry.expected);
      assert.deepEqual(
        drifted.map((entry) => `${entry.id}: expected ${entry.expected}, got ${entry.actual}`),
        [],
        'a baselined item changed. If you implemented it, update READINESS_BASELINE in this file — ' +
          'that edit is the record that the migration moved.',
      );
    });

    console.log('');
    console.log(`  MCP 2026-07-28 readiness (protocol in force: ${types.LATEST_PROTOCOL_VERSION})`);
    for (const entry of report) {
      console.log(`    ${entry.actual ? '✓' : '·'} ${entry.id}${entry.actual ? '' : ` — ${entry.note}`}`);
    }
    const met = report.filter((entry) => entry.actual).length;
    console.log(`    ${met}/${report.length} met`);
    console.log('');

    await primary.client.close();
    await primary.server.close();
    manager.detachSessionServer(primary.server);

    if (failures > 0) {
      console.error(`FAIL test_conformance_harness (${failures} assertion(s) failed)`);
      process.exit(1);
    }
    console.log(`PASS test_conformance_harness (${wireNames.length} tools verified against the wire)`);
  } finally {
    process.chdir(cwd);
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
