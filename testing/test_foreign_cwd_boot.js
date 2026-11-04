'use strict';

// THE SERVER MUST FIND ITS OWN TREE WHEREVER IT IS STARTED FROM, AND MUST REFUSE TO START EMPTY.
//
// THE DEFECT. Reproduced on main at aa32921:
//
//     cd / && TRANSPORT_MODE=stdio node /path/to/mcp-open-discovery/dist-ts/src/main.js
//
// completed `initialize` and served the two host-registered claim tools, no prompts, and nothing
// else. From the repository root the same command served 83 tools and 6 prompts. The only trace was
// an INFO line reporting `totalPlugins: 0`. The built-in plugin tree was resolved as
// `path.join(process.cwd(), 'plugins', 'src')`, bootstrap returned early when that directory did not
// exist, and nothing anywhere treated "no built-ins" as an error. MCP client configs (desktop hosts
// and the like) launch stdio servers from an arbitrary directory and often cannot set one, so this
// was the default outcome for the README's own "Connect a client" instructions, which had to wrap
// the command in `sh -c 'cd <repo> && exec node ...'` to work at all.
//
// THE FIX HAS TWO HALVES, AND THIS SUITE HOLDS EACH ONE SEPARATELY:
//
//   1. Resolve from the app tree. src/runtime/app-root.ts derives the app root from its own
//      __dirname. The builtin tree, schema.sql and the dependency allowlist are read from there, and
//      the DATA_DIR / PLUGINS_ROOT defaults follow it. (Both variables stay overridable; the
//      decision about their defaults is recorded in docs/ENVIRONMENT_VARIABLES.md.)
//   2. Fail closed. If the builtin tree is missing, or holds no manifest, the server refuses to
//      start and names the directory it searched (plugin-registry's discoverBuiltinPluginRoots).
//
// Either half alone would make the reproduction above stop being silent, so a suite that only booted
// from a foreign directory and counted tools would pass with half 2 deleted. Cases 4 and 5 below
// are what tie each half down on its own: case 5 starts a tree that has NO builtins from a cwd
// that DOES (this checkout), so it can only pass if the builtin tree comes from the app root AND
// an empty one is refused.
//
// THE CASES:
//   1. the app root and both defaults are derived from the module, in a child whose cwd is a
//      directory that holds nothing; the derivation is pinned for both layouts, and pinning writes
//      only what an operator left unset;
//   2. discoverBuiltinPluginRoots refuses a missing tree, an empty one and one without manifests,
//      and returns a real one, in name order;
//   3. THE REPRODUCTION: the real build, started from a foreign cwd, serves every tool and prompt
//      the shipped manifests declare, and writes nothing into that cwd;
//   4. the defaults, end to end: a staged copy of the app tree, started from a foreign cwd with
//      every state variable unset, keeps its plugin database, its plugin install root AND a
//      plugin's own DATA_DIR read (memory-cmdb) under <app>/, and nothing under the cwd;
//   5. FAIL CLOSED: a staged tree with no builtins exits non-zero without ever answering
//      `initialize`, and its error names the directory it searched.
//
// HERMETIC. Every boot runs in stdio mode, binds no port and connects to no broker; cases 3 and 5
// redirect DATA_DIR, PLUGIN_DB_PATH and PLUGINS_ROOT into a temp directory, and case 4 stages its
// own app tree so the defaults it exercises land inside that tree. Nothing writes to this checkout.

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LATEST_PROTOCOL_VERSION } = require('@modelcontextprotocol/sdk/types.js');
const { collectStream } = require('./helpers/stream-wait.js');
const { stageAppTree } = require('./helpers/app_tree.js');

const REPO = path.resolve(__dirname, '..');
const DIST_SRC = path.join(REPO, 'dist-ts', 'src');
const ENTRY = path.join(DIST_SRC, 'main.js');
const BUILTIN_SRC = path.join(REPO, 'plugins', 'src');

// A boot bootstraps eleven builtins into an empty database: about a second on an idle machine,
// seconds on a loaded one. Generous and overridable, because a timeout here is a false red.
const BOOT_TIMEOUT_MS = Number(process.env.MCPOD_STDIO_BOOT_TIMEOUT_MS || 90000);

/** Every variable that can redirect where state lives. Cleared for every boot, then set per case. */
const STATE_ENV = ['DATA_DIR', 'PLUGINS_ROOT', 'PLUGIN_DB_PATH', 'MEMORY_DB_PATH', 'PLUGIN_STAGING_DIR'];

/** The two tools the host registers itself. Served even when no plugin loaded: the old symptom. */
const HOST_TOOLS = ['mcp_od_claims_assert', 'mcp_od_claims_pending'];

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

const scratch = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mcpod-foreign-cwd-${prefix}-`));
  scratch.push(dir);
  return dir;
}

/** What the shipped manifests declare, read off disk rather than written down here. */
function declaredCapabilities() {
  const tools = [];
  const prompts = [];
  for (const name of fs.readdirSync(BUILTIN_SRC).sort()) {
    const manifestPath = path.join(BUILTIN_SRC, name, 'mcp-plugin.json');
    if (!fs.existsSync(manifestPath)) continue;
    const capabilities = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).capabilities ?? {};
    tools.push(...(capabilities.tools ?? []));
    prompts.push(...(capabilities.prompts ?? []));
  }
  return { tools: tools.sort(), prompts: prompts.sort() };
}

function childEnv(overrides = {}) {
  const env = { ...process.env, TRANSPORT_MODE: 'stdio' };
  // A developer with signature enforcement on locally must get the gate's answer from this suite.
  delete env.REQUIRE_SIGNATURES;
  delete env.PLUGIN_REQUIRE_SIGNED;
  for (const name of STATE_ENV) delete env[name];
  return { ...env, ...overrides };
}

function stateEnv(stateDir) {
  return {
    DATA_DIR: path.join(stateDir, 'data'),
    PLUGIN_DB_PATH: path.join(stateDir, 'data', 'plugin_store.db'),
    PLUGINS_ROOT: path.join(stateDir, 'plugins'),
  };
}

/** Names under `dir`, so "the cwd stayed empty" fails by naming what appeared there. */
function entriesOf(dir) {
  return fs.readdirSync(dir).sort();
}

/**
 * A server child speaking newline-delimited JSON-RPC over stdio. Hand-rolled for the reason
 * test_stdio_boot_handshake.js gives: reading the raw stream is what lets a failure name the line.
 */
function bootStdio(entry, cwd, env) {
  const child = spawn(process.execPath, [entry], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const stdoutStream = collectStream(child.stdout, { label: "the server's stdout" });
  const stderrStream = collectStream(child.stderr, { label: "the server's stderr" });
  const pending = new Map();
  const messages = [];
  const unparsable = [];
  let buffer = '';
  let exited = null;

  const exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      for (const settle of pending.values()) settle(null);
      pending.clear();
      resolve(exited);
    });
  });

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim() === '') continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        unparsable.push(line);
        continue;
      }
      messages.push(message);
      if (message.id !== undefined && pending.has(message.id)) {
        const settle = pending.get(message.id);
        pending.delete(message.id);
        settle(message);
      }
    }
  });

  // A server that exits closes stdin under us; that is an outcome to assert on, not a crash.
  child.stdin.on('error', () => undefined);

  const request = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      if (exited) {
        reject(new Error(`the server had already exited (${JSON.stringify(exited)}) before ${method}`));
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} got no reply within ${BOOT_TIMEOUT_MS}ms`));
      }, BOOT_TIMEOUT_MS);
      pending.set(id, (message) => {
        clearTimeout(timer);
        if (message === null) {
          reject(new Error(`the server exited before answering ${method}`));
        } else if (message.error) {
          reject(new Error(`${method} failed: ${JSON.stringify(message.error)}`));
        } else {
          resolve(message.result);
        }
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const handshake = async () => {
    const result = await request(1, 'initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mcpod-foreign-cwd-probe', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return result;
  };

  /** Wait for the child to exit on its own, killing it at the deadline. */
  const waitForExit = async (timeoutMs) => {
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const outcome = await Promise.race([exitPromise, deadline]);
    clearTimeout(timer);
    if (outcome === null) {
      child.kill('SIGKILL');
      await exitPromise;
    }
    return outcome;
  };

  const stop = async () => {
    if (!exited) {
      child.kill('SIGTERM');
      await waitForExit(10000);
    }
    // 'exit' does not promise the pipes are drained; the tail of stderr is what the asserts read.
    await Promise.allSettled([
      stdoutStream.waitForEnd({ timeoutMs: 5000 }),
      stderrStream.waitForEnd({ timeoutMs: 5000 }),
    ]);
  };

  return {
    child,
    messages,
    unparsable,
    request,
    handshake,
    waitForExit,
    stop,
    stderr: () => stderrStream.text(),
    stderrTail: () => stderrStream.text().split('\n').slice(-20).join('\n'),
  };
}

// ---------------------------------------------------------------------------------------------
// 1. The derivation itself.
// ---------------------------------------------------------------------------------------------

async function caseDerivation() {
  await check('the app root and both defaults come from the module, not from an empty cwd', () => {
    const foreign = tempDir('derive');
    const probe =
      `const r=require(${JSON.stringify(path.join(DIST_SRC, 'runtime', 'app-root.js'))});` +
      'console.log(JSON.stringify({appRoot:r.APP_ROOT,builtin:r.BUILTIN_SOURCE_ROOT,' +
      'dataDir:r.resolveDataDir({}),pluginsRoot:r.resolvePluginsRoot({}),cwd:process.cwd()}));';
    const run = spawnSync(process.execPath, ['-e', probe], { cwd: foreign, encoding: 'utf8', env: childEnv() });
    assert.equal(run.status, 0, `the probe child failed: ${run.stderr}`);
    const seen = JSON.parse(run.stdout.trim().split('\n').pop());
    assert.equal(fs.realpathSync(seen.cwd), fs.realpathSync(foreign), 'the probe must really run from the foreign cwd');
    assert.equal(seen.appRoot, REPO);
    assert.equal(seen.builtin, BUILTIN_SRC);
    assert.equal(seen.dataDir, path.join(REPO, 'data'), 'an unset DATA_DIR defaults under the app root');
    assert.equal(seen.pluginsRoot, path.join(REPO, 'plugins'), 'an unset PLUGINS_ROOT defaults under the app root');
  });

  await check('the derivation holds for the source layout and the build layout, and refuses any other', () => {
    const { deriveAppRoot } = require(path.join(DIST_SRC, 'runtime', 'app-root.js'));
    const app = path.join(os.tmpdir(), 'some-app');
    assert.equal(deriveAppRoot(path.join(app, 'src', 'runtime')), app, 'ts source run directly');
    assert.equal(deriveAppRoot(path.join(app, 'dist-ts', 'src', 'runtime')), app, 'the compiled build');
    assert.throws(
      () => deriveAppRoot(path.join(app, 'bundle')),
      /Cannot derive the app root/,
      'a bundler that moved the module must get a refusal, not a plausible wrong root',
    );
  });

  await check('pinning writes only what the operator left unset, and never replaces a value', () => {
    const { pinRuntimeRoots, APP_ROOT } = require(path.join(DIST_SRC, 'runtime', 'app-root.js'));
    const unset = {};
    const pinned = pinRuntimeRoots(unset);
    assert.deepEqual(pinned.pinned, ['DATA_DIR', 'PLUGINS_ROOT']);
    assert.equal(unset.DATA_DIR, path.join(APP_ROOT, 'data'));
    assert.equal(unset.PLUGINS_ROOT, path.join(APP_ROOT, 'plugins'));

    const operator = { DATA_DIR: '/srv/od-data', PLUGINS_ROOT: 'relative/plugins' };
    const kept = pinRuntimeRoots(operator);
    assert.deepEqual(kept.pinned, [], 'both were set, so nothing is pinned');
    assert.equal(operator.DATA_DIR, '/srv/od-data');
    assert.equal(operator.PLUGINS_ROOT, 'relative/plugins', "a relative operator value stays the operator's");
  });
}

// ---------------------------------------------------------------------------------------------
// 2. Fail closed, at the function that decides it.
// ---------------------------------------------------------------------------------------------

async function caseDiscovery() {
  // The registry module opens nothing at require time, but it does resolve DATA_DIR then, so point
  // it at scratch before the first require in this process.
  const state = tempDir('discover-state');
  process.env.DATA_DIR = path.join(state, 'data');
  process.env.PLUGIN_DB_PATH = path.join(state, 'data', 'plugin_store.db');
  process.env.PLUGINS_ROOT = path.join(state, 'plugins');

  let discover;
  await check('discoverBuiltinPluginRoots is exported for the refusal to be driven directly', () => {
    ({ discoverBuiltinPluginRoots: discover } = require(path.join(DIST_SRC, 'plugins', 'plugin-registry.js')));
    assert.equal(typeof discover, 'function');
  });
  if (typeof discover !== 'function') return;

  const root = tempDir('discover');
  const missing = path.join(root, 'missing', 'plugins', 'src');
  const empty = path.join(root, 'empty');
  const noManifest = path.join(root, 'no-manifest');
  const real = path.join(root, 'real');
  fs.mkdirSync(empty);
  fs.mkdirSync(path.join(noManifest, 'looks-like-a-plugin', 'dist'), { recursive: true });
  for (const name of ['zeta', 'alpha']) {
    fs.mkdirSync(path.join(real, name), { recursive: true });
    fs.writeFileSync(path.join(real, name, 'mcp-plugin.json'), '{}');
  }
  fs.mkdirSync(path.join(real, 'not-a-plugin'));

  const refusal = (where, problem) => (error) => {
    assert.match(error.message, /^No built-in plugins found: /);
    assert.ok(error.message.includes(where), `the refusal must name the directory searched (${where})`);
    assert.match(error.message, problem);
    return true;
  };

  await check('a builtin tree that does not exist is refused, naming it', () => {
    assert.throws(() => discover(missing), refusal(missing, /does not exist/));
  });
  await check('an empty builtin tree is refused', () => {
    assert.throws(() => discover(empty), refusal(empty, /contains no plugin directory with an mcp-plugin.json/));
  });
  await check('a builtin tree whose directories carry no manifest is refused', () => {
    assert.throws(() => discover(noManifest), refusal(noManifest, /contains no plugin directory/));
  });
  await check('a real tree returns its manifest-bearing directories in name order', () => {
    assert.deepEqual(discover(real), [path.join(real, 'alpha'), path.join(real, 'zeta')]);
  });
}

// ---------------------------------------------------------------------------------------------
// 3. The reproduction, against the real build.
// ---------------------------------------------------------------------------------------------

async function caseRealBuildFromForeignCwd(declared) {
  const foreign = tempDir('cwd');
  const state = tempDir('state');
  const server = bootStdio(ENTRY, foreign, childEnv(stateEnv(state)));

  let tools = null;
  let prompts = null;
  try {
    await server.handshake();
    tools = (await server.request(2, 'tools/list')).tools.map((tool) => tool.name);
    prompts = (await server.request(3, 'prompts/list')).prompts.map((prompt) => prompt.name);
  } catch (error) {
    console.error(`    (handshake failed: ${error.message})\n${server.stderrTail()}`);
  }
  await server.stop();

  await check('THE REPRODUCTION: from a foreign cwd, more than the two host tools are served', () => {
    assert.ok(tools, 'the server did not complete a handshake from a foreign cwd');
    assert.notDeepEqual(
      [...tools].sort(),
      HOST_TOOLS,
      'only the host-registered claim tools were served: no built-in plugin loaded, which is the defect',
    );
  });

  await check('every tool and prompt the shipped manifests declare is served from a foreign cwd', () => {
    assert.ok(tools && prompts, 'no lists to compare: the handshake failed');
    const missingTools = declared.tools.filter((name) => !tools.includes(name));
    const missingPrompts = declared.prompts.filter((name) => !prompts.includes(name));
    assert.deepEqual(missingTools, [], 'declared tools missing from tools/list');
    assert.deepEqual(missingPrompts, [], 'declared prompts missing from prompts/list');
  });

  await check('the startup log names the app root it resolved, and it is this checkout', () => {
    assert.ok(
      server.stderr().includes(`"appRoot":${JSON.stringify(REPO)}`),
      `expected "appRoot":${JSON.stringify(REPO)} in the startup log:\n${server.stderrTail()}`,
    );
  });

  await check('nothing was written into the working directory', () => {
    assert.deepEqual(entriesOf(foreign), [], 'the server wrote into the cwd it was launched from');
  });
}

// ---------------------------------------------------------------------------------------------
// 4. The defaults, end to end, in a staged app tree.
// ---------------------------------------------------------------------------------------------

async function caseDefaultsFollowTheAppRoot(declared) {
  const app = stageAppTree(tempDir('app'), { builtins: true });
  const foreign = tempDir('cwd-defaults');
  const server = bootStdio(app.entry, foreign, childEnv());

  let tools = null;
  let stats = null;
  try {
    await server.handshake();
    tools = (await server.request(2, 'tools/list')).tools.map((tool) => tool.name);
    // memory-cmdb opens its database on first use through ITS OWN fallback,
    // `process.env.DATA_DIR || path.join(process.cwd(), 'data')`, inside the bundle. This call is
    // what proves the host's pinned DATA_DIR reached a plugin that cannot see the app root.
    stats = await server.request(3, 'tools/call', { name: 'mcp_od_memory_stats', arguments: {} });
  } catch (error) {
    console.error(`    (staged boot failed: ${error.message})\n${server.stderrTail()}`);
  }
  await server.stop();

  await check('a staged tree with every state variable unset serves its builtins from a foreign cwd', () => {
    assert.ok(tools, 'the staged server did not complete a handshake');
    assert.deepEqual(
      declared.tools.filter((name) => !tools.includes(name)),
      [],
      'declared tools missing',
    );
    assert.ok(server.stderr().includes(`"appRoot":${JSON.stringify(app.root)}`), 'the staged tree is its own app root');
  });

  await check('the host defaults land under <app>/: plugin database and plugin install root', () => {
    assert.ok(fs.existsSync(path.join(app.root, 'data', 'plugin_store.db')), 'no <app>/data/plugin_store.db');
    assert.ok(fs.existsSync(path.join(app.root, 'plugins', '.installed')), 'no <app>/plugins/.installed');
  });

  await check("a plugin's own DATA_DIR fallback agrees with the host (memory-cmdb under <app>/data)", () => {
    assert.ok(stats && !stats.isError, `mcp_od_memory_stats failed: ${JSON.stringify(stats)}`);
    assert.ok(
      fs.existsSync(path.join(app.root, 'data', 'mcp_memory.db')),
      'memory-cmdb did not open its database under <app>/data: the pinned DATA_DIR did not reach it',
    );
  });

  await check('and nothing at all under the working directory', () => {
    assert.deepEqual(entriesOf(foreign), [], 'state leaked into the cwd: a default still follows process.cwd()');
  });
}

// ---------------------------------------------------------------------------------------------
// 5. Fail closed, as a process.
// ---------------------------------------------------------------------------------------------

async function caseRefusesToStartEmpty() {
  // No plugins/src in the staged tree, and the cwd is THIS checkout, which has one. A server that
  // still read the builtin tree from the cwd would boot here and serve all of it; a server that
  // read it from the app root without the guard would boot and serve nothing. Only the fix exits.
  const app = stageAppTree(tempDir('app-empty'), { builtins: false });
  const state = tempDir('state-empty');
  const server = bootStdio(app.entry, REPO, childEnv(stateEnv(state)));

  // Asked, so that "it never answered" is an observation rather than an absence of a question.
  const answered = server.handshake().then(
    () => true,
    () => false,
  );
  const exit = await server.waitForExit(BOOT_TIMEOUT_MS);
  const gotAnswer = await answered;
  await server.stop();

  await check('a tree with no built-in plugins refuses to start: it exits, non-zero', () => {
    assert.ok(exit, `the server was still running after ${BOOT_TIMEOUT_MS}ms; it booted instead of refusing`);
    assert.notEqual(exit.code, 0, `the server exited ${JSON.stringify(exit)}; a refusal must be non-zero`);
  });

  await check('and it never answered initialize', () => {
    assert.equal(gotAnswer, false, 'a client was handed a working, empty server');
  });

  await check('the refusal names the directory it searched, which is the app tree and not the cwd', () => {
    const stderr = server.stderr();
    assert.match(stderr, /No built-in plugins found/);
    assert.ok(
      stderr.includes(app.builtinSourceRoot),
      `the refusal must name ${app.builtinSourceRoot}:\n${server.stderrTail()}`,
    );
    assert.match(stderr, /\[ERROR\] \[PLUGIN_REGISTRY\]/, 'the refusal must be logged at ERROR');
  });

  await check('the refusal kept stdout clean: diagnostics on stderr, nothing unframed on fd 1', () => {
    assert.deepEqual(server.unparsable, [], 'non-JSON reached the protocol channel');
  });
}

async function main() {
  assert.ok(fs.existsSync(ENTRY), `${path.relative(REPO, ENTRY)} is missing. Run npm run build:ts first.`);
  const declared = declaredCapabilities();
  assert.ok(declared.tools.length > 0, 'the shipped manifests declare no tools; the comparison would be vacuous');

  try {
    await caseDerivation();
    await caseDiscovery();
    await caseRealBuildFromForeignCwd(declared);
    await caseDefaultsFollowTheAppRoot(declared);
    await caseRefusesToStartEmpty();
  } finally {
    for (const dir of scratch.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  if (failures > 0) {
    console.error(`FAIL test_foreign_cwd_boot (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log(
    `PASS test_foreign_cwd_boot (${declared.tools.length} declared tools and ${declared.prompts.length} prompts ` +
      'served from a foreign cwd; an empty builtin tree refuses to start)',
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
