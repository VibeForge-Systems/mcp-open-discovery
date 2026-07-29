'use strict';

// Deactivating (or uninstalling) a plugin must take its capabilities off every
// server that is serving them RIGHT NOW — not just change a registry row.
//
// The defect this guards: registration was one-way. applyCapturedRegistrations
// discarded the RegisteredTool/RegisteredResource/RegisteredPrompt handle the
// SDK returns, which is the only way to reverse a registration, so deactivate
// reported success while every connected client kept the tool in tools/list and
// could still call it. The plugin stopped loading on the NEXT boot; a client
// connected at the time never noticed.
//
// Asserted here, against real MCP clients over InMemoryTransport rather than by
// peeking at server internals:
//   1. every attached session serves the plugin's tool, resource and prompt
//   2. a session that attaches AFTER activation gets them too
//   3. deactivate removes all three from ALL sessions, and calling the tool now
//      errors
//   4. removal is reversible: re-activating puts them back (which also proves
//      the first removal really vacated the name)
//   5. uninstall does the same
//   6. one session refusing to give a registration up does not stop the others,
//      and the failure is named in the result instead of being swallowed
//
// Binds no ports (in-memory transports only), so it is safe to run alongside
// the transport suites.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const TOOL_NAME = 'regression_removable_tool';
const RESOURCE_NAME = 'regression_removable_resource';
const RESOURCE_URI = 'test://regression/removable';
const PROMPT_NAME = 'regression_removable_prompt';

const PLUGIN_ENTRY = `module.exports.createPlugin = async (server) => {
  server.registerTool(
    '${TOOL_NAME}',
    { description: 'Tool that must disappear when its plugin is deactivated.' },
    async () => ({ content: [{ type: 'text', text: 'still-live' }] }),
  );
  server.registerResource(
    '${RESOURCE_NAME}',
    '${RESOURCE_URI}',
    { description: 'Resource that must disappear when its plugin is deactivated.' },
    async (uri) => ({ contents: [{ uri: uri.href, text: 'still-live' }] }),
  );
  server.registerPrompt(
    '${PROMPT_NAME}',
    { description: 'Prompt that must disappear when its plugin is deactivated.' },
    async () => ({ messages: [{ role: 'user', content: { type: 'text', text: 'still-live' } }] }),
  );
};
`;

function computeDistHash(distDir) {
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        files.push(path.relative(distDir, fullPath).replace(/\\/g, '/'));
      }
    }
  })(distDir);

  files.sort();
  const hash = crypto.createHash('sha256');
  for (const relPath of files) {
    hash.update(relPath);
    hash.update('\n');
    hash.update(fs.readFileSync(path.join(distDir, relPath)));
  }
  return `sha256:${hash.digest('hex')}`;
}

async function writeFixturePlugin(rootDir) {
  const distDir = path.join(rootDir, 'dist');
  await fsp.mkdir(distDir, { recursive: true });
  await fsp.writeFile(path.join(distDir, 'index.js'), PLUGIN_ENTRY, 'utf8');
  const manifest = {
    manifestVersion: '2',
    name: 'deactivate-regression',
    version: '1.0.0',
    entry: 'dist/index.js',
    dist: { hash: computeDistHash(distDir) },
    capabilities: {
      tools: [TOOL_NAME],
      resources: [RESOURCE_NAME],
      prompts: [PROMPT_NAME],
    },
  };
  await fsp.writeFile(path.join(rootDir, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
}

// A session server the manager cannot clean up: its handles refuse to be
// removed. Stands in for a session whose removal throws, which must not stop
// the other sessions from being cleaned.
function createObstinateSessionServer() {
  const refusedRemovals = [];
  const handleFor = (kind, name) => ({
    remove() {
      refusedRemovals.push(`${kind}:${name}`);
      throw new Error(`refusing to remove ${kind} ${name}`);
    },
  });
  return {
    refusedRemovals,
    registerTool: (name) => handleFor('tool', name),
    registerResource: (name) => handleFor('resource', name),
    registerPrompt: (name) => handleFor('prompt', name),
  };
}

// The SDK reports an unknown capability two different ways: prompts/get and
// resources/read reject with a JSON-RPC error, while tools/call RESOLVES with
// an isError result carrying the same message. Both mean "not served"; neither
// may be reported as success.
async function assertDenied(promise, message) {
  let result;
  try {
    result = await promise;
  } catch (error) {
    assert.match(String(error && error.message), /not found|unknown|invalid/i, `${message} (unexpected error)`);
    return;
  }

  assert.equal(result.isError, true, `${message} (it succeeded instead)`);
  const text = JSON.stringify(result.content ?? result);
  assert.match(text, /not found|unknown|invalid/i, `${message} (unexpected error payload: ${text})`);
}

async function main() {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mcpod-deactivate-'));
  const dataDir = path.join(tempRoot, 'data');
  const pluginsRoot = path.join(tempRoot, 'plugins');
  const fixtureRoot = path.join(tempRoot, 'fixture');

  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(pluginsRoot, { recursive: true });
  await writeFixturePlugin(fixtureRoot);

  process.env.DATA_DIR = dataDir;
  process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
  process.env.PLUGINS_ROOT = pluginsRoot;
  delete process.env.REQUIRE_SIGNATURES;
  delete process.env.PLUGIN_REQUIRE_SIGNED;
  delete process.env.STRICT_CAPABILITIES;
  delete process.env.PLUGIN_STRICT_CAPABILITIES;

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const pluginManager = require('../dist-ts/src/plugins/plugin-manager');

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

  // The template server: canonical registration state, never bound to a transport.
  pluginManager.setMcpServer(buildServer('deactivate-regression-template'));

  const sessions = [];
  const openSession = async (label) => {
    const server = buildServer(label);
    await pluginManager.attachSessionServer(server);
    const session = { label, server, client: null };
    sessions.push(session);
    return session;
  };
  const connectSession = async (session) => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: `${session.label}-client`, version: '1.0.0' }, { capabilities: {} });
    await session.server.connect(serverTransport);
    await client.connect(clientTransport);
    session.client = client;
  };

  const listedToolNames = async (session) => (await session.client.listTools()).tools.map((tool) => tool.name);
  const listedResourceNames = async (session) =>
    (await session.client.listResources()).resources.map((resource) => resource.name);
  const listedPromptNames = async (session) => (await session.client.listPrompts()).prompts.map((prompt) => prompt.name);

  async function assertServing(session, when) {
    assert.ok((await listedToolNames(session)).includes(TOOL_NAME), `${session.label}: tool must be listed ${when}`);
    assert.ok(
      (await listedResourceNames(session)).includes(RESOURCE_NAME),
      `${session.label}: resource must be listed ${when}`,
    );
    assert.ok(
      (await listedPromptNames(session)).includes(PROMPT_NAME),
      `${session.label}: prompt must be listed ${when}`,
    );

    const called = await session.client.callTool({ name: TOOL_NAME, arguments: {} });
    assert.equal(called.content[0].text, 'still-live', `${session.label}: tool must be callable ${when}`);
    const read = await session.client.readResource({ uri: RESOURCE_URI });
    assert.equal(read.contents[0].text, 'still-live', `${session.label}: resource must be readable ${when}`);
    const prompt = await session.client.getPrompt({ name: PROMPT_NAME });
    assert.equal(prompt.messages[0].content.text, 'still-live', `${session.label}: prompt must be gettable ${when}`);
  }

  async function assertNotServing(session, when) {
    assert.ok(
      !(await listedToolNames(session)).includes(TOOL_NAME),
      `${session.label}: tool must be gone from tools/list ${when}`,
    );
    assert.ok(
      !(await listedResourceNames(session)).includes(RESOURCE_NAME),
      `${session.label}: resource must be gone from resources/list ${when}`,
    );
    assert.ok(
      !(await listedPromptNames(session)).includes(PROMPT_NAME),
      `${session.label}: prompt must be gone from prompts/list ${when}`,
    );

    // Listing is the advertisement; callability is the actual exposure. A tool
    // that is hidden but still invocable is not removed.
    await assertDenied(
      session.client.callTool({ name: TOOL_NAME, arguments: {} }),
      `${session.label}: calling the tool must fail ${when}`,
    );
    await assertDenied(
      session.client.readResource({ uri: RESOURCE_URI }),
      `${session.label}: reading the resource must fail ${when}`,
    );
    await assertDenied(
      session.client.getPrompt({ name: PROMPT_NAME }),
      `${session.label}: getting the prompt must fail ${when}`,
    );
  }

  // Two sessions attached BEFORE the plugin exists — the fan-out path.
  await openSession('session-early');
  await openSession('session-second');

  const installed = await pluginManager.install(fixtureRoot, { actor: 'deactivate_regression' });
  const pluginId = installed.pluginId;
  await pluginManager.activate(pluginId, { actor: 'deactivate_regression' });

  // A session attached AFTER activation — the replay path. It must end up with
  // the same picture as its peers, including at removal time. Registrations are
  // applied before connect, exactly as the runtime does it.
  await openSession('session-late');

  for (const session of sessions) {
    await connectSession(session);
    await assertServing(session, 'while the plugin is active');
  }
  console.log(`  ok ${sessions.length} connected sessions each serve the plugin's tool, resource and prompt`);

  const deactivated = await pluginManager.deactivate(pluginId, { actor: 'deactivate_regression' });
  assert.equal(deactivated.deactivated, true, 'deactivate must report success');

  // What the client sees comes first: the reporting fields below are worth
  // nothing if the capability is still being served.
  for (const session of sessions) {
    await assertNotServing(session, 'after deactivate');
  }
  console.log('  ok deactivate removed all three capabilities from every connected session');

  assert.deepEqual(deactivated.removalFailures, [], 'no session should have refused removal');
  // 3 registrations x (template + 3 sessions).
  assert.equal(
    deactivated.registrationsRemoved,
    12,
    `deactivate must withdraw every registration from every target; got ${deactivated.registrationsRemoved}`,
  );

  // Re-activation proves the removal actually vacated the names: re-registering
  // a name the SDK still held would throw "already registered".
  await pluginManager.activate(pluginId, { actor: 'deactivate_regression' });
  for (const session of sessions) {
    await assertServing(session, 'after re-activation');
  }
  console.log('  ok re-activating restores the capabilities on every session');

  // A session that refuses removal must not shield the others, and must be named.
  const obstinate = createObstinateSessionServer();
  await pluginManager.deactivate(pluginId, { actor: 'deactivate_regression' });
  await pluginManager.attachSessionServer(obstinate);
  await pluginManager.activate(pluginId, { actor: 'deactivate_regression' });
  assert.equal(
    obstinate.refusedRemovals.length,
    0,
    'guard: the obstinate session must not have been asked to remove anything yet',
  );

  const partial = await pluginManager.deactivate(pluginId, { actor: 'deactivate_regression' });
  assert.equal(partial.deactivated, true, 'a per-session removal failure must not fail the deactivation itself');
  assert.equal(
    partial.removalFailures.length,
    3,
    `every refused removal must be reported; got ${JSON.stringify(partial.removalFailures)}`,
  );
  assert.deepEqual(
    partial.removalFailures.map((failure) => `${failure.kind}:${failure.name}`).sort(),
    [`prompt:${PROMPT_NAME}`, `resource:${RESOURCE_NAME}`, `tool:${TOOL_NAME}`],
    'the report must name which registration failed on which kind',
  );
  for (const failure of partial.removalFailures) {
    assert.match(failure.target, /^session-\d+$/, 'the report must name the target that failed');
    assert.match(failure.error, /refusing to remove/, 'the underlying error must be carried through, not swallowed');
  }
  assert.equal(
    partial.registrationsRemoved,
    12,
    'the other targets must still be cleaned when one session refuses',
  );
  for (const session of sessions) {
    await assertNotServing(session, 'after a deactivate where another session refused removal');
  }
  console.log('  ok one session refusing removal is reported, and does not spare the others');

  pluginManager.detachSessionServer(obstinate);

  // Uninstall is the same exposure by another route.
  await pluginManager.activate(pluginId, { actor: 'deactivate_regression' });
  for (const session of sessions) {
    await assertServing(session, 'before uninstall');
  }
  const uninstalled = await pluginManager.uninstall(pluginId, { actor: 'deactivate_regression' });
  assert.equal(uninstalled.uninstalled, true, 'uninstall must report success');
  assert.deepEqual(uninstalled.removalFailures, [], 'no session should have refused removal on uninstall');
  assert.equal(uninstalled.registrationsRemoved, 12, 'uninstall must withdraw every registration from every target');
  for (const session of sessions) {
    await assertNotServing(session, 'after uninstall');
  }
  console.log('  ok uninstall removed all three capabilities from every connected session');

  for (const session of sessions) {
    await session.client.close();
    await session.server.close();
    pluginManager.detachSessionServer(session.server);
  }
  await fsp.rm(tempRoot, { recursive: true, force: true });

  console.log('PASS test_plugin_deactivate_unregisters');
}

main().catch((error) => {
  console.error('FAIL test_plugin_deactivate_unregisters');
  console.error(error);
  process.exit(1);
});
