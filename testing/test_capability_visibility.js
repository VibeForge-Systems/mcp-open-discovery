'use strict';

// A gate nobody can see is a gate nobody can trust.
//
// Per-capability enable/disable shipped able to turn a single tool off, and left two holes:
//
//   1. INVISIBLE. mcp_od_registry_list_plugins printed name@version, lifecycle state and a
//      built-in marker, full stop. PluginSummary carries no capability data at all, so an
//      operator could disable a tool and no listing anywhere would ever show it. The same
//      invisibility that once hid a credential's TLS posture behind a blank column.
//
//   2. UNDISCOVERABLE, and the worse of the two. disable_capability needs an exact plugin_id AND
//      an exact registered name, and nothing mapped a tool to its owning plugin. Guessing from
//      the name prefix is simply wrong for the marketplace plugin, whose tools are all named
//      mcp_od_store_*.
//
// The tension is that the obvious fix makes it worse: expanding all eleven plugins prints ~85
// capabilities on every call to announce that nothing is unusual, burying the one line that
// matters. So the rule under test is asymmetric — a DEVIATION is always shown, and the full
// expansion is opt-in.
//
// Driven through the real registered tool handler rather than by calling the renderer, so the
// input schema, the default value of the flag and the host adapter are all on the path.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');
const { assertDeterministic, assertSortedBy } = require('./helpers/ordering');

const REPO = path.resolve(__dirname, '..');
const DB_DIST = path.join(REPO, 'dist-ts', 'src', 'plugins', 'db');

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

function seed(db, { id, name, tools, prompts = [], state = 'active' }) {
  db.insertPlugin({
    id,
    name,
    version: '1.0.0',
    manifest_json: JSON.stringify({ capabilities: { tools, prompts } }),
    bundle_blob: Buffer.from(''),
    dist_hash: 'sha256:test',
    bundle_size_bytes: 0,
    signature_data: null,
    signature_verified: 0,
    signer_key_id: null,
    signer_type: null,
    lifecycle_state: state,
    is_builtin: 1,
    installed_at: '2026-01-01T00:00:00.000Z',
    installed_by: 'test',
    source_url: null,
    source_type: 'builtin',
    previous_version_id: null,
    update_pending: 0,
    manifest: { capabilities: { tools, resources: [], prompts } },
  });
  db.setPluginCapabilityActiveState(id, state === 'active');
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-visibility-'));
  const saved = { DATA_DIR: process.env.DATA_DIR, PLUGIN_DB_PATH: process.env.PLUGIN_DB_PATH };
  process.env.DATA_DIR = dir;
  process.env.PLUGIN_DB_PATH = path.join(dir, 'plugin_store.db');

  const purge = () => {
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(path.join(REPO, 'dist-ts', 'src', 'plugins') + path.sep)) delete require.cache[key];
    }
  };
  purge();

  try {
    const db = require(path.join(DB_DIST, 'plugin-db.js'));

    seed(db, { id: 'quiet@1.0.0', name: 'quiet', tools: ['q_alpha', 'q_beta'] });
    seed(db, { id: 'gated@1.0.0', name: 'gated', tools: ['g_kept', 'g_off'], prompts: ['g_prompt'] });
    seed(db, { id: 'sleeping@1.0.0', name: 'sleeping', tools: ['s_tool'], state: 'inactive' });
    assert.equal(db.setCapabilityRowEnabled('gated@1.0.0', 'tool', 'g_off', false), true, 'fixture: gate one tool');

    const plugin = await captureTypedPlugin('registry-tools', {
      pluginManager: require(path.join(REPO, 'dist-ts', 'src', 'plugins', 'plugin-manager.js')),
      pluginDb: db,
    });
    const list = plugin.tools.find((tool) => tool.name === 'mcp_od_registry_list_plugins');
    assert.ok(list, 'mcp_od_registry_list_plugins must be registered');

    // No include_capabilities passed at all — the default path an operator actually hits.
    const plain = (await list.handler({ filter_state: 'all', limit: 50, offset: 0, response_format: 'markdown' }))
      .content[0].text;
    const lineFor = (text, name) => {
      const lines = text.split('\n');
      const at = lines.findIndex((line) => line.includes(`**${name}@1.0.0**`));
      assert.ok(at >= 0, `${name} must be listed`);
      // The header plus any indented lines belonging to it.
      const own = [lines[at]];
      for (let i = at + 1; i < lines.length && lines[i].startsWith('  '); i += 1) own.push(lines[i]);
      return own.join('\n');
    };

    check('a gated capability is visible with NO flag passed', () => {
      const entry = lineFor(plain, 'gated');
      assert.match(entry, /g_off/, 'the disabled tool must be named without opting in to anything');
      assert.match(entry, /disabled/i, 'and it must say what state it is in');
    });

    check('an all-enabled plugin stays a single line', () => {
      const entry = lineFor(plain, 'quiet');
      assert.equal(entry.split('\n').length, 1, `no deviation must mean no extra output, got:\n${entry}`);
      assert.doesNotMatch(entry, /q_alpha/, 'its capabilities must not be expanded by default');
      assert.doesNotMatch(entry, /none/i, 'and no empty "disabled: none" noise either');
    });

    check('the healthy tool that shares a plugin with the gated one is not named', () => {
      // The deviation line reports the deviation, not an inventory.
      const entry = lineFor(plain, 'gated');
      assert.doesNotMatch(entry, /g_kept/, 'a sibling that is fine must not be listed by default');
    });

    const expanded = (
      await list.handler({
        filter_state: 'all',
        limit: 50,
        offset: 0,
        include_capabilities: true,
        response_format: 'markdown',
      })
    ).content[0].text;

    check('include_capabilities exposes the capability -> plugin mapping', () => {
      // This is what makes disable_capability usable: its plugin_id and name arguments become
      // readable off the server instead of guessed from a name prefix.
      const entry = lineFor(expanded, 'quiet');
      assert.match(entry, /q_alpha/, 'every capability must be listed when asked for');
      assert.match(entry, /q_beta/);
      const gatedEntry = lineFor(expanded, 'gated');
      assert.match(gatedEntry, /g_kept/, 'healthy siblings appear too, so the mapping is complete');
      assert.match(gatedEntry, /prompts:/, 'prompts are capabilities as well');
    });

    check('state is rendered per capability, and the gated one differs from its sibling', () => {
      const entry = lineFor(expanded, 'gated');
      assert.match(entry, /g_kept ✓/, 'a served capability reads as served');
      assert.match(entry, /g_off ✗/, 'a gated capability must not read the same as a served one');
    });

    check('an INACTIVE plugin never claims its capabilities are served', () => {
      // s_tool is enabled — nobody gated it — but its plugin is not loaded, so nothing can call
      // it. A plain tick here would be a lie told by conflating the gate with the lifecycle.
      const entry = lineFor(expanded, 'sleeping');
      assert.doesNotMatch(entry, /s_tool ✓/, 'an unserved capability must not be ticked');
      assert.match(entry, /s_tool —/, 'it must render as registered-but-not-served');
      assert.match(entry, /not active/i, 'and the legend must say why');
    });

    // Note the flag is NOT passed: withholding data from a machine consumer that explicitly asked
    // for json would just make it call twice. The flag governs markdown volume, nothing else.
    const asJson = await list.handler({ filter_state: 'all', limit: 50, offset: 0, response_format: 'json' });
    check('json mode reports every capability state without opting in', () => {
      const parsed = JSON.parse(asJson.content[0].text);
      const off = parsed.capabilities.find((capability) => capability.name === 'g_off');
      assert.ok(off, 'the structured half must carry capability states');
      assert.equal(off.enabled, false);
      assert.equal(off.pluginId, 'gated@1.0.0', 'ownership is the whole point');
      const sleeping = parsed.capabilities.find((capability) => capability.name === 's_tool');
      assert.equal(sleeping.enabled, true, 'the gate and the lifecycle stay separate fields');
      assert.equal(sleeping.active, false, 'so a consumer can tell the two reasons apart');
    });

    check('the capability read is deterministic — fixed kind sequence, sorted within', () => {
      // DETERMINISTIC, not alphabetical, and asserted through the shared vocabulary so the
      // distinction is not re-litigated at every call site. testing/test_ordering_contract.js
      // holds the declared contract for this query; see helpers/ordering.js for why there is no
      // generic assertOrdered().
      const key = (c) => `${c.kind}:${c.pluginId}:${c.name}`;
      const first = assertDeterministic(
        () => db.getCapabilityStates(['gated@1.0.0', 'quiet@1.0.0']).map(key),
        'getCapabilityStates',
      );
      const swapped = db.getCapabilityStates(['quiet@1.0.0', 'gated@1.0.0']).map(key);
      assert.deepEqual(swapped, first, 'the argument order must not change the result order');

      const kinds = first.map((entry) => entry.split(':')[0]);
      assert.deepEqual([...new Set(kinds)], ['tool', 'prompt'], 'kinds must appear in their fixed sequence');

      for (const kind of new Set(kinds)) {
        const ofKind = first.filter((entry) => entry.startsWith(`${kind}:`));
        assertSortedBy(ofKind, (entry) => entry, `${kind} rows`);
      }
    });

    check('an empty page reads nothing rather than everything', () => {
      // An empty filter silently meaning ALL is how a paginated caller turns a blank page into a
      // full-table scan.
      assert.deepEqual(db.getCapabilityStates([]), []);
    });

    if (failures > 0) {
      console.error(`FAIL test_capability_visibility (${failures} assertion(s) failed)`);
      process.exit(1);
    }
    console.log('PASS test_capability_visibility');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    purge();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
