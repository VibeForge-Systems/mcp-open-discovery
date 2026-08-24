'use strict';

// THE UNION GRANT, AND THE ONE PART OF IT THE DESIGN DID NOT COUNT.
//
// docs/PLUGIN_SANDBOX_DESIGN.md §4.2 rests on a fact about Node: a running process's permissions
// cannot be widened. Everything the sandbox will ever read has to be decided before spawn, which
// makes the grant computation a security-posture decision expressed as data — exactly the kind of
// thing that drifts silently, because a grant that is too WIDE breaks nothing.
//
// FOUR PROPERTIES, in the order they matter:
//
//   1. THE TIER IS FIVE, and it is the five the measurement says. testing/test_bundle_self_
//      containment.js records which bundles need nothing but their own directory; §7 decision A
//      then holds `marketplace` and `registry-tools` back in the host because they take live host
//      object references. This suite derives the expected tier from that recorded measurement
//      rather than restating it, so flipping a plugin's category there fails HERE too.
//   2. THE GRANT IS NOT WIDER THAN THE CLAIM. openapi-bridge's derived reads are exact FILES, never
//      the containing directory — the whole reason deriveRequiredFsReads exists. The two host-held
//      plugins are not granted at all.
//   3. A CONFIG CHANGE IS A RESTART, NOT AN AMENDMENT (§4.2). The fingerprint is what the supervisor
//      keys that off, so it must move when the derived set moves and hold still when it does not.
//   4. THE CHILD CANNOT BOOT ON THE GRANT SET THE DESIGN DESCRIBES. This is the finding: §4.2 says
//      "one --allow-fs-read per plugin bundle directory" and that child dies before it reads a
//      manifest, because the sandbox host is a file in the host's own build that requires the MCP
//      SDK out of node_modules. Asserted by SPAWNING it, because a claim about the permission model
//      that is not made against the permission model is a claim about a comment.
//
// BINDS NOTHING. One short-lived subprocess that is expected to die immediately. No port, no
// broker, no network, no writes outside a temp directory.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const CHILD_ENTRY = path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'child-host.js');

const { SHARED_TIER_PLUGINS, buildNodeArgs, computeSharedTierGrants, fingerprintOf } = require(
  path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'),
);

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

/** Run the grant computation with OPENAPI_BRIDGE_CONFIG set to exactly this, then put it back. */
function withBridgeConfig(config, fn) {
  const previous = process.env.OPENAPI_BRIDGE_CONFIG;
  if (config === undefined) {
    delete process.env.OPENAPI_BRIDGE_CONFIG;
  } else {
    process.env.OPENAPI_BRIDGE_CONFIG = JSON.stringify(config);
  }
  try {
    return fn();
  } finally {
    if (previous === undefined) {
      delete process.env.OPENAPI_BRIDGE_CONFIG;
    } else {
      process.env.OPENAPI_BRIDGE_CONFIG = previous;
    }
  }
}

/** The self-contained set as the self-containment suite RECORDS it, read rather than restated. */
function recordedSelfContained() {
  const source = fs.readFileSync(path.join(__dirname, 'test_bundle_self_containment.js'), 'utf8');
  const block = source.slice(
    source.indexOf('const EXPECTED = {'),
    source.indexOf('};', source.indexOf('const EXPECTED')),
  );
  const names = [];
  for (const match of block.matchAll(/'?([a-z-]+)'?\s*:\s*'self-contained'/g)) {
    names.push(match[1]);
  }
  return names.sort();
}

function main() {
  check('the shared tier is the measured self-contained set minus the two the host keeps', () => {
    // §7 decision A. marketplace and registry-tools receive pluginManager and pluginDb BY
    // REFERENCE; a live object reference cannot cross a process boundary, and proxying
    // install/activate into a sandbox would let a contained plugin escape by installing an
    // uncontained one. They are self-contained on the filesystem measurement and STILL not in the
    // tier, which is why the tier cannot simply be read off that measurement.
    const selfContained = recordedSelfContained();
    assert.ok(selfContained.length > 0, 'failed to read EXPECTED out of test_bundle_self_containment.js');
    const hostHeld = ['marketplace', 'registry-tools'];
    assert.deepEqual(
      [...SHARED_TIER_PLUGINS].sort(),
      selfContained.filter((name) => !hostHeld.includes(name)),
      'the shared tier no longer matches (measured self-contained set) minus (the two host-held plugins) — ' +
        'one of the two has to move, deliberately',
    );
    assert.equal(SHARED_TIER_PLUGINS.length, 5, 'the design is sized on FIVE plugins in the shared tier');
  });

  check('every shared-tier plugin is granted its own bundle ROOT, as a subtree', () => {
    const grants = withBridgeConfig(undefined, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));
    assert.deepEqual(grants.missingPlugins, [], 'a shared-tier plugin has no bundle on disk');
    for (const name of SHARED_TIER_PLUGINS) {
      const expected = path.join(REPO_ROOT, 'plugins', 'src', name, '*');
      assert.ok(
        grants.pluginPaths.includes(expected),
        `${name} is not granted ${expected}; saw ${JSON.stringify(grants.pluginPaths)}`,
      );
    }
    // The ROOT and not <root>/dist: the child reads mcp-plugin.json at the root before it resolves
    // the entry, so a dist-only grant refuses activation at the manifest read.
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'plugins', 'src', 'proxmox', 'mcp-plugin.json')));
  });

  check('the two host-held plugins are granted nothing at all', () => {
    const grants = withBridgeConfig(undefined, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));
    for (const name of ['marketplace', 'registry-tools']) {
      const leaked = grants.readPaths.filter((granted) => granted.includes(`${path.sep}${name}${path.sep}`));
      assert.deepEqual(leaked, [], `${name} stays in the host, so the sandbox must not be granted its directory`);
    }
  });

  check('a url-only bridge config adds no filesystem grant', () => {
    const grants = withBridgeConfig({ specs: [{ apiId: 'a', url: 'https://example.invalid/openapi.json' }] }, () =>
      computeSharedTierGrants({ repoRoot: REPO_ROOT }),
    );
    assert.deepEqual(grants.derivedPaths, [], 'a url spec reads nothing from disk, so it earns no read');
  });

  check('a file spec is granted as that exact FILE, never its directory', () => {
    // The over-granting case deriveRequiredFsReads exists to prevent. A directory grant here would
    // cover every future spec the operator drops beside it, which is the authority nobody asked for.
    const specFile = path.join(REPO_ROOT, 'plugins', 'src', 'openapi-bridge', 'mcp-plugin.json');
    const grants = withBridgeConfig({ specs: [{ apiId: 'a', file: specFile }] }, () =>
      computeSharedTierGrants({ repoRoot: REPO_ROOT }),
    );
    assert.deepEqual(grants.derivedPaths, [specFile]);
    assert.ok(!grants.derivedPaths.some((granted) => granted.endsWith('*')), 'a derived grant must not be a subtree');
  });

  check('changing the bridge config moves the fingerprint, and re-reading it does not', () => {
    // §4.2's restart trigger. The supervisor compares this value; if it did not move, a sandbox
    // running on the OLD grant would keep serving and openapi-bridge would be refused the read it
    // has started needing — a permission failure that looks like a sandbox bug.
    const configA = { specs: [{ apiId: 'a', file: '/srv/specs/a.json' }] };
    const configB = { specs: [{ apiId: 'a', file: '/srv/specs/b.json' }] };
    const first = withBridgeConfig(configA, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));
    const again = withBridgeConfig(configA, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));
    const changed = withBridgeConfig(configB, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));
    assert.equal(first.fingerprint, again.fingerprint, 'an unchanged config must not provoke a restart');
    assert.notEqual(first.fingerprint, changed.fingerprint, 'a config change MUST be visible as a new grant set');
    assert.ok(!changed.readPaths.includes('/srv/specs/a.json'), 'the old grant must be dropped, not accumulated');
  });

  check('the fingerprint is over the SET, not the order it was assembled in', () => {
    assert.equal(fingerprintOf(['/b', '/a']), fingerprintOf(['/a', '/b']));
    assert.notEqual(fingerprintOf(['/a']), fingerprintOf(['/a', '/b']));
  });

  check('each granted path gets its own flag, so a comma in a path cannot split it', () => {
    // Node accepts a comma-separated list. A spec file at /srv/a,b.json joined into one flag becomes
    // two grants for two paths that do not exist, and the plugin is refused a read it was granted.
    const args = buildNodeArgs(['/srv/a,b.json', '/srv/plain']);
    assert.deepEqual(args, ['--permission', '--allow-fs-read=/srv/a,b.json', '--allow-fs-read=/srv/plain']);
  });

  check('the child gets the host build and node_modules, named as their own component', () => {
    // NOT a tidy-up of §4.2 — a correction to it. See the next check for the measurement.
    const grants = withBridgeConfig(undefined, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));
    assert.ok(
      grants.runtimePaths.some((granted) => granted.includes(`${path.sep}dist-ts${path.sep}`)),
      'the sandbox host is a file in the host build; without it the child cannot load itself',
    );
    assert.ok(
      grants.runtimePaths.some((granted) => granted.includes(`${path.sep}node_modules${path.sep}`)),
      'the child requires the MCP SDK out of node_modules',
    );
    // Symlinked node_modules (a git worktree, a container bind mount) resolves elsewhere, and the
    // permission model checks the path the syscall opens. Both forms are granted or the child dies
    // on one or the other.
    const realNodeModules = fs.realpathSync(path.join(REPO_ROOT, 'node_modules'));
    assert.ok(
      grants.runtimePaths.includes(path.join(realNodeModules, '*')),
      'the RESOLVED node_modules path must be granted; the permission model checks real paths',
    );
  });

  check('the grant set §4.2 describes cannot boot the child — measured, not asserted from a comment', () => {
    if (!fs.existsSync(CHILD_ENTRY)) {
      throw new Error(`${CHILD_ENTRY} is missing. Run npm run build:ts.`);
    }
    const grants = withBridgeConfig(undefined, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));

    // Exactly what §4.2 specifies and nothing else: --permission plus one read per bundle directory.
    const designOnly = spawnSync(process.execPath, [...buildNodeArgs(grants.pluginPaths), CHILD_ENTRY], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    });
    const output = `${designOnly.stdout ?? ''}${designOnly.stderr ?? ''}`;
    assert.match(
      output,
      /ERR_ACCESS_DENIED/,
      'the plugin-directories-only grant is supposed to be refused a read before any plugin is named; ' +
        `it was not. Output: ${output.slice(0, 300)}`,
    );
    assert.notEqual(designOnly.status, 0, 'the child must not survive on the plugin-directories-only grant');

    // And the computed set, which adds the runtime component, boots and then leaves when its stdin
    // closes — the pipe closing is the signal in both directions (§4.3).
    const full = spawnSync(process.execPath, [...grants.nodeArgs, CHILD_ENTRY], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000,
    });
    assert.equal(
      full.status,
      0,
      `the computed grant set must boot the child. stderr: ${String(full.stderr ?? '').slice(0, 400)}`,
    );
    assert.doesNotMatch(String(full.stderr ?? ''), /ERR_ACCESS_DENIED/);
  });

  // -----------------------------------------------------------------------------------------------
  // 5. A SYMLINK CHAIN LONGER THAN ONE LINK. The grant must name every form, not just the two ends.
  //
  // THE DEFECT THIS PINS. addPath used to emit the literal path and `realpathSync` of it, which the
  // design doc described as "both forms". That is sufficient for exactly ONE link. Give a
  // deployment `node_modules -> nm_a -> nm_b -> <real>` and the MIDDLE form is granted by neither
  // end — and the middle form is what the CJS resolver's realpathSync stats inside
  // toRealPath/Module._resolveFilename, so the child dies with ERR_ACCESS_DENIED before it can
  // speak. Since the shipped default routes, that is a server that will not boot at all.
  //
  // ASSERTED BY SPAWNING, for the same reason check 4 is: a claim about the permission model that
  // is not made against the permission model is a claim about a comment. The negative control in
  // the same check is what makes it non-vacuous — the two-ends grant the old code produced is
  // built by hand here and REFUSED, so this cannot pass by the chain not mattering.
  check('a node_modules reached through three symlinks is granted at every hop, and loads', () => {
    const chainRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mcpod-chain-'));
    try {
      // Named `node_modules` because that is the path computeSharedTierGrants actually emits, and
      // the deployment shape that provoked this is a symlinked node_modules.
      const real = path.join(chainRoot, 'nm_real');
      fs.mkdirSync(real, { recursive: true });
      // Synthetic module. Nothing here names a host, address or credential.
      fs.writeFileSync(path.join(real, 'probe.js'), "module.exports = 'chain-ok';\n", 'utf8');
      fs.symlinkSync(real, path.join(chainRoot, 'nm_b'));
      fs.symlinkSync(path.join(chainRoot, 'nm_b'), path.join(chainRoot, 'nm_a'));
      fs.symlinkSync(path.join(chainRoot, 'nm_a'), path.join(chainRoot, 'node_modules'));
      const entry = path.join(chainRoot, 'node_modules', 'probe.js');
      const script = `process.stdout.write(require(${JSON.stringify(entry)}));`;

      // What the OLD code granted: the literal path and its realpath, and nothing between.
      const twoEnds = spawnSync(
        process.execPath,
        [
          '--permission',
          `--allow-fs-read=${path.join(chainRoot, 'node_modules', '*')}`,
          `--allow-fs-read=${path.join(real, '*')}`,
          '-e',
          script,
        ],
        { encoding: 'utf8', timeout: 30000 },
      );
      assert.match(
        `${twoEnds.stdout ?? ''}${twoEnds.stderr ?? ''}`,
        /ERR_ACCESS_DENIED|Access to this API has been restricted/,
        'the two-ends grant is supposed to be refused on a three-link chain; if this stops being ' +
          'true the check below proves nothing',
      );

      // What computeSharedTierGrants must now produce for the same path.
      const grants = withBridgeConfig(undefined, () =>
        computeSharedTierGrants({ repoRoot: chainRoot, plugins: [], resolvePluginRoot: () => null }),
      );
      const forChain = grants.readPaths.filter((entry) => entry.startsWith(chainRoot));
      for (const hop of ['node_modules', 'nm_a', 'nm_b', 'nm_real']) {
        assert.ok(
          forChain.includes(path.join(chainRoot, hop, '*')),
          `the grant set names no form for the '${hop}' hop; it has ${JSON.stringify(forChain)}`,
        );
      }

      const everyHop = spawnSync(
        process.execPath,
        ['--permission', ...forChain.map((entry) => `--allow-fs-read=${entry}`), '-e', script],
        { encoding: 'utf8', timeout: 30000 },
      );
      assert.equal(
        everyHop.stdout,
        'chain-ok',
        `the every-hop grant must load through the chain. stderr: ${String(everyHop.stderr ?? '').slice(0, 400)}`,
      );
    } finally {
      fs.rmSync(chainRoot, { recursive: true, force: true });
    }
  });

  if (failures > 0) {
    console.error(`FAIL test_sandbox_grants (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_sandbox_grants (five plugins, exact file grants, and a grant set that actually boots)');
}

main();
