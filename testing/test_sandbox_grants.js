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
//   4. THE CHILD CANNOT BOOT ON THE GRANT SET THE DESIGN DESCRIBES. This is the finding: the
//      archived design's §4.2 (docs/archive/PLUGIN_SANDBOX_DESIGN_2026-11.md) says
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

const { CHILD_RUNTIME_PACKAGES, SHARED_TIER_PLUGINS, buildNodeArgs, computeSharedTierGrants, fingerprintOf } = require(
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

/**
 * Spawn a child under EXACTLY the production argv and report what it can actually read.
 *
 * Returns { name: 'READ' | <errno code> } per target. Uses `-e` so the harness itself needs no
 * grant of its own — the same trick test_bundle_self_containment.js uses.
 */
function probeReachability(readPaths, targets) {
  const script = [
    'const fs = require("fs");',
    'const out = {};',
    `for (const [k, p] of ${JSON.stringify(Object.entries(targets))}) {`,
    '  try { fs.readFileSync(p); out[k] = "READ"; }',
    '  catch (e) { out[k] = e.code || String(e.message); }',
    '}',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');
  const result = spawnSync(process.execPath, [...buildNodeArgs(readPaths), '-e', script], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (!result.stdout) {
    throw new Error(
      `reachability probe produced no output (status ${result.status}): ${(result.stderr || '').slice(0, 400)}`,
    );
  }
  return JSON.parse(result.stdout);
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

  check('no host-held plugin directory is NAMED in the grant set', () => {
    const grants = withBridgeConfig(undefined, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));
    for (const name of ['marketplace', 'registry-tools']) {
      const leaked = grants.readPaths.filter((granted) => granted.includes(`${path.sep}${name}${path.sep}`));
      assert.deepEqual(leaked, [], `${name} stays in the host, so the sandbox must not be granted its directory`);
    }
  });

  // THE CHECK ABOVE IS NOT THE CHECK BELOW, and for eight months only the one above existed.
  //
  // It filters the grant STRINGS for a plugin's name and passes when none contains it. That was
  // true and it was worthless: the grant set named `dist-ts/*`, and dist-ts holds a second compiled
  // copy of all eleven builtins, so both host-held plugins were readable through a grant that never
  // spells their name. A grant is not what it says, it is what it REACHES, and the only way to
  // measure reach is to spawn a child under the real argv and try.
  //
  // The control row is load-bearing. A probe with a wrong path denies everything and passes
  // vacuously, which is the same defect shape as a count computed from its own collection.
  check('and no host-held plugin is REACHABLE under the grant set', () => {
    const grants = withBridgeConfig(undefined, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));
    const targets = {
      control_child_host: CHILD_ENTRY,
      compiled_marketplace: path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', 'marketplace', 'src', 'index.js'),
      compiled_registry_tools: path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', 'registry-tools', 'src', 'index.js'),
      compiled_credentials_crypto: path.join(
        REPO_ROOT,
        'dist-ts',
        'plugins',
        'src',
        'credentials',
        'src',
        'creds-crypto.js',
      ),
      source_marketplace: path.join(REPO_ROOT, 'plugins', 'src', 'marketplace', 'mcp-plugin.json'),
    };
    for (const [name, target] of Object.entries(targets)) {
      assert.ok(fs.existsSync(target), `${name} fixture is missing at ${target}; the probe would pass vacuously`);
    }
    const reach = probeReachability(grants.readPaths, targets);

    assert.equal(
      reach.control_child_host,
      'READ',
      'the control failed: the child cannot read its own entry point, so every DENY below is meaningless',
    );
    for (const name of Object.keys(targets)) {
      if (name === 'control_child_host') continue;
      assert.equal(
        reach[name],
        'ERR_ACCESS_DENIED',
        `${name} is reachable from inside the sandbox (got ${reach[name]}); the grant reaches further than it names`,
      );
    }
  });

  // AND THE SAME QUESTION, ASKED OF node_modules. The grant used to be `node_modules/*`: 263
  // installed packages, 82 MB, 7,295 files, all of it readable by every tenant of the shared tier.
  // It is now nine named packages, because nine is what the child's import graph contains — measured
  // by spawning the shipped child with a require.cache probe and driving activation of all five tier
  // bundles, every tool, every prompt and the refusal paths (test_sandbox_runtime_packages.js keeps
  // re-taking that measurement). What is asserted HERE is the consequence: the packages it does not
  // need are refused to a child holding the real argv.
  //
  // TWO CONTROL ROWS, and they carry the check. A probe with a wrong path denies everything and
  // passes vacuously; `control_zod` is a package the child DOES need and `control_child_host` is its
  // own entry, so a grant set that had collapsed to nothing fails here before any DENY row can be
  // mistaken for a boundary. The other half of the control — that the child still BOOTS and still
  // activates prompts and openapi-bridge on this grant — is a live child in
  // test_sandbox_runtime_packages.js, because a `-e` probe cannot show that.
  check('a package the child does not need is refused, and one it does need is not', () => {
    const grants = withBridgeConfig(undefined, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));
    const nodeModules = path.join(REPO_ROOT, 'node_modules');
    const targets = {
      control_child_host: CHILD_ENTRY,
      control_zod: path.join(nodeModules, 'zod', 'package.json'),
      control_sdk: path.join(nodeModules, '@modelcontextprotocol', 'sdk', 'package.json'),
      // The four the static reading found named in the granted `dist-ts/src` tree but never loaded
      // by the child. They are installed, they are real, and the sandbox has no business reading
      // them: better-sqlite3 is a NATIVE addon, axios and express are the host's outbound and
      // inbound HTTP stacks, amqplib is the broker transport.
      denied_better_sqlite3: path.join(nodeModules, 'better-sqlite3', 'package.json'),
      denied_axios: path.join(nodeModules, 'axios', 'package.json'),
      denied_express: path.join(nodeModules, 'express', 'package.json'),
      denied_amqplib: path.join(nodeModules, 'amqplib', 'package.json'),
      // And the repository's own package.json, which sits directly beside node_modules and named
      // nothing in the old grant either — but is worth a row, because it is the file a tenant would
      // read to learn what else is installed.
      denied_host_package_json: path.join(REPO_ROOT, 'package.json'),
    };
    for (const [name, target] of Object.entries(targets)) {
      assert.ok(fs.existsSync(target), `${name} fixture is missing at ${target}; the probe would pass vacuously`);
    }
    const reach = probeReachability(grants.readPaths, targets);

    for (const name of ['control_child_host', 'control_zod', 'control_sdk']) {
      assert.equal(
        reach[name],
        'READ',
        `the control failed: ${name} is unreadable, so every DENY below is meaningless (got ${reach[name]})`,
      );
    }
    for (const name of Object.keys(targets)) {
      if (name.startsWith('control_')) continue;
      assert.equal(
        reach[name],
        'ERR_ACCESS_DENIED',
        `${name} is reachable from inside the sandbox (got ${reach[name]}); the node_modules grant is ` +
          'wider than the nine packages the child was measured to load',
      );
    }
  });

  check('the runtime grant names the nine packages and no tenth', () => {
    // The STRING half of the property above — cheap, and the one that says WHICH package leaked when
    // the reachability row goes red. Asserted against the constant, whose own second statement lives
    // in test_sandbox_runtime_packages.js so neither file can shrink alone.
    const grants = withBridgeConfig(undefined, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));
    const nodeModules = path.join(REPO_ROOT, 'node_modules');
    const expected = CHILD_RUNTIME_PACKAGES.map((name) => path.join(nodeModules, ...name.split('/'), '*')).sort();
    const actual = grants.runtimePaths.filter((granted) => granted.startsWith(nodeModules + path.sep)).sort();
    assert.deepEqual(
      actual,
      expected,
      'the node_modules component of the runtime grant is not exactly the nine measured packages',
    );
    assert.ok(
      !grants.readPaths.includes(path.join(nodeModules, '*')),
      'the whole-tree node_modules grant is back; 263 packages are readable by every tenant again',
    );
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
    // NOT a tidy-up of the archived design's §4.2 — a correction to it, which the live page records
    // as §4.2a. See the next check for the measurement.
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
    // permission model checks the path the syscall opens. Every form is granted or the child dies on
    // one or another of them — now per PACKAGE rather than over the whole tree, so the assertion is
    // that the RESOLVED spelling of a package the child genuinely loads is named.
    const realNodeModules = fs.realpathSync(path.join(REPO_ROOT, 'node_modules'));
    assert.ok(
      grants.runtimePaths.includes(path.join(realNodeModules, 'zod', '*')),
      'the RESOLVED path of a runtime package must be granted; the permission model checks real paths',
    );
  });

  check('the grant set §4.2 describes cannot boot the child — measured, not asserted from a comment', () => {
    if (!fs.existsSync(CHILD_ENTRY)) {
      throw new Error(`${CHILD_ENTRY} is missing. Run npm run build:ts.`);
    }
    const grants = withBridgeConfig(undefined, () => computeSharedTierGrants({ repoRoot: REPO_ROOT }));

    // Exactly what the archived design's §4.2 specifies and nothing else: --permission plus one read
    // per bundle directory.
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
  // is not made against the permission model is a claim about a comment. TWO negative controls in
  // the same check are what make it non-vacuous, and they pin two different defects:
  //
  //   (a) the two-ends grant the OLD addPath produced — the outer and inner hops, nothing between.
  //   (b) the per-package grant with NO alias subtree, which is what the node_modules narrowing
  //       would have produced if it had stopped at "one grant per package". Measured: refused, with
  //       `resource: <chainRoot>/node_modules`, because `toRealPath` stats every prefix of the path
  //       it is resolving and a grant BENEATH a link never names the link.
  //
  // THE FIXTURE IS A PACKAGE, resolved BY NAME, because that is what the child does. The grant is
  // now per-package, so a bare `probe.js` sitting loose in the chain would exercise a shape nothing
  // in production has.
  check('a node_modules reached through three symlinks is granted at every hop, and loads', () => {
    const chainRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mcpod-chain-'));
    try {
      // Named `node_modules` because that is the path computeSharedTierGrants actually emits, and
      // the deployment shape that provoked this is a symlinked node_modules. `zod` because the grant
      // names packages now, and zod is one the child genuinely loads.
      const real = path.join(chainRoot, 'nm_real');
      fs.mkdirSync(path.join(real, 'zod'), { recursive: true });
      // Synthetic modules. Nothing here names a host, address or credential.
      fs.writeFileSync(
        path.join(real, 'zod', 'package.json'),
        JSON.stringify({ name: 'zod', main: 'index.js' }),
        'utf8',
      );
      fs.writeFileSync(path.join(real, 'zod', 'index.js'), "module.exports = 'chain-ok';\n", 'utf8');
      // A package NOT in CHILD_RUNTIME_PACKAGES, so the narrowing has something to refuse.
      fs.mkdirSync(path.join(real, 'better-sqlite3'), { recursive: true });
      fs.writeFileSync(path.join(real, 'better-sqlite3', 'package.json'), '{"name":"better-sqlite3"}', 'utf8');
      fs.symlinkSync(real, path.join(chainRoot, 'nm_b'));
      fs.symlinkSync(path.join(chainRoot, 'nm_b'), path.join(chainRoot, 'nm_a'));
      fs.symlinkSync(path.join(chainRoot, 'nm_a'), path.join(chainRoot, 'node_modules'));

      // A consumer that resolves `zod` BY NAME by walking up to node_modules, exactly as a plugin
      // bundle's dist/index.js does. Its own path is implicitly readable; nothing it requires is.
      const consumer = path.join(chainRoot, 'bundle');
      fs.mkdirSync(consumer);
      fs.writeFileSync(path.join(consumer, 'index.js'), "process.stdout.write(require('zod'));\n", 'utf8');
      const entry = path.join(consumer, 'index.js');

      const refused = /ERR_ACCESS_DENIED|Access to this API has been restricted/;

      // (a) What the OLD addPath granted: the literal path and its realpath, and nothing between.
      const twoEnds = spawnSync(
        process.execPath,
        [
          '--permission',
          `--allow-fs-read=${path.join(chainRoot, 'node_modules', '*')}`,
          `--allow-fs-read=${path.join(real, '*')}`,
          entry,
        ],
        { encoding: 'utf8', timeout: 30000 },
      );
      assert.match(
        `${twoEnds.stdout ?? ''}${twoEnds.stderr ?? ''}`,
        refused,
        'the two-ends grant is supposed to be refused on a three-link chain; if this stops being ' +
          'true the check below proves nothing',
      );

      // (b) Per-package at every hop and NOT ONE alias subtree — the narrowing without its fallback.
      const perPackageOnly = spawnSync(
        process.execPath,
        [
          '--permission',
          ...['node_modules', 'nm_a', 'nm_b', 'nm_real'].map(
            (hop) => `--allow-fs-read=${path.join(chainRoot, hop, 'zod', '*')}`,
          ),
          entry,
        ],
        { encoding: 'utf8', timeout: 30000 },
      );
      assert.match(
        `${perPackageOnly.stdout ?? ''}${perPackageOnly.stderr ?? ''}`,
        refused,
        'a per-package grant with no alias subtree is supposed to be refused at the link itself; if ' +
          'Node has stopped stating every prefix, addRuntimePackages can drop its fallback and the ' +
          'narrowing becomes total — read the fifth symlink row in grants.ts before weakening this',
      );

      // What computeSharedTierGrants must now produce for the same path.
      const grants = withBridgeConfig(undefined, () =>
        computeSharedTierGrants({ repoRoot: chainRoot, plugins: [], resolvePluginRoot: () => null }),
      );
      const forChain = grants.readPaths.filter((entry) => entry.startsWith(chainRoot));
      for (const hop of ['node_modules', 'nm_a', 'nm_b', 'nm_real']) {
        assert.ok(
          forChain.includes(path.join(chainRoot, hop, 'zod', '*')),
          `the grant set names no package form for the '${hop}' hop; it has ${JSON.stringify(forChain)}`,
        );
      }
      // THE SPAWN COMES BEFORE THE BOOKKEEPING, because "the child does not load" is the failure a
      // reader needs named first. Assert the reported alias hops ahead of this and a dropped
      // fallback surfaces as a mismatched array rather than as ERR_ACCESS_DENIED.
      const everyHop = spawnSync(
        process.execPath,
        ['--permission', ...forChain.map((entry) => `--allow-fs-read=${entry}`), entry],
        { encoding: 'utf8', timeout: 30000 },
      );
      const everyHopStderr = String(everyHop.stderr ?? '');
      assert.equal(
        everyHop.stdout,
        'chain-ok',
        'the every-hop grant must load through the chain. ' +
          // The `resource:` line, not the first 400 characters — a permission refusal opens with a
          // node:fs frame, and quoting that says nothing about which path was refused.
          `refused: ${(everyHopStderr.match(/resource: '([^']*)'/) || [, '(none — this is not a permission failure)'])[1]}. ` +
          `stderr: ${everyHopStderr.slice(0, 300)}`,
      );

      // The three LINK hops, and only those, keep a whole-subtree grant — reported rather than
      // buried, because that spelling reaches every package under it.
      assert.deepEqual(
        grants.runtimeAliasSubtrees,
        ['nm_a', 'nm_b', 'node_modules'].map((hop) => path.join(chainRoot, hop, '*')).sort(),
        'the alias hops a symlinked node_modules forces wide are not the ones reported',
      );
      assert.ok(
        !forChain.includes(path.join(real, '*')),
        'the REAL node_modules is still granted whole; the narrowing bought nothing on this shape',
      );

      // AND THE LIMIT, STATED. On this shape the narrowing holds at the real path and NOT through
      // the alias, because the alias hop had to be granted whole for the resolver to pass through
      // it. An honest boundary asserts its own edge rather than letting a reader assume it closed.
      const unwanted = path.join('better-sqlite3', 'package.json');
      const reach = probeReachability(forChain, {
        control_zod: path.join(real, 'zod', 'package.json'),
        via_real_path: path.join(real, unwanted),
        via_alias: path.join(chainRoot, 'node_modules', unwanted),
      });
      assert.equal(reach.control_zod, 'READ', 'the control failed; the DENY below would be meaningless');
      assert.equal(
        reach.via_real_path,
        'ERR_ACCESS_DENIED',
        'an ungranted package is readable at its REAL path, so the narrowing is doing nothing at all',
      );
      assert.equal(
        reach.via_alias,
        'READ',
        'the alias spelling no longer reaches an ungranted package — Node has changed, and grants.ts ' +
          'and docs/PLUGIN_SANDBOX_DESIGN.md both state this limit as open',
      );
    } finally {
      fs.rmSync(chainRoot, { recursive: true, force: true });
    }
  });

  // THE SIXTH SYMLINK ROW, PINNED, because the fallback below is built ON it and an argument that
  // stopped holding is worse than no argument. `<link>/*` names the link itself — until another
  // granted path's LAST COMPONENT extends it, and then it stops naming THE LINK NODE, while
  // everything UNDER the link stays named. So what this measures is MODULE RESOLUTION: `require`
  // goes through `toRealPath`, which stats the prefix L, and that is the permission that just went
  // away. A plain `readFileSync` of the identical path is unaffected, and the last row here pins
  // that — the deny above must not be read as "the link became unreadable". `ajv`/`ajv-formats` and
  // `zod`/`zod-to-json-schema` are both such pairs inside CHILD_RUNTIME_PACKAGES, so on any layout
  // where a package entry is a link, this is what kills the per-package grant.
  check('a `<link>/*` grant stops covering the link NODE when a granted sibling name extends it', () => {
    const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mcpod-sixth-'));
    try {
      const target = path.join(base, 'target');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'f.js'), "module.exports = 'sixth-ok';\n", 'utf8');
      const link = path.join(base, 'link');
      fs.symlinkSync(target, link);
      // The sibling only has to EXIST as a granted name; it is never read.
      fs.mkdirSync(path.join(base, 'linkZ'));
      fs.mkdirSync(path.join(base, 'other'));
      const probe = path.join(base, 'probe.js');
      fs.writeFileSync(probe, `process.stdout.write(require(${JSON.stringify(path.join(link, 'f.js'))}));\n`, 'utf8');

      const sub = (dir) => path.join(dir, '*');
      const spawnWith = (grants) =>
        spawnSync(process.execPath, [...buildNodeArgs(grants), probe], { encoding: 'utf8', timeout: 30_000 });

      // THE CONTROL ROW. Without the extending sibling the very same grant set loads, so the DENY
      // below is about the sibling and not about the fixture being broken.
      const control = spawnWith([sub(link), sub(target)]);
      assert.equal(
        control.stdout,
        'sixth-ok',
        'the control failed: `<link>/*` + `<target>/*` no longer loads through a link at all, so the ' +
          'row below measures nothing. ' +
          `refused: ${(String(control.stderr).match(/resource: '([^']*)'/) || [, '(none)'])[1]}`,
      );
      // An UNRELATED sibling changes nothing — it is the shared string, not the extra grant.
      const unrelated = spawnWith([sub(link), sub(target), sub(path.join(base, 'other'))]);
      assert.equal(
        unrelated.stdout,
        'sixth-ok',
        'an unrelated sibling grant broke the link hop; the rule in grants.ts is stated too narrowly',
      );
      // And the one that bites.
      const extending = spawnWith([sub(link), sub(target), sub(path.join(base, 'linkZ'))]);
      assert.match(
        `${extending.stdout ?? ''}${extending.stderr ?? ''}`,
        /ERR_ACCESS_DENIED|Access to this API has been restricted/,
        'a granted sibling whose name EXTENDS the link no longer breaks the link hop. Node has ' +
          'changed: addRuntimePackages can stop falling back to the whole subtree on a store-linked ' +
          'node_modules, and the sixth symlink row in grants.ts is now wrong',
      );
      // AND WHAT THE DENY ABOVE DOES *NOT* MEAN. Identical path, identical grants, plain read
      // instead of require: still ALLOWED, because `L/*` never stopped naming what is under L.
      // Without this row the deny reads as a blanket refusal at the link, which is the wrong
      // lesson for the next person reasoning about a grant, and grants.ts now says so in prose.
      const readProbe = path.join(base, 'read.js');
      fs.writeFileSync(
        readProbe,
        `process.stdout.write(require('fs').readFileSync(${JSON.stringify(path.join(link, 'f.js'))}, 'utf8').trim());\n`,
        'utf8',
      );
      const plainRead = spawnSync(
        process.execPath,
        [...buildNodeArgs([sub(link), sub(target), sub(path.join(base, 'linkZ'))]), readProbe],
        { encoding: 'utf8', timeout: 30_000 },
      );
      assert.equal(
        plainRead.stdout,
        "module.exports = 'sixth-ok';",
        'a plain read of the path require just died on is ALSO refused now, so the split costs more ' +
          'than module resolution and the sixth row in grants.ts understates it. ' +
          `refused: ${(String(plainRead.stderr).match(/resource: '([^']*)'/) || [, '(none)'])[1]}`,
      );
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  // THE SHAPE THE NARROWING DOES NOT NARROW, AND IT HAS TO BOOT ANYWAY.
  //
  // pnpm links each top-level entry into a store and gives a TRANSITIVE package no top-level entry
  // at all — its dependency edges are links INSIDE the store. Both halves defeat a grant derived
  // from package NAMES: the entry is a link the sixth row stops naming, and the store-internal edge
  // has no name to derive from. The per-package grant died at boot on a tree pnpm actually
  // installed, while `runtimeAliasSubtrees` reported nothing wrong. That is the failure this
  // fixture exists to keep out.
  check('a store-linked node_modules (pnpm) boots, and is REPORTED as not narrowed', () => {
    const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mcpod-pnpm-'));
    try {
      const nm = path.join(root, 'node_modules');
      const store = path.join(nm, '.pnpm');
      // `zod` depends on `fast-uri`, and `fast-uri` gets NO top-level entry — pnpm's defining
      // property, and the reason a name-derived grant cannot reach it.
      const zodStore = path.join(store, 'zod@1.0.0', 'node_modules');
      fs.mkdirSync(path.join(zodStore, 'zod'), { recursive: true });
      fs.writeFileSync(
        path.join(zodStore, 'zod', 'package.json'),
        JSON.stringify({ name: 'zod', main: 'index.js' }),
        'utf8',
      );
      fs.writeFileSync(path.join(zodStore, 'zod', 'index.js'), "module.exports = require('fast-uri');\n", 'utf8');
      const uriStore = path.join(store, 'fast-uri@1.0.0', 'node_modules');
      fs.mkdirSync(path.join(uriStore, 'fast-uri'), { recursive: true });
      fs.writeFileSync(
        path.join(uriStore, 'fast-uri', 'package.json'),
        JSON.stringify({ name: 'fast-uri', main: 'index.js' }),
        'utf8',
      );
      fs.writeFileSync(path.join(uriStore, 'fast-uri', 'index.js'), "module.exports = 'pnpm-ok';\n", 'utf8');
      fs.symlinkSync(path.join(uriStore, 'fast-uri'), path.join(zodStore, 'fast-uri'));
      fs.symlinkSync(path.join(zodStore, 'zod'), path.join(nm, 'zod'));
      // A tenth package, linked the same way, that the child does not need.
      const sqliteStore = path.join(store, 'better-sqlite3@1.0.0', 'node_modules');
      fs.mkdirSync(path.join(sqliteStore, 'better-sqlite3'), { recursive: true });
      fs.writeFileSync(path.join(sqliteStore, 'better-sqlite3', 'package.json'), '{"name":"better-sqlite3"}', 'utf8');
      fs.symlinkSync(path.join(sqliteStore, 'better-sqlite3'), path.join(nm, 'better-sqlite3'));

      const consumer = path.join(root, 'bundle');
      fs.mkdirSync(consumer);
      fs.writeFileSync(path.join(consumer, 'index.js'), "process.stdout.write(require('zod'));\n", 'utf8');
      const entry = path.join(consumer, 'index.js');

      const grants = withBridgeConfig(undefined, () =>
        computeSharedTierGrants({ repoRoot: root, plugins: [], resolvePluginRoot: () => null }),
      );
      const forRoot = grants.readPaths.filter((granted) => granted.startsWith(root));

      // (a) THE FIXTURE HAS TEETH. Strip the reported fallback and the SAME grant set is refused —
      // so the boot below is the fallback working, not the fixture being too easy.
      const withoutFallback = forRoot.filter((granted) => !grants.runtimeAliasSubtrees.includes(granted));
      const stripped = spawnSync(process.execPath, [...buildNodeArgs(withoutFallback), entry], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.match(
        `${stripped.stdout ?? ''}${stripped.stderr ?? ''}`,
        /ERR_ACCESS_DENIED|Access to this API has been restricted/,
        'a per-package grant with no subtree fallback now LOADS on a store layout, so this check ' +
          'proves nothing — re-measure before trusting the narrowing on pnpm',
      );

      // (b) The shipped computation boots it. This is the whole point: the branch that shipped the
      // narrowing without this fallback did not.
      const booted = spawnSync(process.execPath, [...buildNodeArgs(forRoot), entry], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      assert.equal(
        booted.stdout,
        'pnpm-ok',
        'the computed grant does not boot a store-linked node_modules. ' +
          `refused: ${(String(booted.stderr).match(/resource: '([^']*)'/) || [, '(none — not a permission failure)'])[1]}. ` +
          `stderr: ${String(booted.stderr ?? '').slice(0, 300)}`,
      );

      // (c) AND IT SAYS SO. A field that reads "fully narrowed" on a shape it does not narrow is
      // the exact defect this fixture was added for; empty here would be a lie whether or not the
      // child boots.
      assert.deepEqual(
        grants.runtimeAliasSubtrees,
        [path.join(nm, '*')],
        'a store-linked node_modules is granted whole and runtimeAliasSubtrees must name it; empty ' +
          'here means the honest report of a partial narrowing has gone quiet',
      );

      // (d) THE LIMIT, STATED. The fallback is the grant it replaced, so an unneeded package is
      // readable on this shape. Asserted rather than left for a reader to assume it closed.
      const reach = probeReachability(forRoot, {
        control_zod: path.join(zodStore, 'zod', 'package.json'),
        unneeded: path.join(nm, 'better-sqlite3', 'package.json'),
      });
      assert.equal(reach.control_zod, 'READ', 'the control failed; the row below would be meaningless');
      assert.equal(
        reach.unneeded,
        'READ',
        'the narrowing now holds on a store layout — grants.ts and docs/PLUGIN_SANDBOX_DESIGN.md ' +
          'both state this shape as NOT narrowed, and both need correcting',
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // THE FOURTH DEPLOYMENT SHAPE, WHICH IS NOT FIXED HERE AND IS PINNED SO THE TAXONOMY IS MEASURED
  // RATHER THAN ASSERTED. node_modules an ordinary directory, but the REPO ROOT reached through a
  // symlink — a container bind mount of the app directory. Refused at the alias, on this branch and
  // on main alike, because only a grant of the root's PARENT names it and this module is never
  // handed one. The check asserts the KNOWN state, so the day someone fixes it, it reddens here and
  // the four-shape table gets corrected with it.
  check('an aliased repo root does not boot, on the narrowed grant and on the wide one alike', () => {
    const base = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mcpod-aroot-'));
    try {
      const real = path.join(base, 'realroot');
      const nm = path.join(real, 'node_modules');
      fs.mkdirSync(path.join(nm, 'zod'), { recursive: true });
      fs.writeFileSync(path.join(nm, 'zod', 'package.json'), JSON.stringify({ name: 'zod', main: 'index.js' }), 'utf8');
      fs.writeFileSync(path.join(nm, 'zod', 'index.js'), "module.exports = 'root-ok';\n", 'utf8');
      const consumer = path.join(real, 'bundle');
      fs.mkdirSync(consumer);
      fs.writeFileSync(path.join(consumer, 'index.js'), "process.stdout.write(require('zod'));\n", 'utf8');
      const app = path.join(base, 'app');
      fs.symlinkSync(real, app);
      const entry = path.join(app, 'bundle', 'index.js');

      const refused = /ERR_ACCESS_DENIED|Access to this API has been restricted/;
      const spawnWith = (grants) =>
        spawnSync(process.execPath, [...buildNodeArgs(grants), entry], { encoding: 'utf8', timeout: 30_000 });

      // THE CONTROL ROW: reached at its REAL path, the identical tree loads. So what the two rows
      // below measure is the alias, not a broken fixture.
      const viaReal = spawnSync(
        process.execPath,
        [...buildNodeArgs([path.join(nm, 'zod', '*')]), path.join(real, 'bundle', 'index.js')],
        { encoding: 'utf8', timeout: 30_000 },
      );
      assert.equal(
        viaReal.stdout,
        'root-ok',
        'the control failed: the same tree does not load at its real path either, so the aliased-root ' +
          `rows below say nothing. refused: ${(String(viaReal.stderr).match(/resource: '([^']*)'/) || [, '(none)'])[1]}`,
      );

      const narrowed = withBridgeConfig(undefined, () =>
        computeSharedTierGrants({ repoRoot: app, plugins: [], resolvePluginRoot: () => null }),
      );
      const narrowedRun = spawnWith(narrowed.readPaths.filter((granted) => granted.startsWith(base)));
      assert.match(
        `${narrowedRun.stdout ?? ''}${narrowedRun.stderr ?? ''}`,
        refused,
        'an aliased repo root now BOOTS on the narrowed grant. That is good news and it makes the ' +
          'fourth row of the deployment-shape table in grants.ts wrong — correct it there and in ' +
          'docs/PLUGIN_SANDBOX_DESIGN.md §4.2a',
      );
      // And the same on the grant this replaced, which is why it is not charged to the narrowing.
      const wideRun = spawnWith([path.join(app, 'node_modules', '*'), path.join(nm, '*')]);
      assert.match(
        `${wideRun.stdout ?? ''}${wideRun.stderr ?? ''}`,
        refused,
        'the WIDE node_modules grant boots an aliased repo root while the narrowed one does not, so ' +
          'this shape IS a regression from the narrowing after all and grants.ts says otherwise',
      );
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  if (failures > 0) {
    console.error(`FAIL test_sandbox_grants (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_sandbox_grants (five plugins, exact file grants, and a grant set that actually boots)');
}

main();
