'use strict';

// A DEPLOYMENT WHOSE BUILTINS ARE ENTIRELY SYNTHETIC, so a routed plugin can be driven end to end.
//
// WHY THIS EXISTS. `resolvePluginTier` admits `shared-sandbox` only when four things line up: the
// manifest's name is in `SHARED_TIER_PLUGINS`, the plugin is a BUILTIN, the routed set names it,
// and the root the manager will SEND to the child is byte-identical to the root the grant was
// COMPUTED from (rule 5). There is no seam that lets an arbitrary temp directory satisfy that. So
// rather than route a shipped plugin — which would make every sandbox-routing suite fail the day
// somebody edits `plugins/src/prompts` — this builds a whole deployment in a temp directory and
// loads the host out of it:
//
//   <tempRoot>/plugins/src/<name>/     the synthetic builtin bundles
//   <tempRoot>/dist-ts/                a COPY of the host build (see below)
//   <tempRoot>/node_modules            a symlink to the FULLY RESOLVED node_modules (see below)
//   <tempRoot>/outside/host-only.txt   a file the host can read and the child must not
//
// The host takes its builtin source root and `getDeploymentRoot()` from src/runtime/app-root.ts,
// which derives the app root from where its compiled module LIVES. Requiring the manager out of
// <tempRoot>/dist-ts therefore makes <tempRoot> the whole deployment: the builtin tree, the grant
// root and the child's entry point all resolve there and cannot disagree. The working directory
// plays no part (these suites pass when run from `/`), so this helper no longer changes it.
//
// THE NAMES ARE FORCED, AND THAT IS THE ONLY THING BORROWED FROM THE SHIPPED PLUGINS.
// `SHARED_TIER_PLUGINS` is a frozen list in `src/sandbox/grants.ts`, so a routed fixture MUST be
// called one of those five. `prompts` is used because it is in the routed-by-default set, which is
// what makes the default posture — not an env var a suite set for itself — the thing under test.
// Nothing else is borrowed: the bundle, its code, its capability names, its manifest and its data
// are all written by this file, and no shipped plugin is loaded in a process that uses this helper.
//
// TWO FILESYSTEM DETAILS THAT ARE NOT COSMETIC, both measured rather than guessed:
//
//   dist-ts is COPIED, not symlinked. Node resolves a module's dependencies from the REALPATH of
//   the file it loaded. A symlinked <tempRoot>/dist-ts leaves the child resolving out of the real
//   checkout's tree, so it walks a `node_modules` path the grant set never named and dies with
//   ERR_ACCESS_DENIED before it can speak. ~3 MB, once per suite process.
//
//   node_modules is symlinked to `fs.realpathSync(...)`, never to the checkout-relative path.
//   `grants.ts` grants a path and its realpath — the two ENDS of a symlink chain. A worktree whose
//   own `node_modules` is already a link makes that chain three links long, and the ungranted
//   MIDDLE is what the child actually stats. Resolving it here keeps the chain two links long.
//
// BINDS NOTHING. In-memory transports and one stdio pipe per sandbox child.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SDK_DIR = path.join(REPO_ROOT, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'cjs');

/** The routed fixture. `prompts` is in the routed-by-default set, so it routes with the env UNSET. */
const ROUTED_NAME = 'prompts';
/** Outside the shared tier entirely — tier rule 2, "not in the shared tier". */
const HOST_NAME = 'nmap';
/** In the shared tier but not in the default routed set — tier rule 3. */
const UNROUTED_TIER_NAME = 'zabbix';

const VERSION = '1.0.0';

/** Capability names, per fixture. Prefixed so nothing here can collide with a shipped plugin. */
function capabilityNames(slug) {
  return {
    where: `sbx_${slug}_where`,
    outside: `sbx_${slug}_outside`,
    sleep: `sbx_${slug}_sleep`,
    resource: `sbx_${slug}_resource`,
    resourceUri: `sandbox-fixture://${slug}/state`,
    prompt: `sbx_${slug}_prompt`,
  };
}

const ROUTED = capabilityNames('routed');
const HOSTED = capabilityNames('hosted');
const UNROUTED = capabilityNames('unrouted');

function computeDistHash(distDir) {
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files.push(path.relative(distDir, full).replace(/\\/g, '/'));
      }
    }
  })(distDir);
  files.sort();
  const hash = crypto.createHash('sha256');
  for (const rel of files) {
    hash.update(rel);
    hash.update('\n');
    hash.update(fs.readFileSync(path.join(distDir, rel)));
  }
  return `sha256:${hash.digest('hex')}`;
}

/**
 * The fixture's entry source.
 *
 * `process.pid` IS THE MEASUREMENT. Every capability reports the pid that ran it, so "this plugin
 * runs in the child" is read off a number the host cannot fake rather than inferred from a log
 * line. The `outside` tool is the other half: it reads a real file that exists and that the HOST
 * can read, so a refusal is Node's permission model refusing, not a missing file.
 */
function fixtureEntry(names, outsideFile, zodPath) {
  return `'use strict';
const fs = require('node:fs');
const { z } = require(${JSON.stringify(zodPath)});

const OUTSIDE = ${JSON.stringify(outsideFile)};
const stamp = (extra) => JSON.stringify(Object.assign({ pid: process.pid }, extra || {}));

module.exports.createPlugin = async (server) => {
  server.registerTool(
    ${JSON.stringify(names.where)},
    { description: 'Reports the pid of the process that actually ran the handler.', inputSchema: { echo: z.string() } },
    async ({ echo }) => ({ content: [{ type: 'text', text: stamp({ echo }) }] }),
  );

  server.registerTool(
    ${JSON.stringify(names.outside)},
    { description: 'Reads a real file that lies outside the sandbox grant set.' },
    async () => ({ content: [{ type: 'text', text: fs.readFileSync(OUTSIDE, 'utf8').trim() }] }),
  );

  server.registerTool(
    ${JSON.stringify(names.sleep)},
    {
      description: 'Stays in flight for a while, so the caller can kill the process under it.',
      inputSchema: { ms: z.number() },
    },
    async ({ ms }) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return { content: [{ type: 'text', text: stamp({ slept: ms }) }] };
    },
  );

  server.registerResource(
    ${JSON.stringify(names.resource)},
    ${JSON.stringify(names.resourceUri)},
    { description: 'A resource, so the RESOURCE kind is exercised and not merely compiled.' },
    async (uri) => ({ contents: [{ uri: uri.href, text: stamp({}) }] }),
  );

  server.registerPrompt(
    ${JSON.stringify(names.prompt)},
    { description: 'A prompt, on the path whose only way to fail is to throw.' },
    async () => ({ messages: [{ role: 'user', content: { type: 'text', text: stamp({}) } }] }),
  );
};
`;
}

function writeFixtureBundle(rootDir, name, names, outsideFile, zodPath) {
  const distDir = path.join(rootDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.js'), fixtureEntry(names, outsideFile, zodPath), 'utf8');
  const manifest = {
    manifestVersion: '2',
    name,
    version: VERSION,
    entry: 'dist/index.js',
    dist: { hash: computeDistHash(distDir) },
    capabilities: {
      tools: [names.where, names.outside, names.sleep],
      resources: [names.resource],
      prompts: [names.prompt],
    },
    // Declared so the loader's static scan permits `node:fs`. The point of the `outside` tool is
    // that the plugin genuinely tries to read and is refused by the RUNTIME, not by a lint.
    permissions: { fsRead: true },
  };
  fs.writeFileSync(path.join(rootDir, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
}

/**
 * Build the deployment and require the manager out of it.
 *
 * Call it before this process requires the host from anywhere else, so the staged copy is the only
 * host instance in the process; the DATA_DIR and PLUGINS_ROOT set below are read when that copy's
 * modules load. Returns everything a suite needs; call
 * `cleanup()` in a `finally`.
 */
function createRoutedDeployment(options = {}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mcpod-${options.label || 'routed'}-`));

  fs.cpSync(path.join(REPO_ROOT, 'dist-ts'), path.join(tempRoot, 'dist-ts'), { recursive: true });
  fs.symlinkSync(fs.realpathSync(path.join(REPO_ROOT, 'node_modules')), path.join(tempRoot, 'node_modules'));

  const outsideDir = path.join(tempRoot, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, 'host-only.txt');
  // Synthetic content. Nothing here is, or resembles, a real host, address or credential.
  fs.writeFileSync(outsideFile, 'synthetic-marker-outside-the-grant\n', 'utf8');

  const zodPath = require.resolve('zod', { paths: [REPO_ROOT] });
  const builtinSrc = path.join(tempRoot, 'plugins', 'src');
  const routedRoot = path.join(builtinSrc, ROUTED_NAME);
  const hostRoot = path.join(builtinSrc, HOST_NAME);
  const unroutedTierRoot = path.join(builtinSrc, UNROUTED_TIER_NAME);
  writeFixtureBundle(routedRoot, ROUTED_NAME, ROUTED, outsideFile, zodPath);
  writeFixtureBundle(hostRoot, HOST_NAME, HOSTED, outsideFile, zodPath);
  writeFixtureBundle(unroutedTierRoot, UNROUTED_TIER_NAME, UNROUTED, outsideFile, zodPath);

  const dataDir = path.join(tempRoot, 'data');
  const pluginsRoot = path.join(tempRoot, 'installed');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginsRoot, { recursive: true });

  const savedEnv = {};
  const setEnv = (key, value) => {
    savedEnv[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  setEnv('DATA_DIR', dataDir);
  setEnv('PLUGIN_DB_PATH', path.join(dataDir, 'plugin_store.db'));
  setEnv('PLUGINS_ROOT', pluginsRoot);
  setEnv('REQUIRE_SIGNATURES', undefined);
  setEnv('PLUGIN_REQUIRE_SIGNED', undefined);
  setEnv('STRICT_CAPABILITIES', undefined);
  setEnv('PLUGIN_STRICT_CAPABILITIES', undefined);
  // THE POSTURE UNDER TEST IS THE DEFAULT ONE. A suite that set this variable would be asserting
  // that its own configuration works; leaving it unset asserts that a deployment nobody configured
  // routes. `resetRoutedPluginNamesCache()` below drops any memo taken before that.
  setEnv('MCPOD_SANDBOX_TIER', options.tier);

  const { McpServer } = require(path.join(SDK_DIR, 'server', 'mcp.js'));
  const { Client } = require(path.join(SDK_DIR, 'client', 'index.js'));
  const { InMemoryTransport } = require(path.join(SDK_DIR, 'inMemory.js'));
  const {
    ToolListChangedNotificationSchema,
    ResourceListChangedNotificationSchema,
    PromptListChangedNotificationSchema,
  } = require(path.join(SDK_DIR, 'types.js'));

  const modulePath = (...parts) => path.join(tempRoot, 'dist-ts', 'src', ...parts);
  /** Require any host module out of THIS deployment, so a suite gets the instance the manager uses. */
  const requireFromDeployment = (...parts) => require(modulePath(...parts));
  const manager = require(modulePath('plugins', 'plugin-manager.js'));
  const runtime = require(modulePath('plugins', 'plugin-tier-runtime.js'));
  const tier = require(modulePath('plugins', 'plugin-tier.js'));
  const protocol = require(modulePath('sandbox', 'protocol.js'));
  const grants = require(modulePath('sandbox', 'grants.js'));
  tier.resetRoutedPluginNamesCache();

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

  const sessions = [];

  /**
   * A session server plus a connected client, with every list_changed notification the client
   * receives counted. §3.6's whole claim is about what does and does not arrive here.
   */
  async function openSession(label) {
    const server = buildServer(label);
    await manager.attachSessionServer(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: `${label}-client`, version: '1.0.0' }, { capabilities: {} });
    const notifications = { tools: 0, resources: 0, prompts: 0 };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      notifications.tools += 1;
    });
    client.setNotificationHandler(ResourceListChangedNotificationSchema, () => {
      notifications.resources += 1;
    });
    client.setNotificationHandler(PromptListChangedNotificationSchema, () => {
      notifications.prompts += 1;
    });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const session = {
      label,
      server,
      client,
      notifications,
      reset() {
        notifications.tools = 0;
        notifications.resources = 0;
        notifications.prompts = 0;
      },
      async toolNames() {
        return (await client.listTools()).tools.map((tool) => tool.name);
      },
      async resourceNames() {
        return (await client.listResources()).resources.map((resource) => resource.name);
      },
      async promptNames() {
        return (await client.listPrompts()).prompts.map((prompt) => prompt.name);
      },
    };
    sessions.push(session);
    return session;
  }

  async function cleanup() {
    for (const session of sessions) {
      await session.client.close().catch(() => undefined);
      await session.server.close().catch(() => undefined);
    }
    await runtime.stopPluginSandbox().catch(() => undefined);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  return {
    tempRoot,
    outsideFile,
    builtinSrc,
    routedRoot,
    hostRoot,
    unroutedTierRoot,
    routedId: `${ROUTED_NAME}@${VERSION}`,
    hostId: `${HOST_NAME}@${VERSION}`,
    unroutedTierId: `${UNROUTED_TIER_NAME}@${VERSION}`,
    manager,
    runtime,
    tier,
    protocol,
    grants,
    buildServer,
    openSession,
    requireFromDeployment,
    sessions,
    cleanup,
  };
}

/**
 * The pid of every live `child-host.js` process, optionally narrowed to THIS run's deployment.
 *
 * Two things this gets right that the obvious `pgrep -f child-host` does not:
 *
 *   It matches on the ARGV ENTRY, not on a substring of the whole command line, so a shell or a
 *   grep whose own command line names the file does not count as a sandbox child. That false
 *   positive is documented in this branch's notes as having cost someone an hour.
 *
 *   It takes `withinRoot`, and a leak assertion should always pass it. `testing/` is explicitly
 *   built to be runnable twice at once (see test_tests_bind_ephemeral_ports.js), so a leak check
 *   that compared a global before/after snapshot would call ANOTHER run's healthy child a leak.
 *   Every child's argv names its own deployment root — in the grant flags and in the entry path —
 *   so filtering on a temp root that only this process knows makes the check precise instead of
 *   merely usually right.
 */
function liveSandboxChildPids(withinRoot) {
  const suffix = path.join('sandbox', 'child-host.js');
  const pids = [];
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let cmdline;
    try {
      cmdline = fs.readFileSync(path.join('/proc', entry, 'cmdline'), 'utf8');
    } catch {
      continue;
    }
    const argv = cmdline.split('\u0000').filter(Boolean);
    if (!argv.some((arg) => arg.endsWith(suffix))) continue;
    if (withinRoot && !argv.some((arg) => arg.includes(withinRoot))) continue;
    pids.push(Number(entry));
  }
  return pids;
}

module.exports = {
  createRoutedDeployment,
  liveSandboxChildPids,
  ROUTED_NAME,
  HOST_NAME,
  UNROUTED_TIER_NAME,
  VERSION,
  ROUTED,
  HOSTED,
  UNROUTED,
};
