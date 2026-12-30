'use strict';

// A CLAIM BATCH FROM A CONTAINED PROCESS, THROUGH THE REAL IPC, INTO THE HOST SINK.
//
// The architecture decides one thing explicitly about the sandbox: the EXTRACTOR runs inside the
// plugin, so the CLAIM BATCH crosses the supervisor boundary rather than the raw payload, and the
// host only encodes. The rejected alternative was a declarative mapping the supervisor evaluates,
// which keeps extractors out of the child but reintroduces a universal interpreter by the back
// door for anything non-trivial.
//
// WITHOUT THIS SUITE THAT DECISION SHIPS UNEXECUTED, and the gap is not hypothetical. Of the three
// families the exit test names, SNMP is not a shared-tier plugin at all, Proxmox is refused by
// code, and Zabbix is opt-in and runs in-process by default — so in every configuration shipped so
// far, no claim batch has ever crossed the boundary. The first routed batch would otherwise happen
// in production.
//
// WHY A FIXTURE PLUGIN RATHER THAN ZABBIX. Zabbix needs a reachable Zabbix server to produce a
// successful result, and a failed call returns an error with no claims — an arm where nothing is
// extracted proves nothing about what crosses. The fixture emits a claim batch as a LITERAL,
// which tests something stronger than routing zabbix would: that an arbitrary producer's batch
// survives the wire, with no shared code path to carry it. That is the actual contract — the
// envelope is a wire format, not a library call.
//
// The full production path is exercised: the child registers, the supervisor captures proxy
// handlers, the host re-registers them through applyCapturedRegistrations WITH the sink, and the
// call goes out over the real pipe to the real child.
//
// All fixture values are synthetic.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const { SandboxSupervisor } = require(path.join(REPO, 'dist-ts', 'src', 'sandbox', 'supervisor.js'));
const { computeSharedTierGrants } = require(path.join(REPO, 'dist-ts', 'src', 'sandbox', 'grants.js'));
const { computeDistHash } = require(path.join(REPO, 'dist-ts', 'src', 'plugins', 'integrity', 'hash-utils.js'));
const { applyCapturedRegistrations } = require(path.join(REPO, 'dist-ts', 'src', 'plugins', 'plugin-loader.js'));
const claimsModule = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'claims.js'));
const sinkModule = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'sink.js'));

const { CLAIM_BATCH_META_KEY } = claimsModule;
const { createDiscoveryClaimSink, createDiscoveryClaimStore } = sinkModule;

const FIXTURE_NAME = 'claimfixture';
const TOOL_NAME = 'mcp_od_claimfixture_probe';
const REQUEST_TIMEOUT_MS = 30000;
const SILENT = { debug() {}, info() {}, warn() {}, error() {} };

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

// Now, because the host refuses a claim whose time is not the time of the call it came from.
const OBSERVED_AT = new Date().toISOString();

/** The claim the child emits, as a literal: no shared module carries it across. */
const CHILD_CLAIM = {
  claim_id: 'fixture0000000000000000000000000a',
  type: 'observed',
  subject: [{ name: 'vendor:zabbix.hostid', value: '77001', scope: 'zbx-fixture.invalid' }],
  predicate: 'present_in_monitoring',
  value: true,
  asserter: `mcp-open-discovery/${TOOL_NAME}`,
  asserter_class: 'scanned',
  asserted_at: OBSERVED_AT,
  valid_from: OBSERVED_AT,
  confidence: 0.9,
  evidence_ref: 'fixture:probe',
  status: 'provisional',
};

function writeFixture(rootDir, zodPath) {
  const distDir = path.join(rootDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  const entry = `'use strict';
const { z } = require(${JSON.stringify(zodPath)});

module.exports.createPlugin = async (server) => {
  server.registerTool(
    ${JSON.stringify(TOOL_NAME)},
    { description: 'Emits a fixed discovery-claim batch so the IPC can be measured.', inputSchema: { target: z.string() } },
    async ({ target }) => ({
      resultType: 'complete',
      content: [{ type: 'text', text: 'fixture probed ' + String(target) }],
      _meta: {
        ${JSON.stringify(CLAIM_BATCH_META_KEY)}: {
          v: 1,
          claims: [${JSON.stringify(CHILD_CLAIM)}],
          truncated: false,
          dropped: 0,
        },
      },
    }),
  );
};
`;
  fs.writeFileSync(path.join(distDir, 'index.js'), entry, 'utf8');
  fs.writeFileSync(
    path.join(rootDir, 'mcp-plugin.json'),
    JSON.stringify(
      {
        manifestVersion: '2',
        name: FIXTURE_NAME,
        version: '1.0.0',
        entry: 'dist/index.js',
        // `.hash`: computeDistHash returns { hash, fileCount, totalBytes }, and the manifest
        // records the string. Writing the whole object passed only because the sandbox child never
        // classifies a built-in's dist.hash.
        dist: { hash: computeDistHash(distDir).hash },
        capabilities: { tools: [TOOL_NAME], resources: [], prompts: [] },
      },
      null,
      2,
    ),
    'utf8',
  );
}

function stubServer() {
  const tools = new Map();
  return {
    tools,
    registerTool(name, config, handler) {
      tools.set(name, { config, handler });
      return { remove() {} };
    },
  };
}

async function main() {
  const childEntry = path.join(REPO, 'dist-ts', 'src', 'sandbox', 'child-host.js');
  if (!fs.existsSync(childEntry)) {
    console.error(`FAIL test_discovery_claims_sandbox_ipc: ${childEntry} is missing. Run npm run build:ts.`);
    process.exit(1);
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-claims-ipc-'));
  const fixtureRoot = path.join(tempRoot, FIXTURE_NAME);
  const zodPath = require.resolve('zod', { paths: [REPO] });
  writeFixture(fixtureRoot, zodPath);

  const supervisor = new SandboxSupervisor({
    name: 'claims-ipc',
    repoRoot: REPO,
    // The fixture lives outside plugins/src, so the grant is computed with a resolver that points
    // at it. Everything else about the grant is the shipped derivation.
    computeGrants: () =>
      computeSharedTierGrants({
        repoRoot: REPO,
        plugins: [FIXTURE_NAME],
        resolvePluginRoot: () => fixtureRoot,
        derivedFsReads: [],
        derivedAuthEnvVars: [],
      }),
    envSource: {},
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    logger: SILENT,
  });

  let captured = null;
  try {
    await supervisor.start();
    captured = await supervisor.activate(FIXTURE_NAME, fixtureRoot);

    await check('the fixture activated in the child and advertised its tool', () => {
      const tool = captured.tools.find((entry) => entry.name === TOOL_NAME);
      assert.ok(tool, 'the fixture did not activate; this suite would say nothing');
    });

    await check('the child ran the handler, not the host', async () => {
      const tool = captured.tools.find((entry) => entry.name === TOOL_NAME);
      const result = await tool.handler({ target: 'synthetic-target' }, {});
      assert.equal(result.isError, undefined, `the routed call failed: ${JSON.stringify(result).slice(0, 300)}`);
      assert.match(result.content[0].text, /fixture probed synthetic-target/);
    });

    await check('the claim batch SURVIVES the supervisor boundary intact', async () => {
      const tool = captured.tools.find((entry) => entry.name === TOOL_NAME);
      const result = await tool.handler({ target: 'synthetic-target' }, {});
      const batch = result._meta?.[CLAIM_BATCH_META_KEY];
      // The decisive assertion of this file. The batch was built in another OS process, serialised
      // over a pipe, and parsed back by the host's MCP client against the tool-result schema.
      assert.ok(batch, '_meta did not survive the IPC — the claims lane cannot work for routed plugins');
      assert.equal(batch.v, 1);
      assert.equal(batch.claims.length, 1);
      assert.deepEqual(batch.claims[0], CHILD_CLAIM, 'the claim crossed with every field unchanged');
    });

    await check('a scoped alias key keeps its scope across the wire', async () => {
      const tool = captured.tools.find((entry) => entry.name === TOOL_NAME);
      const result = await tool.handler({ target: 'synthetic-target' }, {});
      const subject = result._meta[CLAIM_BATCH_META_KEY].claims[0].subject[0];
      // Scope is part of the identity; losing it on the wire would silently merge two estates.
      assert.deepEqual(subject, { name: 'vendor:zabbix.hostid', value: '77001', scope: 'zbx-fixture.invalid' });
    });

    await check('the host sink stages a batch that came from the child', async () => {
      const store = createDiscoveryClaimStore();
      const server = stubServer();
      // THE PRODUCTION PATH for a routed plugin: the supervisor's captured proxy handlers are
      // re-registered host-side through applyCapturedRegistrations with the sink, exactly as
      // applyTracked does it.
      await applyCapturedRegistrations(server, captured, undefined, createDiscoveryClaimSink({ store }));
      const registered = server.tools.get(TOOL_NAME);
      assert.ok(registered, 'the host did not re-register the routed tool');
      await registered.handler({ target: 'synthetic-target', batch_id: 'ipc-sweep' }, {});
      const staged = store.get('ipc-sweep');
      assert.ok(staged, 'the batch did not reach the host sink');
      assert.equal(staged.claims.length, 1);
      assert.deepEqual(staged.contributors, [TOOL_NAME]);
      // The child's id crosses the wire and is not used: the host sets its own.
      assert.match(staged.claims[0].claim_id, /^[0-9a-f]{32}$/);
      assert.notEqual(staged.claims[0].claim_id, CHILD_CLAIM.claim_id);
      assert.deepEqual(staged.claims[0].subject, CHILD_CLAIM.subject);
    });

    await check('the seam flags are advertised on the routed tool too', async () => {
      const server = stubServer();
      const store = createDiscoveryClaimStore();
      await applyCapturedRegistrations(server, captured, undefined, createDiscoveryClaimSink({ store }));
      const schema = server.tools.get(TOOL_NAME).config.inputSchema;
      // A routed plugin gets the flags from the HOST registration, so a sandboxed probe is no
      // harder to dry-run than an in-process one.
      assert.deepEqual(Object.keys(schema).sort(), ['action_id', 'batch_id', 'dry_run', 'target']);
    });

    await check('dry_run suppresses staging for a routed call as well', async () => {
      const server = stubServer();
      const store = createDiscoveryClaimStore();
      await applyCapturedRegistrations(server, captured, undefined, createDiscoveryClaimSink({ store }));
      await server.tools.get(TOOL_NAME).handler({ target: 'synthetic-target', dry_run: true, batch_id: 'dry' }, {});
      assert.equal(store.get('dry'), null);
      assert.equal(store.size(), 0);
    });

    await check('the injected flags never reach the child', async () => {
      const server = stubServer();
      const store = createDiscoveryClaimStore();
      await applyCapturedRegistrations(server, captured, undefined, createDiscoveryClaimSink({ store }));
      // The child validates the call against the schema the PLUGIN declared, so a leaked flag
      // would either be stripped silently or refused there. The observable proof that it was
      // removed host-side is that the call succeeds and the echoed target is intact.
      const result = await server.tools
        .get(TOOL_NAME)
        .handler({ target: 'synthetic-target', dry_run: false, action_id: 'act-9', batch_id: 'flags' }, {});
      assert.equal(result.isError, undefined, 'the routed call was refused — a flag probably reached the child');
      assert.match(result.content[0].text, /fixture probed synthetic-target/);
    });

    await check('the child is a different process from the host', async () => {
      assert.ok(supervisor.pid, 'no child pid: the plugin may have run in-process after all');
      assert.notEqual(supervisor.pid, process.pid, 'the fixture must not have run in this process');
    });
  } finally {
    await supervisor.stop().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  if (failures > 0) {
    console.error(`FAIL test_discovery_claims_sandbox_ipc (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_discovery_claims_sandbox_ipc (a claim batch crosses the real IPC and reaches the host sink)');
}

main().catch((error) => {
  console.error(
    'FAIL test_discovery_claims_sandbox_ipc (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
