'use strict';

// EVERY TIER REFUSAL THE SHIPPED DOCUMENTS ADVERTISE, MEASURED.
//
// THE GAP THIS CLOSES, and it was found by mutation rather than by reading. SECURITY.md and
// docs/ENVIRONMENT_VARIABLES.md both promise operators three things about `MCPOD_SANDBOX_TIER`:
// that `credentials` and `proxmox` are REFUSED BY CODE rather than merely defaulted off, that an
// illegal name is refused rather than silently falling back to the default set, and that `off`
// disables routing. None of the three had a committed suite. Grepping testing/ for
// `SandboxTierUnsupportedError`, `dataDirBlockedPluginNames`, `'off'` or `'all'` returned nothing;
// `dataDirBlockedPluginNames()` even carries the doc comment "Exposed so a suite can assert the
// refusal set rather than restate it" and had no consumer anywhere in the repository. Mutating the
// compiled `plugin-tier.js` three ways at once — emptying DATA_DIR_BLOCKED, making `off` return the
// default set, and making an illegal name return the default set instead of throwing — left the
// whole sandbox group green: 13/13 PASS, exit 0.
//
// WHY THAT MATTERS MORE THAN A MISSING TEST. Two of the three mutations are SECURITY regressions
// that fail OPEN and silently. `credentials` routed into the shared tier would be a plugin holding
// the deployment's secrets running inside a grant that covers every other shared-tier bundle root
// (§9: co-tenants are not isolated from each other), and a typo'd plugin name silently falling back
// to the default set means an operator who asked for one specific plugin gets a different set than
// the one they asked for, with no error and no log line.
//
// WHAT IS DELIBERATELY NOT HERE. The DEFAULT set's membership — that is asserted by name in
// test_sandbox_shutdown_ordering.js against a real boot, which is the right place for it, and
// restating it here would be a second copy to drift. This suite is about the RULES.
//
// BINDS NOTHING, SPAWNS NOTHING. It sets an environment variable, calls a pure function, and puts
// the variable back.

const assert = require('node:assert/strict');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');

const tier = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'plugins', 'plugin-tier.js'));
const { SHARED_TIER_PLUGINS } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'));

const TIER_ENV_VAR = 'MCPOD_SANDBOX_TIER';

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

/**
 * Ask the question with one value of the variable, and put the environment back.
 *
 * The cache reset is REQUIRED, not hygiene: `routedPluginNames()` memoises on the raw value, and
 * this suite is exactly the caller its doc comment describes as legitimate.
 */
function withTier(value, fn) {
  const saved = process.env[TIER_ENV_VAR];
  if (value === undefined) delete process.env[TIER_ENV_VAR];
  else process.env[TIER_ENV_VAR] = value;
  tier.resetRoutedPluginNamesCache();
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[TIER_ENV_VAR];
    else process.env[TIER_ENV_VAR] = saved;
    tier.resetRoutedPluginNamesCache();
  }
}

/** A synthetic manifest. Nothing here names a real host, address, credential or plugin author. */
function manifestNamed(name) {
  return { name, version: '1.0.0', entry: 'dist/index.js' };
}

function main() {
  console.log('test_sandbox_tier_resolution: the refusals the documents promise, measured');

  // -----------------------------------------------------------------------------------------------
  // 1. THE REFUSAL SET IS REFUSED BY CODE.
  // -----------------------------------------------------------------------------------------------
  check('credentials and proxmox are the refusal set, and they are shared-tier plugins', () => {
    // Read from the accessor rather than restated, which is what the accessor exists for. The
    // second assertion is what stops the first being vacuous: a refusal set naming plugins that are
    // not in the tier would refuse nothing.
    assert.deepEqual([...tier.dataDirBlockedPluginNames()].sort(), ['credentials', 'proxmox']);
    for (const name of tier.dataDirBlockedPluginNames()) {
      assert.ok(
        SHARED_TIER_PLUGINS.includes(name),
        `${name} is on the refusal list but is not a shared-tier plugin, so the refusal refuses nothing`,
      );
    }
  });

  for (const blocked of ['credentials', 'proxmox']) {
    check(`naming ${blocked} explicitly is REFUSED BY CODE, with the reason`, () => {
      withTier(blocked, () => {
        assert.throws(
          () => tier.routedPluginNames(),
          (error) => {
            assert.equal(error.name, 'SandboxTierUnsupportedError', `threw ${error.name}: ${error.message}`);
            assert.match(error.message, new RegExp(blocked), 'the refusal must name the plugin it refused');
            // THE REASON, not a token both reasons share. `$DATA_DIR` appears in the current
            // refusal AND in the one it replaced ("issues no write path"), so matching it proves
            // only that the sentence mentions a directory. Pin the two facts the code actually
            // gives — one heap with no co-tenant isolation, and MCP_CREDS_KEY withheld — because
            // those are what a maintainer would have to change the DESIGN to make false. The
            // docs were wrong about this for a month while a matching assertion stayed green.
            assert.match(
              error.message,
              /co-tenant isolation|ONE process/,
              'the refusal must give co-tenancy as the reason, not merely mention $DATA_DIR',
            );
            assert.match(
              error.message,
              /MCP_CREDS_KEY/,
              'the refusal must name the withheld key as the second, independent blocker',
            );
            assert.doesNotMatch(
              error.message,
              /issues no write path|no write grant/,
              'the refusal must NOT give the write grant as the reason — plugin-tier.ts:43-56 disavows it',
            );
            return true;
          },
        );
      });
    });
  }

  check('=all honours the shorthand MINUS the refusal set, rather than refusing outright', () => {
    // The deliberate asymmetry, and it is worth pinning both halves: an explicit naming is an
    // error because the operator asked for something specific and must be told they cannot have it,
    // while `all` is a shorthand and is narrowed. A future change that made `all` throw, or that
    // let it through the blocked plugins, breaks a documented posture either way.
    withTier('all', () => {
      const routed = tier.routedPluginNames();
      for (const blocked of tier.dataDirBlockedPluginNames()) {
        assert.ok(!routed.includes(blocked), `MCPOD_SANDBOX_TIER=all routed ${blocked}, which cannot work`);
      }
      assert.deepEqual(
        [...routed].sort(),
        SHARED_TIER_PLUGINS.filter((name) => !tier.dataDirBlockedPluginNames().includes(name)).sort(),
        'all must mean every shared-tier plugin that is not refused, and nothing else',
      );
    });
  });

  // -----------------------------------------------------------------------------------------------
  // 2. AN ILLEGAL NAME IS REFUSED, NOT SILENTLY IGNORED.
  // -----------------------------------------------------------------------------------------------
  check('an unknown plugin name throws rather than falling back to the default set', () => {
    withTier('sbx_no_such_plugin', () => {
      assert.throws(
        () => tier.routedPluginNames(),
        (error) => {
          assert.equal(error.name, 'SandboxTierUnsupportedError');
          assert.match(error.message, /sbx_no_such_plugin/, 'the refusal must name what it refused');
          // The legal set, so an operator can fix it from the message alone.
          for (const name of SHARED_TIER_PLUGINS) {
            assert.match(error.message, new RegExp(name), `the refusal must name the legal option ${name}`);
          }
          return true;
        },
      );
    });
  });

  check('the refusal is not memoised, so asking twice does not swallow it', () => {
    // The failure this pins is specific: a memo keyed on the raw value that cached a THROW as an
    // answer would refuse once and then quietly return whatever was cached before it.
    withTier('sbx_no_such_plugin', () => {
      assert.throws(() => tier.routedPluginNames(), /SandboxTierUnsupported|sbx_no_such_plugin/);
      assert.throws(() => tier.routedPluginNames(), /SandboxTierUnsupported|sbx_no_such_plugin/);
    });
  });

  check('a legal explicit subset is honoured exactly, and is not widened to the default', () => {
    const legal = SHARED_TIER_PLUGINS.find((name) => !tier.dataDirBlockedPluginNames().includes(name));
    assert.ok(legal, 'there is no routable shared-tier plugin at all');
    withTier(` ${legal} , `, () => {
      // Spaces and a trailing comma on purpose: an operator writes a list, not a token.
      assert.deepEqual([...tier.routedPluginNames()], [legal]);
    });
  });

  // -----------------------------------------------------------------------------------------------
  // 3. `off` DISABLES ROUTING — RULE 1, AND THE ONE AN OPERATOR REACHES FOR IN AN INCIDENT.
  // -----------------------------------------------------------------------------------------------
  check('MCPOD_SANDBOX_TIER=off routes nothing, and rule 1 demotes even a default-routed plugin', () => {
    const routedByDefault = tier.defaultRoutedPluginNames()[0];
    assert.ok(routedByDefault, 'the default set is empty, so this check would prove nothing');
    withTier('off', () => {
      assert.deepEqual([...tier.routedPluginNames()], []);
      const decision = tier.resolvePluginTier({
        manifest: manifestNamed(routedByDefault),
        isBuiltin: true,
        rootDir: '/synthetic/plugins/src/' + routedByDefault,
        builtinRootFor: () => '/synthetic/plugins/src/' + routedByDefault,
        // Everything else about this input says "route me"; only the variable says otherwise.
      });
      assert.equal(decision.tier, 'host', 'off must demote a plugin the default routes');
      assert.match(decision.reason, /MCPOD_SANDBOX_TIER/, 'the reason must name what turned routing off');
    });
  });

  // -----------------------------------------------------------------------------------------------
  // 4. RULES 4 AND 5 — the two that keep a routed decision honest about WHICH DIRECTORY.
  // -----------------------------------------------------------------------------------------------
  check('rule 4: an installed (non-builtin) bundle is never routed, even under its own name', () => {
    const routedByDefault = tier.defaultRoutedPluginNames()[0];
    withTier(undefined, () => {
      const decision = tier.resolvePluginTier({
        manifest: manifestNamed(routedByDefault),
        isBuiltin: false,
        rootDir: '/synthetic/installed/' + routedByDefault,
        builtinRootFor: () => '/synthetic/plugins/src/' + routedByDefault,
      });
      assert.equal(decision.tier, 'host');
      assert.match(decision.reason, /installed bundles/);
    });
  });

  check('rule 5: a root that is not the root the GRANT was computed from is demoted', () => {
    // The EACCES fix as a rule. The grant is computed with `findBuiltinPluginRoot`; sending the
    // child any other directory for the same name produces an ERR_ACCESS_DENIED on
    // `mcp-plugin.json` that reads like a sandbox bug rather than the mismatch it is.
    const routedByDefault = tier.defaultRoutedPluginNames()[0];
    withTier(undefined, () => {
      const mismatched = tier.resolvePluginTier({
        manifest: manifestNamed(routedByDefault),
        isBuiltin: true,
        rootDir: '/synthetic/extracted/' + routedByDefault,
        builtinRootFor: () => '/synthetic/plugins/src/' + routedByDefault,
      });
      assert.equal(mismatched.tier, 'host', 'a root outside the granted tree must not be routed');
      assert.match(mismatched.reason, /outside the granted builtin tree/);

      const missing = tier.resolvePluginTier({
        manifest: manifestNamed(routedByDefault),
        isBuiltin: true,
        rootDir: '/synthetic/plugins/src/' + routedByDefault,
        builtinRootFor: () => null,
      });
      assert.equal(missing.tier, 'host', 'a name with no granted root must not be routed');

      // The positive control. Without it every assertion above could pass because resolvePluginTier
      // never routes anything at all.
      const routed = tier.resolvePluginTier({
        manifest: manifestNamed(routedByDefault),
        isBuiltin: true,
        rootDir: '/synthetic/plugins/src/' + routedByDefault,
        builtinRootFor: () => '/synthetic/plugins/src/' + routedByDefault,
      });
      assert.equal(routed.tier, 'shared-sandbox', 'nothing routes at all, so the demotions prove nothing');
    });
  });

  check('rule 2: a plugin outside the shared tier is never routed, whatever the variable says', () => {
    withTier('all', () => {
      const decision = tier.resolvePluginTier({
        manifest: manifestNamed('registry-tools'),
        isBuiltin: true,
        rootDir: '/synthetic/plugins/src/registry-tools',
        builtinRootFor: () => '/synthetic/plugins/src/registry-tools',
      });
      assert.equal(decision.tier, 'host');
      assert.match(decision.reason, /not in the shared tier/);
    });
  });

  if (failures > 0) {
    console.error(`FAIL test_sandbox_tier_resolution (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_sandbox_tier_resolution (the refusal set, the illegal name, and off — all measured)');
}

main();
