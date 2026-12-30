'use strict';

// ONE BOOLEAN RULE, EVERYWHERE, AND AN UNREADABLE VALUE STOPS THE SERVER.
//
// Booleans used to be parsed in four dialects. The one that mattered: `OAUTH_ENABLED === 'true'`
// read `1`, `yes`, `on` and `TRUE` as OFF, so `/mcp` was unauthenticated on a deployment whose
// operator had followed scripts/server.env.template's own line "Booleans accept 1/true/yes/on".
// Alongside it: `/^(1|true)$/i` (createAppConfig, the dev-token gate, the trust-anchor gate, two
// marketplace reports), `/^(1|true|yes|on)$/i` (plugin-loader, plugin-manager), "off only for
// 0/false/no/off" (OAUTH_VALIDATE_ISSUER), and "off only for the exact string false" (the three
// AMQP flags, MEMORY_AUTO_SAVE).
//
// What this pins, in order:
//   1. the rule itself, on the host parser and on every vendored plugin copy;
//   2. that there is one parser: the host twin is byte-identical to the canonical module;
//   3. that the boot table reads what it says, and that every plugin call site agrees with it;
//   4. that no other dialect is left in the source;
//   5. createAppConfig, case by case, for every dialect that used to differ;
//   6. that the server process REFUSES TO START on an unrecognised value;
//   7. the plugin use sites whose behaviour changed (marketplace reports, memory-cmdb).
// The trust-anchor gate's value table lives in test_registry_revoke_signing_key.js, and the
// dev-token gate's in test_oauth_enforcement.js, beside the code paths they already exercise.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
process.chdir(REPO);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-flag-parsing-'));
process.env.DATA_DIR = dataDir;
process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
// What createAppConfig requires once OAUTH_ENABLED is on (test_oauth_start_checks.js).
process.env.OAUTH_AUDIENCE = 'https://mcp.example.com';
process.env.OAUTH_AUTHORIZATION_SERVER = 'https://auth.example.com/realms/mcp';

const CANONICAL = path.join(REPO, 'plugins', 'scripts', 'env-flag-canonical.ts');
const HOST_TWIN = path.join(REPO, 'src', 'runtime', 'env-flag.ts');
const REGISTRY_SOURCE = path.join(REPO, 'src', 'runtime', 'boolean-env.ts');
const PLUGINS_SRC = path.join(REPO, 'plugins', 'src');

const { parseEnvFlag, EnvFlagError } = require('../dist-ts/src/runtime/env-flag.js');
const { BOOLEAN_ENV_FLAGS, booleanEnv, optionalBooleanEnv } = require('../dist-ts/src/runtime/boolean-env.js');
const { createAppConfig } = require('../dist-ts/src/server.js');

const FLAG_NAMES = Object.keys(BOOLEAN_ENV_FLAGS);

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${name}\n       ${error.message.split('\n').join('\n       ')}`);
  }
}

function setFlags(overrides) {
  const saved = {};
  for (const name of FLAG_NAMES) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return () => {
    for (const name of FLAG_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  };
}

/** Run fn with exactly `overrides` set among the boolean flags, every other flag unset. */
function withFlags(overrides, fn) {
  const restore = setFlags(overrides);
  try {
    return fn();
  } finally {
    restore();
  }
}

/** The same, for an async fn: the environment is restored only once fn has SETTLED. A handler that
 * reads its flag after an await would otherwise see the restored environment, not the one under test. */
async function withFlagsAsync(overrides, fn) {
  const restore = setFlags(overrides);
  try {
    return await fn();
  } finally {
    restore();
  }
}

/** A child environment with every boolean flag removed, so the developer's shell cannot leak in. */
function cleanChildEnv(overrides) {
  const env = { ...process.env };
  for (const name of FLAG_NAMES) delete env[name];
  return { ...env, ...overrides };
}

const shown = (value) => (value === undefined ? 'unset' : JSON.stringify(value));

// The whole rule as data. Every copy of the parser must produce exactly this.
const ON = ['1', 'true', 'yes', 'on', 'TRUE', 'Yes', 'ON', ' true ', 'true\n', '\ton'];
const OFF = ['0', 'false', 'no', 'off', 'FALSE', 'No', 'OFF', ' false ', 'off\n'];
const DEFAULTED = [undefined, '', '   ', '\n'];
const REFUSED = [
  'maybe',
  'ture',
  'enabled',
  'disabled',
  '2',
  '-1',
  'y',
  'n',
  't',
  'f',
  '{{OAUTH_ENABLED}}',
  'false\ntrue',
  'true false',
  '"true"',
  "'1'",
];

function assertRule(parse, label) {
  for (const value of ON) assert.equal(parse('X', value, false), true, `${label}: ${shown(value)} must be on`);
  for (const value of OFF) assert.equal(parse('X', value, true), false, `${label}: ${shown(value)} must be off`);
  for (const value of DEFAULTED) {
    assert.equal(parse('X', value, true), true, `${label}: ${shown(value)} must give the default (true)`);
    assert.equal(parse('X', value, false), false, `${label}: ${shown(value)} must give the default (false)`);
  }
  for (const value of REFUSED) {
    assert.throws(
      () => parse('SOME_FLAG', value, false),
      (error) =>
        error.name === 'EnvFlagError' && error.variable === 'SOME_FLAG' && error.message.includes('SOME_FLAG='),
      `${label}: ${shown(value)} must throw an EnvFlagError naming the variable`,
    );
  }
}

function walkTs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', 'dist-ts'].includes(entry.name)) continue;
      walkTs(full, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function sourceFiles() {
  return [...walkTs(path.join(REPO, 'src')), ...walkTs(PLUGINS_SRC)];
}

const isParserCopy = (file) => path.basename(file) === 'env-flag.ts';

// ---- marketplace harness (the same shape test_trust_anchor_hardening.js uses) --------------------

function capture(plugin, services) {
  const tools = new Map();
  plugin.createPlugin({ registerTool: (name, config, handler) => tools.set(name, { config, handler }) }, services);
  return tools;
}

async function call(tools, name, args) {
  const entry = tools.get(name);
  assert.ok(entry, `${name} must be registered`);
  const parsed = {};
  for (const [key, schema] of Object.entries(entry.config.inputSchema)) {
    const value = schema.parse(args[key]);
    if (value !== undefined) parsed[key] = value;
  }
  return entry.handler(parsed, {});
}
const isError = (res) => res.isError === true || typeof res.structuredContent?.error === 'string';
const textOf = (res) => (res.content || []).map((part) => part.text).join('\n');

async function main() {
  console.log('boolean environment variables: one rule, one parser, refuse what it cannot read');

  // ---- 1. The rule ------------------------------------------------------------------------------

  await check('the host parser implements the rule exactly', () => assertRule(parseEnvFlag, 'host'));

  await check('a refused value is quoted back, bounded, and never echoed in full', () => {
    const long = `${'x'.repeat(39)}SECRET-TAIL-${'y'.repeat(40)}`;
    assert.throws(
      () => parseEnvFlag('OAUTH_ENABLED', long, false),
      (error) =>
        error instanceof EnvFlagError &&
        error.message.startsWith('OAUTH_ENABLED="xxx') &&
        error.message.includes(`(${long.length} characters)`) &&
        !error.message.includes('SECRET-TAIL'),
    );
  });

  const vendored = fs
    .readdirSync(PLUGINS_SRC)
    .filter((name) => fs.existsSync(path.join(PLUGINS_SRC, name, 'src', 'env-flag.ts')))
    .sort();
  await check(`every vendored plugin copy implements the same rule (${vendored.join(', ')})`, () => {
    assert.ok(vendored.length > 0, 'no plugin vendors env-flag.ts, yet plugins read boolean variables');
    for (const plugin of vendored) {
      const compiled = path.join(PLUGINS_SRC, plugin, 'dist', 'env-flag.js');
      assert.ok(fs.existsSync(compiled), `${compiled} is missing; build the plugins first (npm run build:plugins)`);
      assertRule(require(compiled).parseEnvFlag, plugin);
    }
  });

  // ---- 2. One parser ----------------------------------------------------------------------------

  await check('the host twin is byte-identical to the canonical module', () => {
    const normalize = (text) => text.replace(/\r\n/g, '\n').trimEnd() + '\n';
    assert.equal(
      normalize(fs.readFileSync(HOST_TWIN, 'utf8')),
      normalize(fs.readFileSync(CANONICAL, 'utf8')),
      'src/runtime/env-flag.ts has drifted from plugins/scripts/env-flag-canonical.ts; copy the canonical over it',
    );
  });

  // ---- 3. The boot table, and every plugin call site against it ---------------------------------

  await check('every row of the boot table reads its own variable, with the default it declares', () => {
    for (const name of FLAG_NAMES) {
      const { fallback } = BOOLEAN_ENV_FLAGS[name];
      withFlags({}, () => assert.equal(booleanEnv(name), fallback, `${name} unset must give ${fallback}`));
      withFlags({ [name]: 'yes' }, () => assert.equal(booleanEnv(name), true, `${name}=yes`));
      withFlags({ [name]: 'off' }, () => assert.equal(booleanEnv(name), false, `${name}=off`));
      withFlags({ [name]: 'maybe' }, () =>
        assert.throws(
          () => booleanEnv(name),
          (error) => error.variable === name,
          `${name}=maybe must throw naming ${name}`,
        ),
      );
    }
  });

  await check('the boot table spells each read as a literal process.env.<its own name>', () => {
    const text = fs.readFileSync(REGISTRY_SOURCE, 'utf8');
    const rows = [...text.matchAll(/^\s+([A-Z][A-Z0-9_]+): \{\s*read: \(\) => process\.env\.([A-Z][A-Z0-9_]+),/gm)];
    assert.deepEqual(
      rows.map((m) => m[1]).sort(),
      [...FLAG_NAMES].sort(),
      'every row must be found by the literal-read scan',
    );
    for (const [, key, read] of rows) assert.equal(read, key, `row ${key} reads process.env.${read}`);
  });

  // Plugins cannot import the boot table, so each plugin call site restates the name and default.
  // This is what keeps them from drifting: same name twice, a name the boot gate checks, and the
  // default the table declares. A call written any other way is not parsed and fails the count.
  const callSites = [];
  const unparsedCalls = [];
  const hostTableReads = new Set();
  for (const file of sourceFiles()) {
    // The parser itself, and the boot table's one generic call that every booleanEnv() goes through.
    if (isParserCopy(file) || file === REGISTRY_SOURCE) continue;
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(REPO, file);
    const parsed = [
      ...text.matchAll(
        /parseEnvFlag\(\s*'([A-Z][A-Z0-9_]+)'\s*,\s*process\.env\.([A-Z][A-Z0-9_]+)\s*,\s*(true|false)\s*,?\s*\)/g,
      ),
    ];
    const total = (text.match(/\bparseEnvFlag\(/g) || []).length;
    if (total !== parsed.length) unparsedCalls.push(`${rel}: ${total - parsed.length} call(s)`);
    for (const m of parsed) callSites.push({ rel, name: m[1], read: m[2], fallback: m[3] === 'true' });
    for (const m of text.matchAll(/\b(?:booleanEnv|optionalBooleanEnv)\('([A-Z][A-Z0-9_]+)'\)/g))
      hostTableReads.add(m[1]);
  }

  await check('every plugin parseEnvFlag call names one variable twice, in the boot table, with its default', () => {
    assert.deepEqual(
      unparsedCalls,
      [],
      "parseEnvFlag calls not written as parseEnvFlag('NAME', process.env.NAME, bool)",
    );
    assert.ok(callSites.length > 0, 'found no parseEnvFlag call sites; the scan is broken');
    for (const site of callSites) {
      assert.equal(site.read, site.name, `${site.rel}: parseEnvFlag('${site.name}', process.env.${site.read})`);
      assert.ok(
        site.name in BOOLEAN_ENV_FLAGS,
        `${site.rel}: ${site.name} is not in the boot table, so boot never checks it`,
      );
      assert.equal(
        site.fallback,
        BOOLEAN_ENV_FLAGS[site.name].fallback,
        `${site.rel}: ${site.name} defaults to ${site.fallback} here and ${BOOLEAN_ENV_FLAGS[site.name].fallback} in the boot table`,
      );
    }
  });

  await check('every row of the boot table is read somewhere, so no row is dead', () => {
    const read = new Set([...hostTableReads, ...callSites.map((site) => site.name)]);
    assert.deepEqual(
      FLAG_NAMES.filter((name) => !read.has(name)),
      [],
    );
  });

  // ---- 4. No other dialect survives -------------------------------------------------------------

  await check('no source file parses a boolean variable any other way', () => {
    const DIALECTS = [
      {
        // Every alternative a boolean word, so /^(1|true|yes|on)$/i and /^(?:0|false)$/ are caught
        // while a version pattern such as /^(0|[1-9]\d*)\./ (host-dependencies.ts) is not.
        label: 'a regex alternation of boolean words',
        pattern:
          /\/\^\((?:\?:)?\s*(?:1|0|true|false|yes|no|on|off)(?:\s*\|\s*(?:1|0|true|false|yes|no|on|off))+\s*\)/gi,
      },
      {
        label: 'a string comparison against a boolean word',
        pattern:
          /process\.env(?:\.[A-Z][A-Z0-9_]*|\[[^\]]+\])\s*(?:\?\?\s*'[^']*'\s*)?[!=]==?\s*'(?:true|false|1|0|yes|no|on|off)'/gi,
      },
    ];
    const hits = [];
    for (const file of sourceFiles()) {
      if (isParserCopy(file)) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const { label, pattern } of DIALECTS) {
        for (const m of text.matchAll(pattern)) {
          const line = text.slice(0, m.index).split('\n').length;
          hits.push(`${path.relative(REPO, file)}:${line} ${label}: ${m[0]}`);
        }
      }
    }
    assert.deepEqual(hits, [], 'use booleanEnv (host) or the vendored parseEnvFlag (plugins)');
  });

  // ---- 5. createAppConfig, for every dialect that used to differ --------------------------------

  const config = (overrides) => withFlags(overrides, () => createAppConfig());

  await check('OAUTH_ENABLED=1, yes, on and TRUE now turn OAuth ON (they used to leave /mcp open)', () => {
    for (const value of ['1', 'yes', 'on', 'TRUE', 'True', ' true ']) {
      assert.equal(config({ OAUTH_ENABLED: value }).oauth.enabled, true, `OAUTH_ENABLED=${shown(value)}`);
    }
    assert.equal(config({ OAUTH_ENABLED: 'true' }).oauth.enabled, true, 'CONTROL: the one spelling that always worked');
  });

  await check('optionalBooleanEnv tells unset and empty from a choice, and refuses what it cannot read', () => {
    const read = (value) => withFlags({ OAUTH_REQUIRE_HTTPS: value }, () => optionalBooleanEnv('OAUTH_REQUIRE_HTTPS'));
    for (const value of DEFAULTED) assert.equal(read(value), null, shown(value));
    for (const value of ON) assert.equal(read(value), true, shown(value));
    for (const value of OFF) assert.equal(read(value), false, shown(value));
    assert.throws(() => read('maybe'), /OAUTH_REQUIRE_HTTPS="maybe"/);
  });

  await check('OAUTH_ENABLED off spellings, empty and unset all leave it off', () => {
    for (const value of [undefined, '', 'false', '0', 'no', 'off', 'FALSE']) {
      assert.equal(config({ OAUTH_ENABLED: value }).oauth.enabled, false, `OAUTH_ENABLED=${shown(value)}`);
    }
  });

  await check('OAUTH_ENABLED=maybe refuses, naming the variable and the value', () => {
    assert.throws(
      () => config({ OAUTH_ENABLED: 'maybe' }),
      (error) => /Refusing to start/.test(error.message) && error.message.includes('OAUTH_ENABLED="maybe"'),
    );
  });

  await check(
    'OAUTH_VALIDATE_ISSUER stays on when empty, and an unrecognised value refuses (it used to read as on)',
    () => {
      assert.equal(config({}).oauth.validateIssuer, true, 'default on');
      assert.equal(
        config({ OAUTH_VALIDATE_ISSUER: '' }).oauth.validateIssuer,
        true,
        'an empty line must not disable it',
      );
      for (const value of ['0', 'false', 'no', 'off', 'OFF']) {
        assert.equal(
          config({ OAUTH_VALIDATE_ISSUER: value }).oauth.validateIssuer,
          false,
          `OAUTH_VALIDATE_ISSUER=${value}`,
        );
      }
      assert.throws(() => config({ OAUTH_VALIDATE_ISSUER: 'disabled' }), /OAUTH_VALIDATE_ISSUER="disabled"/);
    },
  );

  await check('AMQP_ENABLED, AMQP_AUTO_RECOVERY: 0, no, off and FALSE now turn them off (only "false" used to)', () => {
    for (const value of ['0', 'no', 'off', 'FALSE', 'false']) {
      assert.equal(config({ AMQP_ENABLED: value }).amqp.enabled, false, `AMQP_ENABLED=${value}`);
      assert.equal(
        config({ AMQP_AUTO_RECOVERY: value }).amqp.autoRecoveryEnabled,
        false,
        `AMQP_AUTO_RECOVERY=${value}`,
      );
    }
    assert.equal(config({}).amqp.enabled, true, 'AMQP_ENABLED defaults on');
    assert.equal(config({}).amqp.autoRecoveryEnabled, true, 'AMQP_AUTO_RECOVERY defaults on');
    assert.throws(() => config({ AMQP_ENABLED: 'disabled' }), /AMQP_ENABLED="disabled"/, 'used to read as enabled');
  });

  await check('AMQP_EXPONENTIAL_BACKOFF=off pins the multiplier to 1; on and unset keep the configured one', () => {
    assert.equal(config({ AMQP_EXPONENTIAL_BACKOFF: 'off' }).amqp.recoveryBackoffMultiplier, 1);
    assert.equal(
      config({ AMQP_EXPONENTIAL_BACKOFF: '0' }).amqp.recoveryBackoffMultiplier,
      1,
      'used to keep backing off',
    );
    assert.equal(config({ AMQP_EXPONENTIAL_BACKOFF: 'on' }).amqp.recoveryBackoffMultiplier, 1.5);
    assert.equal(config({}).amqp.recoveryBackoffMultiplier, 1.5);
  });

  await check('CLAIMS_ENABLED=yes and =on now enable export (only 1/true used to)', () => {
    assert.equal(config({ CLAIMS_ENABLED: 'yes' }).discoveryClaims.enabled, true);
    assert.equal(config({ CLAIMS_ENABLED: 'on' }).discoveryClaims.enabled, true);
    assert.equal(config({}).discoveryClaims.enabled, false, 'default off');
  });

  await check(
    'the boot gate refuses an unrecognised value in EVERY row, including ones createAppConfig never consumes',
    () => {
      for (const name of FLAG_NAMES) {
        assert.throws(
          () => config({ [name]: 'ture' }),
          (error) => error.message.includes(`${name}="ture"`),
          `${name}=ture must stop createAppConfig`,
        );
      }
    },
  );

  await check('several bad values are reported together, each with what it was guarding', () => {
    assert.throws(
      () => config({ OAUTH_ENABLED: 'maybe', PLUGIN_ALLOW_NATIVE: 'ture', MEMORY_AUTO_SAVE: 'sometimes' }),
      (error) =>
        error.message.includes('3 boolean environment variables') &&
        error.message.includes('OAUTH_ENABLED="maybe" (turns a protection on)') &&
        error.message.includes('PLUGIN_ALLOW_NATIVE="ture" (relaxes a protection)') &&
        error.message.includes('MEMORY_AUTO_SAVE="sometimes" (operational)'),
    );
  });

  await check('CONTROL: every row set to a valid value boots the config without complaint', () => {
    const all = Object.fromEntries(FLAG_NAMES.map((name, index) => [name, index % 2 ? 'Yes' : 'off']));
    config(all);
  });

  // ---- 6. The server process refuses to start --------------------------------------------------

  function boot(overrides) {
    return spawnSync(process.execPath, [path.join(REPO, 'dist-ts', 'src', 'main.js')], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 30000,
      // HTTP on an ephemeral loopback port: if the gate were missing the process would bind, keep
      // running, and be killed by the timeout, which fails the status assertion below.
      env: cleanChildEnv({ TRANSPORT_MODE: 'http', HTTP_HOST: '127.0.0.1', HTTP_PORT: '0', ...overrides }),
    });
  }

  for (const [label, overrides, expected] of [
    ['OAUTH_ENABLED=maybe', { OAUTH_ENABLED: 'maybe' }, 'OAUTH_ENABLED="maybe"'],
    // A hand-copied server.env.template with a placeholder nobody filled in. This used to boot with
    // OAuth OFF and /mcp unauthenticated, silently.
    ['an unfilled template placeholder', { OAUTH_ENABLED: '{{OAUTH_ENABLED}}' }, 'OAUTH_ENABLED="{{OAUTH_ENABLED}}"'],
    // A flag only a plugin reads, at the first trust-store call. Boot must still catch it.
    [
      'a plugin-owned relaxation flag',
      { MCP_ALLOW_RUNTIME_TRUST_ANCHOR: 'ture' },
      'MCP_ALLOW_RUNTIME_TRUST_ANCHOR="ture"',
    ],
  ]) {
    await check(`the server refuses to start on ${label}, before binding anything`, () => {
      const result = boot(overrides);
      assert.equal(result.error, undefined, `spawn failed or timed out: ${result.error && result.error.message}`);
      assert.equal(result.status, 1, `exit status ${result.status}; stderr:\n${result.stderr}`);
      assert.match(result.stderr, /Refusing to start/);
      assert.ok(result.stderr.includes(expected), `stderr does not name ${expected}:\n${result.stderr}`);
      assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /listening/i, 'something was bound before the refusal');
    });
  }

  // ---- 7. Plugin use sites whose behaviour changed ----------------------------------------------

  const pluginDb = require('../dist-ts/src/plugins/db/plugin-db');
  const marketplace = require('../plugins/src/marketplace/dist/index.js');
  const { computeDistHashDetailed } = require('../plugins/src/marketplace/dist/hash-utils.js');
  const store = capture(marketplace, { pluginDb, pluginManager: {} });

  const policies = (overrides) =>
    withFlagsAsync(overrides, () => call(store, 'mcp_od_store_security_report', { response_format: 'json' }));

  await check('security_report states the EFFECTIVE signature policy: either name, any on spelling', async () => {
    for (const overrides of [
      { PLUGIN_REQUIRE_SIGNED: 'true' },
      { REQUIRE_SIGNATURES: 'yes' },
      { PLUGIN_REQUIRE_SIGNED: 'on' },
    ]) {
      const res = await policies(overrides);
      assert.ok(!isError(res), textOf(res));
      assert.equal(
        res.structuredContent.policies.REQUIRE_SIGNATURES,
        true,
        `reported off under ${JSON.stringify(overrides)}`,
      );
    }
    const off = await policies({});
    assert.equal(off.structuredContent.policies.REQUIRE_SIGNATURES, false, 'CONTROL: off when neither is set');
  });

  await check('security_report folds PLUGIN_STRICT_CAPABILITIES in, as the loader does', async () => {
    const res = await policies({ PLUGIN_STRICT_CAPABILITIES: 'yes' });
    assert.equal(res.structuredContent.policies.STRICT_CAPABILITIES, true);
  });

  await check(
    'both reports say whether an unsigned plugin can be installed from a URL, and what decides it',
    async () => {
      const both = async (overrides) => {
        const report = await policies(overrides);
        const listed = await withFlagsAsync(overrides, () =>
          call(store, 'mcp_od_store_list_policies', { response_format: 'json' }),
        );
        return [report.structuredContent.policies, listed.structuredContent.flags];
      };
      const names = [
        'PLUGIN_ALLOW_UNSIGNED_NETWORK',
        'PLUGIN_ALLOW_NETWORK_AUTOACTIVATE',
        'PLUGIN_REVERIFY_AT_ACTIVATION',
        'MCP_ALLOW_RUNTIME_TRUST_ANCHOR',
      ];
      for (const stated of await both({})) {
        assert.deepEqual(
          [...names, 'unsignedUrlInstallPermitted'].map((name) => stated[name]),
          Array(5).fill(false),
        );
      }
      for (const stated of await both(Object.fromEntries(names.map((name) => [name, 'yes'])))) {
        assert.deepEqual(
          [...names, 'unsignedUrlInstallPermitted'].map((name) => stated[name]),
          Array(5).fill(true),
        );
      }
      for (const required of ['REQUIRE_SIGNATURES', 'PLUGIN_REQUIRE_SIGNED']) {
        for (const stated of await both({ PLUGIN_ALLOW_UNSIGNED_NETWORK: 'on', [required]: '1' })) {
          assert.equal(stated.PLUGIN_ALLOW_UNSIGNED_NETWORK, true);
          assert.equal(stated.unsignedUrlInstallPermitted, false, `${required} wins`);
        }
      }
    },
  );

  await check('security_report refuses to state a policy it cannot read', async () => {
    const res = await policies({ REQUIRE_SIGNATURES: 'maybe' });
    assert.ok(isError(res), 'a report that guessed would state a policy nothing enforces');
    assert.match(textOf(res), /REQUIRE_SIGNATURES="maybe"/);
  });

  // store_verify's coverage check: a coverage:all manifest that leaves one file without a checksum.
  const fixture = 'coverage-fixture';
  const root = path.join(dataDir, 'extract', `${fixture}@1.0.0`);
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), 'module.exports = 1;\n');
  const distHash = `sha256:${computeDistHashDetailed(path.join(root, 'dist')).hashHex}`;
  const manifest = {
    manifestVersion: '2',
    name: fixture,
    version: '1.0.0',
    entry: 'dist/index.js',
    dist: { hash: distHash, coverage: 'all', checksums: { files: [] } },
    capabilities: { tools: [], resources: [], prompts: [] },
  };
  pluginDb.insertPlugin({
    id: `${fixture}@1.0.0`,
    name: fixture,
    version: '1.0.0',
    manifest_json: JSON.stringify(manifest),
    dist_hash: distHash,
    bundle_size_bytes: 0,
    signature_data: null,
    signature_verified: 0,
    signer_key_id: null,
    signer_type: null,
    lifecycle_state: 'installed',
    is_builtin: 0,
    installed_at: '2026-01-01T00:00:00.000Z',
    installed_by: 'test',
    source_url: null,
    source_type: 'marketplace',
  });
  pluginDb.saveExtractionRecord(`${fixture}@1.0.0`, root, distHash);
  const verify = (overrides) =>
    withFlagsAsync(overrides, () =>
      call(store, 'mcp_od_store_verify', { pluginId: `${fixture}@1.0.0`, response_format: 'json' }),
    );
  const coverageIssue = (res) => (res.structuredContent.issues || []).some((issue) => /coverage=all/.test(issue));

  await check('store_verify: STRICT_INTEGRITY=yes now enforces coverage (only 1/true used to)', async () => {
    const strict = await verify({ STRICT_INTEGRITY: 'yes' });
    assert.ok(!isError(strict), textOf(strict));
    assert.equal(coverageIssue(strict), true, 'STRICT_INTEGRITY=yes did not require coverage');
    const lax = await verify({});
    assert.equal(coverageIssue(lax), false, 'CONTROL: no coverage issue without STRICT_INTEGRITY');
  });

  await check('store_verify refuses an unreadable STRICT_INTEGRITY rather than verifying under a guess', async () => {
    const res = await verify({ STRICT_INTEGRITY: 'maybe' });
    assert.ok(isError(res));
    assert.match(textOf(res), /STRICT_INTEGRITY="maybe"/);
  });

  // memory-cmdb reads MEMORY_AUTO_SAVE once, at module load, so each case needs a fresh process.
  const memoryStore = path.join(PLUGINS_SRC, 'memory-cmdb', 'dist', 'store.js');
  function autoSave(value) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-flag-memory-'));
    const script =
      `const s = require(${JSON.stringify(memoryStore)});` +
      'process.stdout.write(JSON.stringify(s.getMemoryStats().autoSave.enabled)); process.exit(0);';
    const result = spawnSync(process.execPath, ['-e', script], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 30000,
      env: cleanChildEnv({
        DATA_DIR: dir,
        MEMORY_DB_PATH: path.join(dir, 'memory.db'),
        ...(value === undefined ? {} : { MEMORY_AUTO_SAVE: value }),
      }),
    });
    fs.rmSync(dir, { recursive: true, force: true });
    return result;
  }

  await check('MEMORY_AUTO_SAVE=0 and =off now switch auto-save off (only "false" used to)', () => {
    for (const value of ['0', 'off', 'no', 'FALSE']) {
      const result = autoSave(value);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, 'false', `MEMORY_AUTO_SAVE=${value}`);
    }
    const unset = autoSave(undefined);
    assert.equal(unset.stdout, 'true', `CONTROL: on by default (${unset.stderr})`);
  });

  await check('MEMORY_AUTO_SAVE=maybe stops the plugin loading, naming the variable', () => {
    const result = autoSave('maybe');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /MEMORY_AUTO_SAVE="maybe"/);
  });

  fs.rmSync(dataDir, { recursive: true, force: true });
  if (failures > 0) {
    console.error(`FAIL test_env_flag_parsing (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log(`PASS test_env_flag_parsing (${FLAG_NAMES.length} flags, ${callSites.length} plugin call sites)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
