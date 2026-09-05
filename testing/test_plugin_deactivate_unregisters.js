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
//   3. a session that attaches DURING the activation fan-out gets them too, and
//      is still reversible afterwards — the fan-out and the attach race for the
//      same server, and only one of them may own the handles
//   4. deactivate removes all three from ALL sessions, and calling the tool now
//      errors
//   5. removal is reversible: re-activating puts them back (which also proves
//      the first removal really vacated the name)
//   6. uninstall does the same
//   7. one session refusing to give a registration up does not stop the others,
//      and the failure is named in the result instead of being swallowed
//   8. a server that registers without handing back a removal handle is
//      REPORTED, not quietly dropped
//   9. two resources sharing a NAME at different URIs, plus a template of the
//      same name, are each removed — the SDK keys static resources by URI, so a
//      name is not a unique handle key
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
// Imported from the module under test rather than restated, so a rename cannot make the priming
// assertions below quietly stop distinguishing anything.
const { CAPABILITY_PRIMING_NAME: PRIMING_NAME } = require('../dist-ts/src/plugins/capability-priming.js');

// One NAME, three registrations. Legal: the SDK keys static resources by URI
// (`this._registeredResources[uri]`) and only rejects a duplicate URI, while
// resource templates are keyed by name in a separate table.
const DUP_NAME = 'regression_duplicate_name';
const DUP_URI_ONE = 'test://regression/dup/one';
const DUP_URI_TWO = 'test://regression/dup/two';
const DUP_TEMPLATE_PATTERN = 'test://regression/dup/tpl/{id}';
const DUP_TEMPLATE_URI = 'test://regression/dup/tpl/42';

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

// An absolute require is treated as a relative/local request by the loader's
// module guard, so this fixture can reach the real ResourceTemplate without
// relaxing the plugin dependency policy for the whole suite.
const SDK_MCP_MODULE = require.resolve('@modelcontextprotocol/sdk/server/mcp.js');

const DUP_NAME_PLUGIN_ENTRY = `const { ResourceTemplate } = require(${JSON.stringify(SDK_MCP_MODULE)});

module.exports.createPlugin = async (server) => {
  server.registerResource(
    '${DUP_NAME}',
    '${DUP_URI_ONE}',
    { description: 'First resource under a shared name.' },
    async (uri) => ({ contents: [{ uri: uri.href, text: 'dup-one' }] }),
  );
  server.registerResource(
    '${DUP_NAME}',
    '${DUP_URI_TWO}',
    { description: 'Second resource under the same name, different URI.' },
    async (uri) => ({ contents: [{ uri: uri.href, text: 'dup-two' }] }),
  );
  server.registerResource(
    '${DUP_NAME}',
    new ResourceTemplate('${DUP_TEMPLATE_PATTERN}', { list: undefined }),
    { description: 'Template sharing the same name again.' },
    async (uri) => ({ contents: [{ uri: uri.href, text: 'dup-template' }] }),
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

// FIXTURE SIGNING. A local-path install is signature-checked UNCONDITIONALLY now
// (src/plugins/plugin-manager.ts, pinned by testing/test_local_install_requires_signature.js), so
// a third-party fixture has to be signed exactly as a real third-party plugin would be. That is
// the only correct fix available: no environment variable re-opens the local path any more, and
// marking a fixture builtin would change the dist-hash check, the root resolution and the tier
// decision — silently moving the goalposts of what this suite tests.
//
// ONE EPHEMERAL KEYPAIR PER RUN, never a committed private key: nothing in this public repository
// should carry key material, and a per-run key also keeps two suites from sharing trust.
const FIXTURE_KEY_ID = 'deactivate-fixture-key';
const fixtureKeys = crypto.generateKeyPairSync('ed25519');
const FIXTURE_PUBLIC_KEY_PEM = fixtureKeys.publicKey.export({ type: 'spki', format: 'pem' });

function signatureFor(distHash) {
  return [
    {
      alg: 'Ed25519',
      keyId: FIXTURE_KEY_ID,
      signature: crypto.sign(null, Buffer.from(distHash, 'utf8'), fixtureKeys.privateKey).toString('base64'),
    },
  ];
}

function trustFixtureKey(pluginDb) {
  pluginDb.insertTrustedKey({
    id: FIXTURE_KEY_ID,
    key_type: 'enterprise',
    algorithm: 'Ed25519',
    public_key_pem: FIXTURE_PUBLIC_KEY_PEM,
    owner: 'test fixtures',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'test',
  });
}

async function writeFixturePlugin(rootDir, name, entrySource, capabilities) {
  const distDir = path.join(rootDir, 'dist');
  await fsp.mkdir(distDir, { recursive: true });
  await fsp.writeFile(path.join(distDir, 'index.js'), entrySource, 'utf8');
  const distHash = computeDistHash(distDir);
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    entry: 'dist/index.js',
    dist: { hash: distHash },
    signatures: signatureFor(distHash),
    capabilities,
  };
  await fsp.writeFile(path.join(rootDir, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
}

// A session server the manager cannot clean up: its handles refuse to be
// removed. Stands in for a session whose removal throws, which must not stop
// the other sessions from being cleaned.
//
// PRIMING REMOVALS ARE COUNTED SEPARATELY, and that separation is the point of
// the split rather than bookkeeping. `attachSessionServer` registers and
// immediately removes one throwaway capability of each kind so a session that
// joins mid-activation can still be given a kind it has none of (see
// src/plugins/capability-priming.ts). Against this fake those three removals
// throw like every other, so folding them into `refusedRemovals` would make the
// guard below — "the plugin's capabilities have not been swept yet" — read 3
// when nothing of the plugin's had been touched. Keeping them apart also gives
// the assertion afterwards something real to say: priming must be attempted,
// and its failure must not have stopped the attach.
function createObstinateSessionServer() {
  const refusedRemovals = [];
  const refusedPrimings = [];
  const handleFor = (kind, name) => ({
    remove() {
      (name === PRIMING_NAME ? refusedPrimings : refusedRemovals).push(`${kind}:${name}`);
      throw new Error(`refusing to remove ${kind} ${name}`);
    },
  });
  return {
    refusedRemovals,
    refusedPrimings,
    registerTool: (name) => handleFor('tool', name),
    registerResource: (name) => handleFor('resource', name),
    registerPrompt: (name) => handleFor('prompt', name),
  };
}

// A session server that registers happily but hands back nothing removable —
// the shape of the legacy tool()/resource()/prompt() shims, and of any future
// SDK that stops returning RegisteredTool/RegisteredResource/RegisteredPrompt.
// Every one of its registrations is live and irreversible, so a deactivate that
// reports no failures for it is lying.
//
// Priming is recorded separately here for the same reason as in the obstinate
// server above: `attachSessionServer` primes all three kinds, and against this
// fake `register().remove()` is a TypeError rather than a refusal. Folding
// those into `registered` would make the guard below — which is about what the
// PLUGIN registered — read six entries and stop meaning anything.
function createHandlelessSessionServer() {
  const registered = [];
  const primed = [];
  const record = (kind, name) => {
    (name === PRIMING_NAME ? primed : registered).push(`${kind}:${name}`);
    return true;
  };
  return {
    registered,
    primed,
    registerTool: (name) => record('tool', name),
    registerResource: (name) => record('resource', name),
    registerPrompt: (name) => record('prompt', name),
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
  const dupFixtureRoot = path.join(tempRoot, 'fixture-dup-name');

  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(pluginsRoot, { recursive: true });
  await writeFixturePlugin(fixtureRoot, 'deactivate-regression', PLUGIN_ENTRY, {
    tools: [TOOL_NAME],
    resources: [RESOURCE_NAME],
    prompts: [PROMPT_NAME],
  });
  await writeFixturePlugin(dupFixtureRoot, 'deactivate-regression-dup-name', DUP_NAME_PLUGIN_ENTRY, {
    resources: [DUP_NAME],
  });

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
  trustFixtureKey(require('../dist-ts/src/plugins/db/plugin-db'));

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
  const listedPromptNames = async (session) =>
    (await session.client.listPrompts()).prompts.map((prompt) => prompt.name);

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

  // A session attached *DURING* the activation fan-out — the race path.
  //
  // The fan-out iterates the sessionServers Set, and a Set visits elements
  // appended while it is being iterated. So a session that attaches mid-fan-out
  // is reached twice: once by its own attach replaying activeRegistrations, once
  // by the fan-out catching up to it. Both applications claimed the (server,
  // plugin) handle table, and the second claim REPLACED the first — throwing
  // away the only references that could reverse the registrations the first one
  // had already made. The duplicate registerTool then threw 'already
  // registered', so the table left installed was empty. deactivate swept that
  // empty table, reported {deactivated: true, removalFailures: []}, and the
  // client kept the tool in tools/list and could still call it.
  //
  // Interleaved deterministically rather than by counting microtasks: the attach
  // is started from the fan-out's very first registerTool, which is squarely
  // inside the iteration.
  const racingServer = buildServer('session-racing');
  const earlyServer = sessions[0].server;
  const earlyRegisterTool = earlyServer.registerTool.bind(earlyServer);
  let racingAttach = null;
  earlyServer.registerTool = (...args) => {
    if (!racingAttach) {
      racingAttach = pluginManager.attachSessionServer(racingServer);
    }
    return earlyRegisterTool(...args);
  };

  await pluginManager.activate(pluginId, { actor: 'deactivate_regression' });
  delete earlyServer.registerTool;
  assert.ok(racingAttach, 'guard: the racing session must have attached DURING the fan-out, not after it');
  await racingAttach;
  sessions.push({ label: 'session-racing', server: racingServer, client: null });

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
  // 3 registrations x (template + 4 sessions). The racing session counts once:
  // it was applied once, so exactly one set of handles exists for it.
  assert.equal(
    deactivated.registrationsRemoved,
    15,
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
    'guard: the obstinate session must not have been asked to remove any of the PLUGIN capabilities yet',
  );
  // The attach primed all three kinds and every priming removal threw — and the attach survived it.
  // A priming failure must degrade the session, never abolish it.
  assert.deepEqual(
    obstinate.refusedPrimings.sort(),
    [`prompt:${PRIMING_NAME}`, `resource:${PRIMING_NAME}`, `tool:${PRIMING_NAME}`],
    'attachSessionServer must prime all three kinds, and must survive each priming removal throwing',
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
  assert.equal(partial.registrationsRemoved, 15, 'the other targets must still be cleaned when one session refuses');
  for (const session of sessions) {
    await assertNotServing(session, 'after a deactivate where another session refused removal');
  }
  console.log('  ok one session refusing removal is reported, and does not spare the others');

  pluginManager.detachSessionServer(obstinate);

  // A registration that came back without a removal handle is irreversible, and
  // must SAY so. Dropping it left the only trace an undercount in
  // registrationsRemoved that no caller reads — which is exactly the silence
  // that hid the fan-out race above.
  const handleless = createHandlelessSessionServer();
  await pluginManager.deactivate(pluginId, { actor: 'deactivate_regression' });
  await pluginManager.attachSessionServer(handleless);
  await pluginManager.activate(pluginId, { actor: 'deactivate_regression' });
  assert.deepEqual(
    handleless.registered.sort(),
    [`prompt:${PROMPT_NAME}`, `resource:${RESOURCE_NAME}`, `tool:${TOOL_NAME}`],
    'guard: the handleless session must have received all three registrations',
  );
  // A server that hands back no removal handle makes priming a TypeError rather than a refusal, and
  // the attach must survive that too.
  assert.deepEqual(
    handleless.primed.sort(),
    [`prompt:${PRIMING_NAME}`, `resource:${PRIMING_NAME}`, `tool:${PRIMING_NAME}`],
    'attachSessionServer must attempt priming even on a server that returns no handles',
  );

  const untracked = await pluginManager.deactivate(pluginId, { actor: 'deactivate_regression' });
  assert.equal(
    untracked.removalFailures.length,
    3,
    `a registration with no removal handle must be reported, not dropped; got ${JSON.stringify(untracked.removalFailures)}`,
  );
  assert.deepEqual(
    untracked.removalFailures.map((failure) => `${failure.kind}:${failure.name}`).sort(),
    [`prompt:${PROMPT_NAME}`, `resource:${RESOURCE_NAME}`, `tool:${TOOL_NAME}`],
    'the report must name every registration that could not be reversed',
  );
  for (const failure of untracked.removalFailures) {
    assert.match(failure.target, /^session-\d+$/, 'the report must name the target that could not be reversed');
    assert.match(
      failure.error,
      /removal handle/i,
      'the report must say WHY it could not be reversed, not just that something happened',
    );
  }
  assert.equal(
    untracked.registrationsRemoved,
    15,
    'the removable targets must still be cleaned when one session hands back no handles',
  );
  for (const session of sessions) {
    await assertNotServing(session, 'after a deactivate where another session returned no handles');
  }
  console.log('  ok a registration with no removal handle is reported instead of silently dropped');

  pluginManager.detachSessionServer(handleless);

  // Uninstall is the same exposure by another route.
  await pluginManager.activate(pluginId, { actor: 'deactivate_regression' });
  for (const session of sessions) {
    await assertServing(session, 'before uninstall');
  }
  const uninstalled = await pluginManager.uninstall(pluginId, { actor: 'deactivate_regression' });
  assert.equal(uninstalled.uninstalled, true, 'uninstall must report success');
  assert.deepEqual(uninstalled.removalFailures, [], 'no session should have refused removal on uninstall');
  assert.equal(uninstalled.registrationsRemoved, 15, 'uninstall must withdraw every registration from every target');
  for (const session of sessions) {
    await assertNotServing(session, 'after uninstall');
  }
  console.log('  ok uninstall removed all three capabilities from every connected session');

  // Two static resources sharing a NAME at different URIs, plus a template of
  // the same name. All three are legal — the SDK keys static resources by URI
  // and templates by name — but the handles were tracked in a map keyed by NAME,
  // so each new handle overwrote the last. Only the final registration was ever
  // removed; the earlier ones stayed listed and readable after a deactivate that
  // reported no failures at all, and re-activation then failed forever with
  // "Resource ... is already registered".
  const dupInstalled = await pluginManager.install(dupFixtureRoot, { actor: 'deactivate_regression' });
  const dupPluginId = dupInstalled.pluginId;

  const assertDupServing = async (session, when) => {
    for (const [uri, expected] of [
      [DUP_URI_ONE, 'dup-one'],
      [DUP_URI_TWO, 'dup-two'],
      [DUP_TEMPLATE_URI, 'dup-template'],
    ]) {
      const read = await session.client.readResource({ uri });
      assert.equal(read.contents[0].text, expected, `${session.label}: ${uri} must be readable ${when}`);
    }
  };
  const assertDupNotServing = async (session, when) => {
    const listed = (await session.client.listResources()).resources.map((resource) => resource.uri);
    assert.deepEqual(
      listed.filter((uri) => uri === DUP_URI_ONE || uri === DUP_URI_TWO),
      [],
      `${session.label}: every same-named resource must be gone from resources/list ${when}`,
    );
    for (const uri of [DUP_URI_ONE, DUP_URI_TWO, DUP_TEMPLATE_URI]) {
      await assertDenied(session.client.readResource({ uri }), `${session.label}: reading ${uri} must fail ${when}`);
    }
  };

  await pluginManager.activate(dupPluginId, { actor: 'deactivate_regression' });
  for (const session of sessions) {
    await assertDupServing(session, 'while the same-name plugin is active');
  }

  const dupDeactivated = await pluginManager.deactivate(dupPluginId, { actor: 'deactivate_regression' });
  for (const session of sessions) {
    await assertDupNotServing(session, 'after deactivating the same-name plugin');
  }
  assert.deepEqual(
    dupDeactivated.removalFailures,
    [],
    'no session should have refused removal of a same-named resource',
  );
  // 3 resources x (template + 4 sessions). A name is not a key: three
  // registrations sharing one name are three handles, not one.
  assert.equal(
    dupDeactivated.registrationsRemoved,
    15,
    `every same-named registration must be withdrawn; got ${dupDeactivated.registrationsRemoved}`,
  );

  // Re-activation is the proof that the URIs, not just the name, were vacated.
  await pluginManager.activate(dupPluginId, { actor: 'deactivate_regression' });
  for (const session of sessions) {
    await assertDupServing(session, 'after re-activating the same-name plugin');
  }
  await pluginManager.uninstall(dupPluginId, { actor: 'deactivate_regression' });
  for (const session of sessions) {
    await assertDupNotServing(session, 'after uninstalling the same-name plugin');
  }
  console.log('  ok resources sharing one name across different URIs are each removed');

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
