'use strict';

// WHAT A ROUTED CELL CAN SEE OF THE HOST'S ENVIRONMENT — WHICH `--permission` NEVER CONSTRAINED.
//
// The permission model bounds the filesystem and says nothing at all about `process.env`. So while
// the supervisor handed the child `process.env` verbatim, every co-tenant of the shared tier held
// every secret the host was started with — all of it, whatever it holds. Re-measured through the
// real supervisor on the development box: the host's entire environment reached a routed cell,
// `MCP_CREDS_KEY` among it. How many names that is, is a fact about the host and not about this
// design, so it is measured here and not quoted. That name is the credential master key
// (plugins/src/credentials/src/creds-crypto.ts), the shared tier is ONE process with no co-tenant
// isolation (§9), and openapi-bridge — one of the two plugins the default routes — exists to parse
// specifications somebody else wrote. Reading a decrypted credential store needed no filesystem
// access at all.
//
// THE HARD PART IS NOT REMOVING THINGS, IT IS KNOWING WHAT MAY NOT BE REMOVED, and an over-narrow
// allowlist fails QUIETLY here. Two measured shapes, both in this file:
//
//   - withhold `OPENAPI_BRIDGE_CONFIG` and openapi-bridge still activates, still serves its two
//     management tools, and simply registers NONE of the operator's spec tools — a server that
//     looks healthy with most of its surface missing.
//   - withhold `ZABBIX_USERNAME` and zabbix activates with all seven of its tools and then answers
//     "Zabbix username is required" to the FIRST TOOL CALL. That is not hypothetical: an allowlist
//     derived from the two builtins the default routes has never heard of zabbix, and zabbix is one
//     `MCPOD_SANDBOX_TIER` value away from being routed.
//
// So every absence asserted below is paired with a presence, and the presences are checked against
// plugins that actually activate and actually answer a call.
//
// SEVEN PROPERTIES, in the order they can break:
//
//   1. THE PER-PLUGIN MEASUREMENT IS A MEASUREMENT. `SHARED_TIER_PLUGIN_ENV_READS` is regenerated
//      here by rescanning every shared-tier bundle, and compared in BOTH directions.
//   2. THE ALLOWLIST FOLLOWS THE TENANCY. Routing zabbix brings its names; not routing it does not.
//      And the two plugins that read `MCP_CREDS_KEY` contribute nothing, because the WITHHELD list
//      subtracts it — not because the map pretends they do not read it.
//   3. THE SECRET IS GONE. `MCP_CREDS_KEY` is in the host's environment and not in the cell's.
//   4. THE PROBE IS NOT VACUOUS. The same cell, in the same call, still sees the names it needs —
//      including the one the OPERATOR named through the openapi-bridge config, which no static list
//      could have known.
//   5. `NODE_OPTIONS` IS GONE, AND THAT ONE IS THE BOUNDARY. Measured here, not asserted: a
//      `--permission` child given `NODE_OPTIONS=--allow-fs-write=…` WRITES. Passing the host's
//      environment through was one shell profile away from no permission model at all.
//   6. THE SIX BELOW THE FLOOR. `StdioClientTransport` spreads its own default environment
//      UNDERNEATH whatever it is handed, so HOME/LOGNAME/PATH/SHELL/TERM/USER arrive whatever this
//      repository decides — and POPULATED, not empty. Asserted so the narrowing is not claimed to
//      go further than it does, and asserted over a set this file first proves is NOT EMPTY.
//   7. ZABBIX, OPTED IN AND CALLED FOR REAL. Two live cells differing in one component of the grant
//      set, both with zabbix activated and its credentials in the SOURCE environment.
//
// SYNTHETIC FIXTURES AND SYNTHETIC SECRETS ONLY. The "credential key", the "upstream token" and the
// "Zabbix password" are strings this file invents; the OpenAPI spec is written here and every
// upstream host is `.invalid`, a reserved name that cannot resolve. Nothing real is read and
// nothing leaves this process tree.
//
// BINDS NOTHING. Stdio pipes to short-lived children. No port, no broker, no network.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

const { SandboxSupervisor } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'supervisor.js'));
const {
  SANDBOX_ENV_ALLOWLIST,
  SANDBOX_ENV_WITHHELD,
  SHARED_TIER_PLUGINS,
  SHARED_TIER_PLUGIN_ENV_READS,
  computeSharedTierGrants,
  deriveUpstreamAuthEnvVars,
  pluginEnvAllowlist,
  selectChildEnv,
} = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'));
const { resetRoutedPluginNamesCache, routedPluginNames } = require(
  path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'plugin-tier.js'),
);
// The function `StdioClientTransport` spreads under the env it is handed: the SDK floor names THIS
// process actually has. The CONTROL row's expectation is computed with it, never assumed.
const { getDefaultEnvironment } = require('@modelcontextprotocol/sdk/client/stdio.js');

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

const SILENT = { debug() {}, info() {}, warn() {}, error() {} };
const REQUEST_TIMEOUT_MS = 30000;

// Synthetic throughout. None of these is a real key, a real token or a real host.
const SYNTHETIC_CREDS_KEY = 'synthetic-master-key-for-tests-only-0000';
const SYNTHETIC_TOKEN_VAR = 'SYNTHETIC_WIDGETS_TOKEN';
const SYNTHETIC_TOKEN = 'synthetic-upstream-token-0000';
const SYNTHETIC_UNRELATED_VAR = 'SYNTHETIC_SOME_OTHER_SECRET';
const SYNTHETIC_ZABBIX_USER = 'synthetic-zabbix-user';
const SYNTHETIC_ZABBIX_PASSWORD = 'synthetic-zabbix-password-0000';

// The six the SDK transport merges in underneath us. Not this repository's to give or withhold —
// see DEFAULT_INHERITED_ENV_VARS in @modelcontextprotocol/sdk/client/stdio.
const SDK_FLOOR = ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER'];

// -------------------------------------------------------------------------------------------------
// THE SCANNER. `SHARED_TIER_PLUGIN_ENV_READS` is a measurement of the bundles, so this file
// remeasures them rather than reading the constant back to itself.
// -------------------------------------------------------------------------------------------------

/** `process.env.NAME` and `process.env['NAME']` — the reads a static scan CAN resolve. */
const ENV_LITERAL_READ = /process\.env\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\])/g;
/** `process.env[<anything else>]` — the reads it CANNOT, and which therefore need a derivation. */
const ENV_COMPUTED_READ = /process\.env\s*\[\s*(?!['"])/g;

/** Every source file inside a bundle. `.js.map` has extension `.map` and is excluded by this. */
function bundleSourceFiles(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(full);
      } else if (['.js', '.ts', '.mjs', '.cjs'].includes(path.extname(entry.name))) {
        found.push(full);
      }
    }
  };
  walk(root);
  return found;
}

function scanBundleEnvReads(pluginName) {
  const root = path.join(REPO_ROOT, 'plugins', 'src', pluginName);
  const literal = new Set();
  let computed = 0;
  for (const file of bundleSourceFiles(root)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(ENV_LITERAL_READ)) {
      literal.add(match[1] ?? match[2]);
    }
    computed += [...text.matchAll(ENV_COMPUTED_READ)].length;
  }
  return { literal: [...literal].sort(), computed };
}

/** A plugin that reports the environment it can see from inside the cell. */
const FIXTURE_ENTRY = `'use strict';
const FLOOR = ${JSON.stringify(SDK_FLOOR)};
async function createPlugin(server) {
  server.registerTool('fixture_env', { description: 'what this cell can see' }, async () => {
    const names = Object.keys(process.env).sort();
    const values = {};
    for (const name of FLOOR) values[name] = process.env[name] ?? null;
    return {
      content: [{ type: 'text', text: names.join(',') }],
      structuredContent: { names, values },
    };
  });
}
module.exports = { createPlugin };
`;

function writeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-env-fixture-'));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), FIXTURE_ENTRY);
  fs.writeFileSync(
    path.join(root, 'mcp-plugin.json'),
    JSON.stringify({
      manifestVersion: '2',
      name: 'env-fixture',
      version: '0.0.0',
      entry: 'dist/index.js',
      dist: { hash: 'sha256:synthetic-fixture-not-verified-by-the-child' },
    }),
  );
  return root;
}

/** A minimal, synthetic OpenAPI document. Its upstream host is `.invalid` and cannot resolve. */
function writeSpec(dir) {
  const file = path.join(dir, 'widgets.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      openapi: '3.0.0',
      info: { title: 'Synthetic Widgets', version: '1.0.0' },
      servers: [{ url: 'https://widgets.invalid/v1' }],
      paths: {
        '/widgets': {
          get: { operationId: 'listWidgets', summary: 'List widgets', responses: { 200: { description: 'ok' } } },
        },
      },
    }),
  );
  return file;
}

// -------------------------------------------------------------------------------------------------
// ZABBIX, OPTED IN THE WAY AN OPERATOR OPTS IT IN, AND CALLED.
//
// The reason this section exists at all: the first version of this allowlist was traced from the two
// builtins the DEFAULT routes, and a list derived that way is a measurement of one configuration
// rather than of the tier. Two live cells, identical but for one component of the grant set:
//
//   WIDE   the shipped derivation — `pluginEnvAllowlist(routedPluginNames())`, which knows zabbix is
//          routed because `MCPOD_SANDBOX_TIER` says so.
//   NARROW the round-one allowlist, reconstructed exactly: the platform names plus whatever the two
//          default-routed builtins read, and nothing else.
//
// Both cells have zabbix ACTIVATED and all three `ZABBIX_*` values in the SOURCE environment, so the
// only thing that differs is whether the grant set let the names cross.
// -------------------------------------------------------------------------------------------------
async function zabbixArm(narrowToDefaultRouted) {
  const routed = routedPluginNames();
  const roundOne = new Set([...SANDBOX_ENV_ALLOWLIST, ...pluginEnvAllowlist(['prompts', 'openapi-bridge'])]);
  const computeGrants = () => {
    const grants = computeSharedTierGrants({
      repoRoot: REPO_ROOT,
      plugins: routed,
      // Neither derived component is read off the ambient environment: this arm's verdict must not
      // depend on whether the machine running it has an openapi-bridge config.
      derivedFsReads: [],
      derivedAuthEnvVars: [],
    });
    if (!narrowToDefaultRouted) return grants;
    // The READ grants are left alone deliberately. Narrowing them too would stop zabbix activating,
    // and an arm where the plugin never loads proves nothing about what its call could see.
    return { ...grants, envAllowlist: grants.envAllowlist.filter((name) => roundOne.has(name)) };
  };

  const supervisor = new SandboxSupervisor({
    name: narrowToDefaultRouted ? 'zabbix-narrow' : 'zabbix-wide',
    repoRoot: REPO_ROOT,
    computeGrants,
    envSource: {
      ZABBIX_BASE_URL: 'https://zabbix.invalid',
      ZABBIX_USERNAME: SYNTHETIC_ZABBIX_USER,
      ZABBIX_PASSWORD: SYNTHETIC_ZABBIX_PASSWORD,
    },
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    logger: SILENT,
  });

  try {
    await supervisor.start();
    const captured = await supervisor.activate('zabbix', path.join(REPO_ROOT, 'plugins', 'src', 'zabbix'));
    const tool = captured.tools.find((entry) => entry.name === 'mcp_od_zabbix_host_discover');
    assert.ok(tool, 'zabbix activated without its discovery tool; this arm would say nothing');
    const result = await tool.handler({}, {});
    return {
      toolCount: captured.tools.length,
      handed: [...supervisor.childEnvironmentNames],
      allowlist: computeGrants().envAllowlist,
      text: result?.content?.[0]?.text ?? '',
      isError: result?.isError === true,
    };
  } finally {
    await supervisor.stop().catch(() => {});
  }
}

async function main() {
  const childEntry = path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'child-host.js');
  if (!fs.existsSync(childEntry)) {
    console.error(`FAIL: ${childEntry} is missing. Run npm run build:ts.`);
    process.exit(1);
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-child-env-'));
  const specFile = writeSpec(scratch);
  const fixtureRoot = writeFixture();

  const bridgeConfig = JSON.stringify({
    specs: [
      {
        apiId: 'widgets',
        file: specFile,
        baseUrl: 'https://widgets.invalid/v1',
        upstreamAuth: { type: 'bearer', tokenEnvVar: SYNTHETIC_TOKEN_VAR },
      },
    ],
  });

  // The host's environment as this suite stages it. NOT `process.env` mutated in place: the source
  // is handed to the supervisor explicitly, so what the cell sees is a function of this object and
  // the allowlist alone, and a stray variable on the machine running this cannot change a verdict.
  const hostEnv = {
    ...selectChildEnv(process.env, SDK_FLOOR),
    MCP_CREDS_KEY: SYNTHETIC_CREDS_KEY,
    OPENAPI_BRIDGE_CONFIG: bridgeConfig,
    [SYNTHETIC_TOKEN_VAR]: SYNTHETIC_TOKEN,
    [SYNTHETIC_UNRELATED_VAR]: 'synthetic-value-that-must-not-cross',
    NODE_OPTIONS: '--max-old-space-size=256',
  };

  const computeGrants = () =>
    computeSharedTierGrants({
      repoRoot: REPO_ROOT,
      plugins: ['env-fixture', 'openapi-bridge', 'prompts'],
      resolvePluginRoot: (name) =>
        name === 'env-fixture' ? fixtureRoot : path.join(REPO_ROOT, 'plugins', 'src', name),
      // The bridge config is passed in rather than read off the ambient environment, for the same
      // reason `hostEnv` is staged: this suite's verdicts must not depend on how the machine
      // running it happens to be configured.
      derivedFsReads: [specFile],
      derivedAuthEnvVars: deriveUpstreamAuthEnvVars(JSON.parse(bridgeConfig)),
    });

  const supervisor = new SandboxSupervisor({
    name: 'child-env',
    repoRoot: REPO_ROOT,
    computeGrants,
    envSource: hostEnv,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    logger: SILENT,
  });

  try {
    // -------------------------------------------------------------------------------------------
    // The pure half first: no child, no fixture, just what the derivation decided.
    // -------------------------------------------------------------------------------------------
    await check('SHARED_TIER_PLUGIN_ENV_READS is a rescan of the bundles, in BOTH directions', () => {
      // The same contract test_sandbox_runtime_packages.js holds CHILD_RUNTIME_PACKAGES to: the
      // constant is regenerated from the tree it describes, so a plugin that starts reading a new
      // variable reddens this rather than failing at somebody's first tool call.
      assert.deepEqual(
        Object.keys(SHARED_TIER_PLUGIN_ENV_READS).sort(),
        [...SHARED_TIER_PLUGINS].sort(),
        'the map and SHARED_TIER_PLUGINS disagree about which plugins the tier holds',
      );
      let scanned = 0;
      for (const plugin of SHARED_TIER_PLUGINS) {
        const found = scanBundleEnvReads(plugin);
        scanned += 1;
        assert.deepEqual(
          [...(SHARED_TIER_PLUGIN_ENV_READS[plugin] ?? [])].sort(),
          found.literal,
          `${plugin}'s bundle reads ${JSON.stringify(found.literal)}; the map says ` +
            `${JSON.stringify([...(SHARED_TIER_PLUGIN_ENV_READS[plugin] ?? [])])}. Correct the map — a name ` +
            'it does not know is a variable the routed cell never receives.',
        );
      }
      assert.equal(scanned, 5, 'the scan examined the wrong number of bundles');
    });

    await check('the ONLY bundle with a computed env read is the one that has a derivation', () => {
      // `process.env[<expression>]` cannot be resolved by reading the source, so a bundle that has
      // one needs a derivation from configuration the way openapi-bridge has
      // `deriveUpstreamAuthEnvVars`. This row is what makes a SECOND one impossible to add quietly.
      const withComputed = SHARED_TIER_PLUGINS.filter((plugin) => scanBundleEnvReads(plugin).computed > 0);
      assert.deepEqual(
        withComputed,
        ['openapi-bridge'],
        'a shared-tier bundle reads process.env by a computed name and nothing derives that name. ' +
          'Either add a derivation for it or this cell will 401/throw at its first call.',
      );
    });

    await check('the allowlist follows the TENANCY: routing zabbix brings its names, not routing it does not', () => {
      const withoutZabbix = pluginEnvAllowlist(['prompts', 'openapi-bridge']);
      const withZabbix = pluginEnvAllowlist(['prompts', 'openapi-bridge', 'zabbix']);
      for (const name of ['ZABBIX_BASE_URL', 'ZABBIX_PASSWORD', 'ZABBIX_USERNAME']) {
        assert.ok(!withoutZabbix.includes(name), `${name} crosses into a deployment that does not route zabbix`);
        assert.ok(withZabbix.includes(name), `${name} is missing from a deployment that DOES route zabbix`);
      }
      // And the derivation is not "everything it can find": prompts reads nothing at all.
      assert.deepEqual(pluginEnvAllowlist(['prompts']), []);
      // An unknown bundle contributes nothing rather than throwing — every sandbox fixture is one.
      assert.deepEqual(pluginEnvAllowlist(['no-such-plugin']), []);
    });

    await check('the two DATA_DIR_BLOCKED plugins contribute NOTHING, and the WITHHELD list is why', () => {
      // The map lists what those bundles really read, master key included — anything else would be
      // a measurement that lies. What keeps it out of a cell is the subtraction, so this row asserts
      // both halves: the map DOES name it, and the computed allowlist does NOT carry it.
      for (const plugin of ['credentials', 'proxmox']) {
        assert.ok(
          (SHARED_TIER_PLUGIN_ENV_READS[plugin] ?? []).includes('MCP_CREDS_KEY'),
          `${plugin} reads MCP_CREDS_KEY and the map no longer says so`,
        );
      }
      const grants = computeSharedTierGrants({
        repoRoot: REPO_ROOT,
        plugins: ['credentials', 'proxmox'],
        derivedFsReads: [],
        derivedAuthEnvVars: [],
      });
      for (const name of ['MCP_CREDS_KEY', 'DATA_DIR']) {
        assert.ok(
          !grants.envAllowlist.includes(name),
          `${name} reached the computed allowlist: ${JSON.stringify(grants.envAllowlist)}`,
        );
      }
      // And an OPERATOR cannot put one back by naming it in their bridge config either.
      const named = computeSharedTierGrants({
        repoRoot: REPO_ROOT,
        plugins: ['prompts'],
        derivedFsReads: [],
        derivedAuthEnvVars: ['MCP_CREDS_KEY'],
      });
      assert.ok(!named.envAllowlist.includes('MCP_CREDS_KEY'), 'an upstreamAuth name got the master key through');
      // Named LAST, so a mutation that empties the withheld list reddens on the LEAK above rather
      // than on the list's own contents. This row is the one that says which line to go and read.
      assert.ok(SANDBOX_ENV_WITHHELD.includes('MCP_CREDS_KEY'), 'the master key left the withheld list');
    });

    await check('the allowlist is derived from the OPERATOR’s config, not only from a static list', () => {
      // The name in `upstreamAuth` is not in this repository anywhere — http-dispatcher reads it
      // off `process.env` by whatever name the operator wrote. A static allowlist could not have
      // known it, which is why `deriveUpstreamAuthEnvVars` exists at all.
      assert.ok(
        !SANDBOX_ENV_ALLOWLIST.includes(SYNTHETIC_TOKEN_VAR),
        'the fixture token name is in the STATIC list, so this check would pass without any derivation',
      );
      const grants = computeGrants();
      assert.ok(
        grants.envAllowlist.includes(SYNTHETIC_TOKEN_VAR),
        `the derived upstream-auth name never reached the allowlist: ${JSON.stringify(grants.envAllowlist)}`,
      );
      // And the plugin half arrived too. OPENAPI_BRIDGE_CONFIG is NOT in the static list: it is in
      // the allowlist because openapi-bridge's bundle was measured reading it.
      assert.ok(
        !SANDBOX_ENV_ALLOWLIST.includes('OPENAPI_BRIDGE_CONFIG'),
        'OPENAPI_BRIDGE_CONFIG is back in the static list, so the per-plugin half is not being exercised',
      );
      assert.ok(
        grants.envAllowlist.includes('OPENAPI_BRIDGE_CONFIG'),
        'the per-plugin half of the allowlist is missing',
      );
      for (const forbidden of ['MCP_CREDS_KEY', 'NODE_OPTIONS', SYNTHETIC_UNRELATED_VAR]) {
        assert.ok(!grants.envAllowlist.includes(forbidden), `${forbidden} is in the computed allowlist`);
      }
    });

    await check('a config with no upstreamAuth derives no environment name at all', () => {
      // The other direction, and the one that keeps the derivation honest: a deployment that names
      // no secret must not acquire one. Without this, a derivation that returned everything it
      // could find would pass the check above.
      assert.deepEqual(
        deriveUpstreamAuthEnvVars({ specs: [{ apiId: 'a', url: 'https://example.invalid/s.json' }] }),
        [],
      );
      assert.deepEqual(deriveUpstreamAuthEnvVars({ specs: [] }), []);
      assert.deepEqual(
        deriveUpstreamAuthEnvVars({
          specs: [{ apiId: 'a', url: 'https://example.invalid/s.json', upstreamAuth: { type: 'none' } }],
        }),
        [],
      );
      // And every branch the dispatcher actually reads is covered, or a `basic` spec would boot a
      // cell that 401s on its first call with no way to tell why.
      assert.deepEqual(
        deriveUpstreamAuthEnvVars({
          specs: [
            {
              apiId: 'b',
              url: 'https://example.invalid/s.json',
              upstreamAuth: { type: 'apikey', headerName: 'X-Key', keyEnvVar: 'SYNTHETIC_K' },
            },
            {
              apiId: 'c',
              url: 'https://example.invalid/s.json',
              upstreamAuth: { type: 'basic', usernameEnvVar: 'SYNTHETIC_U', passwordEnvVar: 'SYNTHETIC_P' },
              specAuth: { type: 'bearer', tokenEnvVar: 'SYNTHETIC_SPEC' },
            },
          ],
        }),
        ['SYNTHETIC_K', 'SYNTHETIC_P', 'SYNTHETIC_SPEC', 'SYNTHETIC_U'],
      );
    });

    // -------------------------------------------------------------------------------------------
    // NODE_OPTIONS: the measurement that says why it is withheld. Not an assertion about a comment
    // — two spawns of the real binary, differing only in one environment variable.
    // -------------------------------------------------------------------------------------------
    await check('WHY NODE_OPTIONS is withheld: it can widen the very permission model the argv sets', () => {
      const target = path.join(scratch, 'nodeopts-probe.txt');
      const probe = [
        'const fs = require("fs");',
        `try { fs.writeFileSync(${JSON.stringify(target)}, "x"); process.stdout.write("WROTE"); }`,
        'catch (e) { process.stdout.write(e.code || String(e.message)); }',
      ].join('\n');
      const run = (env) =>
        (
          spawnSync(process.execPath, ['--permission', '-e', probe], { env, encoding: 'utf8', timeout: 30000 })
            .stdout || ''
        ).trim();

      assert.equal(
        run({}),
        'ERR_ACCESS_DENIED',
        'a bare --permission child could already write; the row below is meaningless',
      );
      assert.equal(
        run({ NODE_OPTIONS: `--allow-fs-write=${scratch}/*` }),
        'WROTE',
        'NODE_OPTIONS no longer widens the permission model on this Node. Good news, and it makes the ' +
          'reason recorded in SANDBOX_ENV_WITHHELD wrong — correct it there rather than deleting this check',
      );
      fs.rmSync(target, { force: true });
    });

    // -------------------------------------------------------------------------------------------
    // And the cell itself. Everything above is about what the host DECIDED; this is what the child
    // can actually reach, which is the only thing that settles it.
    // -------------------------------------------------------------------------------------------
    await supervisor.start();
    const captured = await supervisor.activate('env-fixture', fixtureRoot);
    const tool = captured.tools.find((entry) => entry.name === 'fixture_env');
    assert.ok(tool, 'the env fixture did not register its tool; every row below would say nothing');
    const seen = (await tool.handler({}, {})).structuredContent;
    const names = new Set(seen.names);

    await check('MCP_CREDS_KEY is in the host environment and ABSENT from the cell', () => {
      assert.equal(
        hostEnv.MCP_CREDS_KEY,
        SYNTHETIC_CREDS_KEY,
        'the source environment does not carry the key, so its absence in the cell proves nothing',
      );
      assert.equal(
        names.has('MCP_CREDS_KEY'),
        false,
        `the credential master key reached a routed cell. The cell sees: ${seen.names.join(',')}`,
      );
      // And the one beside it, so this is a rule rather than one name somebody special-cased.
      assert.equal(names.has(SYNTHETIC_UNRELATED_VAR), false, 'an unrelated host secret reached the cell');
      assert.equal(names.has('NODE_OPTIONS'), false, 'NODE_OPTIONS reached the cell');
    });

    await check('CONTROL: the same cell still sees what it legitimately needs', () => {
      // Without this the check above passes just as well on a cell that died, on a fixture that
      // returned an empty object, and on an environment narrowed to nothing at all.
      assert.ok(
        names.has('OPENAPI_BRIDGE_CONFIG'),
        `openapi-bridge lost its config. The cell sees: ${seen.names.join(',')}`,
      );
      assert.ok(names.has(SYNTHETIC_TOKEN_VAR), 'the operator-named upstream token did not cross');
      // AND THE FLOOR, BY NAME, AS THIS HOST HAS IT. This row used to demand `>= 7` names, which
      // assumed all six SDK floor names exist on the host. The transport copies one only if THIS
      // process has it (`getDefaultEnvironment()`), so a container shell with no USER and no
      // LOGNAME handed a correct cell six names and failed it — while on a login shell the count
      // let this row pass with a floor name missing. The expectation is computed with the function
      // the transport itself calls, so it is exact on every host, and it is never empty: the two
      // names asserted above are in it.
      const expected = [
        ...new Set([...Object.keys(getDefaultEnvironment()), 'OPENAPI_BRIDGE_CONFIG', SYNTHETIC_TOKEN_VAR]),
      ].sort();
      const missing = expected.filter((name) => !names.has(name));
      assert.deepEqual(missing, [], `the cell is missing ${missing.join(',')}. It sees: ${seen.names.join(',')}`);
    });

    await check('the six the SDK transport adds underneath are present, and POPULATED', () => {
      // NOT a claim this repository can make or unmake: StdioClientTransport spreads
      // `getDefaultEnvironment()` under whatever env it is handed. Asserted so the narrowing is
      // never described as going further than it does — and asserted POPULATED because
      // docs/archive/PLUGIN_SANDBOX_TIER3_DESIGN.md §5.6 says these arrive "present but empty" and the
      // measurement says otherwise.
      //
      // THE EXAMINED SET IS ASSERTED NON-EMPTY FIRST. A loop that skips every name whose value is
      // undefined on the host runs zero assertions on a machine where none of the six is set, and
      // reports the row GREEN — this repository has shipped that defect twice.
      const populated = SDK_FLOOR.filter((name) => typeof process.env[name] === 'string' && process.env[name] !== '');
      assert.ok(
        populated.length > 0,
        `none of ${SDK_FLOOR.join(',')} is set and non-empty in this process, so this row would examine ` +
          'NOTHING and pass vacuously. Run it in an environment that has at least one of them.',
      );
      for (const name of populated) {
        assert.ok(names.has(name), `${name} is set in the host and did not reach the cell`);
        assert.equal(
          seen.values[name],
          process.env[name],
          `${name} reached the cell with a different value than the host's — empty, if §5.6 of the ` +
            'tier-3 design is right after all, in which case correct this check rather than deleting it',
        );
      }
    });

    await check('the host recorded which names it handed over, and the record agrees with the cell', () => {
      // The cheap half — the one that says WHICH name leaked when the row above goes red. Compared
      // against the CELL's own report, never against the allowlist it was built from.
      const handed = new Set(supervisor.childEnvironmentNames);
      assert.ok(handed.has('OPENAPI_BRIDGE_CONFIG') && handed.has(SYNTHETIC_TOKEN_VAR));
      assert.equal(handed.has('MCP_CREDS_KEY'), false);
      for (const name of handed) {
        assert.ok(names.has(name), `the host handed over ${name} and the cell never received it`);
      }
    });

    await check('both plugins the default ROUTES still activate on the narrowed environment', async () => {
      const prompts = await supervisor.activate('prompts', path.join(REPO_ROOT, 'plugins', 'src', 'prompts'));
      assert.ok(prompts.prompts.length > 0, 'prompts activated with no prompts at all');

      const bridge = await supervisor.activate(
        'openapi-bridge',
        path.join(REPO_ROOT, 'plugins', 'src', 'openapi-bridge'),
      );
      const toolNames = bridge.tools.map((entry) => entry.name);
      // The management tools alone are NOT the check: openapi-bridge registers those even when it
      // could not read its config, which is exactly the silent failure an over-narrow allowlist
      // produces. The spec tool is the one that only exists if OPENAPI_BRIDGE_CONFIG crossed.
      assert.ok(
        toolNames.includes('openapi_bridge_status'),
        `openapi-bridge did not activate at all: ${JSON.stringify(toolNames)}`,
      );
      assert.ok(
        toolNames.some((name) => name.startsWith('widgets_')),
        'openapi-bridge activated but registered NONE of the operator’s spec tools, which is what a ' +
          `cell that never received OPENAPI_BRIDGE_CONFIG looks like: ${JSON.stringify(toolNames)}`,
      );
    });
  } finally {
    await supervisor.stop().catch(() => {});
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }

  // -----------------------------------------------------------------------------------------------
  // ZABBIX. Opted in with MCPOD_SANDBOX_TIER, activated in a real cell, and CALLED.
  // -----------------------------------------------------------------------------------------------
  const priorTier = process.env.MCPOD_SANDBOX_TIER;
  try {
    process.env.MCPOD_SANDBOX_TIER = 'prompts,openapi-bridge,zabbix';
    resetRoutedPluginNamesCache();

    await check('MCPOD_SANDBOX_TIER is how zabbix gets routed, and the default does NOT route it', () => {
      assert.ok(routedPluginNames().includes('zabbix'), 'the opt-in this whole section rests on does not work');
      process.env.MCPOD_SANDBOX_TIER = 'default';
      resetRoutedPluginNamesCache();
      assert.deepEqual([...routedPluginNames()], ['prompts', 'openapi-bridge']);
      process.env.MCPOD_SANDBOX_TIER = 'prompts,openapi-bridge,zabbix';
      resetRoutedPluginNamesCache();
    });

    const wide = await zabbixArm(false);
    const narrow = await zabbixArm(true);

    await check('CONTROL: the round-one allowlist breaks zabbix at its FIRST TOOL CALL', async () => {
      // This is the defect, reproduced rather than described. Both arms activate all seven tools —
      // the plugin loads, the server looks healthy — and this one answers the call with a missing
      // credential. Nothing about boot says anything is wrong.
      assert.equal(narrow.toolCount, 7, 'zabbix did not fully activate in the narrow arm');
      assert.deepEqual(narrow.handed, [], `the narrow arm handed over ${JSON.stringify(narrow.handed)}`);
      assert.ok(narrow.isError, 'the narrow arm’s call did not fail at all');
      assert.match(
        narrow.text,
        /Zabbix username is required/,
        `the narrow arm failed for some other reason: ${JSON.stringify(narrow.text)}`,
      );
    });

    await check('and the shipped derivation gets zabbix past its credentials on a real tool call', async () => {
      assert.equal(wide.toolCount, 7, 'zabbix did not fully activate in the wide arm');
      // THE CALL'S OUTCOME FIRST, because that is the symptom this whole section exists for. NO LIVE
      // ZABBIX IS REACHED and this is where the measurement honestly stops: `.invalid` is a reserved
      // name that cannot resolve, so the call gets as far as the network and no further. What it
      // proves is exactly what separates the two arms — the credential resolution that THREW in the
      // narrow arm returned, and the failure moved from the plugin to the socket.
      assert.ok(wide.isError, 'a call to an unresolvable host succeeded, which cannot be right');
      assert.ok(
        !/Zabbix username is required|Zabbix password is required/.test(wide.text),
        'the wide arm still failed on a credential, which is the defect this section exists for: ' +
          JSON.stringify(wide.text),
      );
      assert.match(wide.text, /fetch failed/, `the wide arm failed somewhere unexpected: ${JSON.stringify(wide.text)}`);
      // And the cheap half, which says WHICH name went missing when the rows above go red.
      assert.deepEqual(
        [...wide.handed].sort(),
        ['ZABBIX_BASE_URL', 'ZABBIX_PASSWORD', 'ZABBIX_USERNAME'],
        'the routed cell did not receive exactly the three names zabbix reads',
      );
      for (const name of ['ZABBIX_BASE_URL', 'ZABBIX_PASSWORD', 'ZABBIX_USERNAME']) {
        assert.ok(wide.allowlist.includes(name), `${name} is not in the computed allowlist for a routed zabbix`);
      }
    });
  } finally {
    if (priorTier === undefined) delete process.env.MCPOD_SANDBOX_TIER;
    else process.env.MCPOD_SANDBOX_TIER = priorTier;
    resetRoutedPluginNamesCache();
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_sandbox_child_env (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_sandbox_child_env (the master key is gone, and a routed zabbix still answers a call)');
}

main().then(
  () => process.exit(failures > 0 ? 1 : 0),
  (error) => {
    console.error(`FAIL test_sandbox_child_env: ${error && error.stack ? error.stack : error}`);
    process.exit(1);
  },
);
