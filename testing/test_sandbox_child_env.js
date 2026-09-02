'use strict';

// WHAT A ROUTED CELL CAN SEE OF THE HOST'S ENVIRONMENT — WHICH `--permission` NEVER CONSTRAINED.
//
// The permission model bounds the filesystem and says nothing at all about `process.env`. So while
// the supervisor handed the child `process.env` verbatim, every co-tenant of the shared tier held
// every secret the host was started with — measured on the development box, 71 variables reached a
// routed cell and `MCP_CREDS_KEY` was one of them. That is the credential master key
// (plugins/src/credentials/src/creds-crypto.ts), the shared tier is ONE process with no co-tenant
// isolation (§9), and openapi-bridge — one of the two plugins the default routes — exists to parse
// specifications somebody else wrote. Reading a decrypted credential store needed no filesystem
// access at all.
//
// THE HARD PART IS NOT REMOVING THINGS, IT IS KNOWING WHAT MAY NOT BE REMOVED, and an over-narrow
// allowlist fails QUIETLY here. Measured: withhold `OPENAPI_BRIDGE_CONFIG` and openapi-bridge still
// activates, still serves its two management tools, and simply registers NONE of the operator's
// spec tools — a server that looks healthy with most of its surface missing. So every absence
// asserted below is paired with a presence, and the presences are checked against a plugin that
// actually activates rather than against the allowlist that produced them.
//
// FIVE PROPERTIES, in the order they can break:
//
//   1. THE SECRET IS GONE. `MCP_CREDS_KEY` is in the host's environment and not in the cell's.
//   2. THE PROBE IS NOT VACUOUS. The same cell, in the same call, still sees the names it needs —
//      including the one the OPERATOR named through the openapi-bridge config, which no static list
//      could have known.
//   3. `NODE_OPTIONS` IS GONE, AND THAT ONE IS THE BOUNDARY. Measured here, not asserted: a
//      `--permission` child given `NODE_OPTIONS=--allow-fs-write=…` WRITES. Passing the host's
//      environment through was one shell profile away from no permission model at all.
//   4. THE SIX BELOW THE FLOOR. `StdioClientTransport` spreads its own default environment
//      UNDERNEATH whatever it is handed, so HOME/LOGNAME/PATH/SHELL/TERM/USER arrive whatever this
//      repository decides — and POPULATED, not empty. Asserted so the narrowing is not claimed to
//      go further than it does.
//   5. BOTH DEFAULT-ROUTED BUILTINS STILL WORK on the narrowed environment, including the
//      openapi-bridge tools that only exist when it could read its config.
//
// SYNTHETIC FIXTURES AND SYNTHETIC SECRETS ONLY. The "credential key" and the "upstream token" are
// strings this file invents; the OpenAPI spec is written here and points at a `.invalid` host that
// cannot resolve. Nothing real is read and nothing leaves this process tree.
//
// BINDS NOTHING. Stdio pipes to short-lived children. No port, no broker, no network.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

const { SandboxSupervisor } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'supervisor.js'));
const { SANDBOX_ENV_ALLOWLIST, computeSharedTierGrants, deriveUpstreamAuthEnvVars, selectChildEnv } = require(
  path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'),
);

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

// The six the SDK transport merges in underneath us. Not this repository's to give or withhold —
// see DEFAULT_INHERITED_ENV_VARS in @modelcontextprotocol/sdk/client/stdio.
const SDK_FLOOR = ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER'];

/** A plugin that reports the environment it can see from inside the cell. */
const FIXTURE_ENTRY = `'use strict';
async function createPlugin(server) {
  server.registerTool('fixture_env', { description: 'what this cell can see' }, async () => {
    const names = Object.keys(process.env).sort();
    return {
      content: [{ type: 'text', text: names.join(',') }],
      structuredContent: { names, values: { HOME: process.env.HOME ?? null } },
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
    env: hostEnv,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    logger: SILENT,
  });

  try {
    // -------------------------------------------------------------------------------------------
    // The pure half first: no child, no fixture, just what the derivation decided.
    // -------------------------------------------------------------------------------------------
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
      assert.ok(grants.envAllowlist.includes('OPENAPI_BRIDGE_CONFIG'), 'the static half of the allowlist is missing');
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
            },
          ],
        }),
        ['SYNTHETIC_K', 'SYNTHETIC_P', 'SYNTHETIC_U'],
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
          'reason recorded in SANDBOX_ENV_ALLOWLIST wrong — correct it there rather than deleting this check',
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
      assert.ok(seen.names.length >= 7, `the cell sees implausibly little: ${seen.names.join(',')}`);
    });

    await check('the six the SDK transport adds underneath are present, and POPULATED', () => {
      // NOT a claim this repository can make or unmake: StdioClientTransport spreads
      // `getDefaultEnvironment()` under whatever env it is handed. Asserted so the narrowing is
      // never described as going further than it does — and asserted POPULATED because
      // docs/PLUGIN_SANDBOX_TIER3_DESIGN.md §5.6 says these arrive "present but empty" and the
      // measurement says otherwise.
      for (const name of SDK_FLOOR) {
        if (process.env[name] === undefined) continue; // not set on this machine; nothing to inherit
        assert.ok(names.has(name), `${name} is set in the host and did not reach the cell`);
      }
      if (typeof process.env.HOME === 'string' && process.env.HOME !== '') {
        assert.equal(
          seen.values.HOME,
          process.env.HOME,
          'HOME reached the cell EMPTY. If that is now true, §5.6 of the tier-3 design is right after ' +
            'all and this check should say so instead of failing',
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
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_sandbox_child_env (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_sandbox_child_env (the master key is gone, and both routed builtins still work)');
}

main().then(
  () => process.exit(failures > 0 ? 1 : 0),
  (error) => {
    console.error(`FAIL test_sandbox_child_env: ${error && error.stack ? error.stack : error}`);
    process.exit(1);
  },
);
