'use strict';

// THE TWO CLAIMS VERBS, DRIVEN END TO END.
//
// mcp_od_claims_pending reads the staging store. mcp_od_claims_assert encodes a staged batch and
// POSTs it to a collector, awaiting the answer and reporting what it was. Both are registered by
// the HOST onto each session server rather than by a plugin, because both need something a plugin
// cannot have: the store lives in this process and plugin bundles may not import server-root code,
// and asserting opens an outbound connection, which is not a probe's business.
//
// FOUR PROPERTIES THIS SUITE EXISTS FOR, each of them a way the feature could be quietly wrong:
//
//   1. A DISABLED EXPORT SAYS SO. The flag is off by default, so the common first experience is
//      calling assert and having nothing happen. It must explain itself and name the variable,
//      rather than returning a success envelope having sent nothing.
//   2. A FAILED EXPORT KEEPS THE BATCH. The only recovery is to assert again, which is safe
//      because a claim id is a content hash — so dropping the batch on failure would turn a
//      retryable problem into lost findings.
//   3. A PARTIAL SUCCESS IS REPORTED AS PARTIAL. A collector may accept some records and reject
//      others, and it signals that in a field whose rejected count is a DECIMAL STRING. Reported
//      as success, a half-ingested batch looks whole.
//   4. ASSERT DOES NOT CLAIM TO BE READ-ONLY. Its annotations describe what it does — open a
//      connection to another host — because an annotation that understates a capability is the
//      kind of false reassurance this project has already retired a flag for.

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const { listenEphemeral } = require('./helpers/ephemeral');
const claims = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'claims.js'));
const sinkModule = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'sink.js'));
const toolsModule = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'tools.js'));
const runtimeModule = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'runtime.js'));

const { ALIAS_KEYS, CLAIM_CONFIDENCE, aliasKey, buildClaimBatch } = claims;
const { createDiscoveryClaimStore } = sinkModule;
const { registerDiscoveryClaimTools, CLAIM_SEMCONV_VERSION } = toolsModule;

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

function stubServer() {
  const tools = new Map();
  return {
    tools,
    registerTool(name, config, handler) {
      tools.set(name, { config, handler });
      return { remove() {} };
    },
    call(name, args, extra) {
      const entry = tools.get(name);
      assert.ok(entry, `${name} was not registered`);
      return entry.handler(args, extra ?? {});
    },
  };
}

function batchFor(hostId, toolName = 'mcp_od_probe') {
  return buildClaimBatch({
    // The asserter must name the tool this batch will be staged under: the host validator refuses
    // a claim that attributes itself to anything else, so a fixture cannot hardcode one spelling.
    asserter: `mcp-open-discovery/${toolName}`,
    asserted_at: new Date().toISOString(),
    drafts: [
      {
        type: 'observed',
        subject: [aliasKey(ALIAS_KEYS.zabbixHostId, hostId, 'zbx1')],
        predicate: 'present_in_monitoring',
        value: true,
        confidence: CLAIM_CONFIDENCE.zabbixApi,
        evidence_ref: 'zabbix:host.get',
      },
    ],
  });
}

const IDENTITY = { name: 'mcp-open-discovery', version: '3.0.0-test', instanceId: 'instance-under-test' };

function setup(config, store = createDiscoveryClaimStore()) {
  const server = stubServer();
  registerDiscoveryClaimTools(server, { store, config, identity: IDENTITY });
  return { server, store };
}

function textOf(response) {
  return response.content.map((entry) => entry.text).join('\n');
}

async function main() {
  // -----------------------------------------------------------------------------------------------
  // 1. Registration and honest annotations.
  // -----------------------------------------------------------------------------------------------

  await check('both verbs register', async () => {
    const { server } = setup({ enabled: false, endpoint: null, logsEndpoint: null, exportTimeoutMs: 1000 });
    assert.deepEqual([...server.tools.keys()].sort(), ['mcp_od_claims_assert', 'mcp_od_claims_pending']);
  });

  await check('pending is annotated read-only and closed-world', async () => {
    const { server } = setup({ enabled: false, endpoint: null, logsEndpoint: null, exportTimeoutMs: 1000 });
    const annotations = server.tools.get('mcp_od_claims_pending').config.annotations;
    assert.equal(annotations.readOnlyHint, true);
    assert.equal(annotations.openWorldHint, false, 'reading a local buffer touches no other host');
  });

  await check('assert does NOT claim to be read-only, and says it is open-world', async () => {
    const { server } = setup({ enabled: false, endpoint: null, logsEndpoint: null, exportTimeoutMs: 1000 });
    const annotations = server.tools.get('mcp_od_claims_assert').config.annotations;
    assert.equal(annotations.readOnlyHint, false, 'asserting sends findings to another host');
    assert.equal(annotations.openWorldHint, true);
    assert.equal(annotations.destructiveHint, false);
  });

  await check('the semconv version is pinned in code, not read from the environment', async () => {
    assert.match(CLAIM_SEMCONV_VERSION, /^\d+\.\d+\.\d+$/);
    // A per-deployment knob here would split one entity across two deployments on any attribute
    // rename, so the pin is deliberately not configurable.
    assert.equal('CLAIMS_SEMCONV_VERSION' in process.env, false);
  });

  // -----------------------------------------------------------------------------------------------
  // 2. pending.
  // -----------------------------------------------------------------------------------------------

  await check('pending with nothing staged explains how to stage something', async () => {
    const { server } = setup({ enabled: false, endpoint: null, logsEndpoint: null, exportTimeoutMs: 1000 });
    const response = await server.call('mcp_od_claims_pending', { response_format: 'markdown' });
    assert.equal(response.isError, undefined);
    assert.match(textOf(response), /No claims are staged/);
  });

  await check('pending lists open batches with their contributors', async () => {
    const { server, store } = setup({ enabled: false, endpoint: null, logsEndpoint: null, exportTimeoutMs: 1000 });
    store.stage('sweep', 'mcp_od_zabbix_host_discover', batchFor('10084', 'mcp_od_zabbix_host_discover'));
    store.stage('sweep', 'mcp_od_snmp_discover', batchFor('10085', 'mcp_od_snmp_discover'));
    const response = await server.call('mcp_od_claims_pending', { response_format: 'json' });
    assert.equal(response.structuredContent.batches.length, 1);
    assert.deepEqual(response.structuredContent.batches[0].contributors, [
      'mcp_od_zabbix_host_discover',
      'mcp_od_snmp_discover',
    ]);
    assert.equal(response.structuredContent.batches[0].claimCount, 2);
  });

  await check('pending with a batch id returns the claims in full', async () => {
    const { server, store } = setup({ enabled: false, endpoint: null, logsEndpoint: null, exportTimeoutMs: 1000 });
    store.stage('sweep', 'mcp_od_zabbix_host_discover', batchFor('10084', 'mcp_od_zabbix_host_discover'));
    const response = await server.call('mcp_od_claims_pending', { batch_id: 'sweep', response_format: 'json' });
    assert.equal(response.structuredContent.claim_count, 1);
    assert.equal(response.structuredContent.entity_count, 1);
    assert.equal(response.structuredContent.claims[0].predicate, 'present_in_monitoring');
  });

  await check('pending for an unknown batch is an error naming what IS open', async () => {
    const { server, store } = setup({ enabled: false, endpoint: null, logsEndpoint: null, exportTimeoutMs: 1000 });
    store.stage('real-batch', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
    const response = await server.call('mcp_od_claims_pending', { batch_id: 'typo', response_format: 'markdown' });
    // An empty success here would read as "that probe found nothing", which is a different and
    // much more misleading statement than "there is no such batch".
    assert.equal(response.isError, true);
    assert.match(textOf(response), /real-batch/);
  });

  // -----------------------------------------------------------------------------------------------
  // 3. assert: the refusals, which are the common first experience.
  // -----------------------------------------------------------------------------------------------

  await check('assert with export disabled refuses and names the variable', async () => {
    const { server, store } = setup({
      enabled: false,
      endpoint: 'http://c:4318',
      logsEndpoint: null,
      exportTimeoutMs: 1000,
    });
    store.stage('default', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
    const response = await server.call('mcp_od_claims_assert', { response_format: 'markdown' });
    assert.equal(response.isError, true);
    assert.match(textOf(response), /CLAIMS_ENABLED/);
    assert.match(textOf(response), /mcp_od_claims_pending/, 'it should say the claims are still reviewable');
    assert.equal(store.get('default').claims.length, 1, 'a refusal must not consume the batch');
  });

  await check('assert with no endpoint refuses and names both variables', async () => {
    const { server, store } = setup({ enabled: true, endpoint: null, logsEndpoint: null, exportTimeoutMs: 1000 });
    store.stage('default', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
    const response = await server.call('mcp_od_claims_assert', { response_format: 'markdown' });
    assert.equal(response.isError, true);
    assert.match(textOf(response), /CLAIMS_OTLP_ENDPOINT/);
    assert.match(textOf(response), /CLAIMS_OTLP_LOGS_ENDPOINT/);
  });

  await check('assert with nothing staged says so rather than exporting an empty payload', async () => {
    const { server } = setup({ enabled: true, endpoint: 'http://c:4318', logsEndpoint: null, exportTimeoutMs: 1000 });
    const response = await server.call('mcp_od_claims_assert', { response_format: 'markdown' });
    assert.equal(response.isError, true);
    assert.match(textOf(response), /[Nn]othing staged/);
  });

  // -----------------------------------------------------------------------------------------------
  // 4. assert against a stub collector.
  // -----------------------------------------------------------------------------------------------

  const received = [];
  let nextResponse = { status: 200, body: {} };
  const collector = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      received.push({
        url: request.url,
        contentType: request.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      response.writeHead(nextResponse.status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(nextResponse.body));
    });
  });
  const port = await listenEphemeral(collector);
  const base = `http://127.0.0.1:${port}`;

  try {
    await check('a successful assert reports acceptance and clears the batch', async () => {
      received.length = 0;
      nextResponse = { status: 200, body: {} };
      const { server, store } = setup({ enabled: true, endpoint: base, logsEndpoint: null, exportTimeoutMs: 5000 });
      store.stage('sweep', 'mcp_od_probe', batchFor('10084', 'mcp_od_probe'));
      store.stage('sweep', 'mcp_od_probe_two', batchFor('10085', 'mcp_od_probe_two'));
      const response = await server.call('mcp_od_claims_assert', { batch_id: 'sweep', response_format: 'json' });
      assert.equal(response.isError, undefined);
      assert.equal(response.structuredContent.outcome, 'success');
      assert.equal(response.structuredContent.claim_count, 2);
      assert.equal(response.structuredContent.cleared, true);
      assert.equal(store.get('sweep'), null, 'a cleared batch is gone');
      // v1/logs resolved relative to the base, so a mount prefix would have survived.
      assert.equal(received[0].url, '/v1/logs');
      assert.equal(received[0].contentType, 'application/json');
    });

    await check('the exported payload carries the pinned schema and the event name', async () => {
      received.length = 0;
      nextResponse = { status: 200, body: {} };
      const { server, store } = setup({ enabled: true, endpoint: base, logsEndpoint: null, exportTimeoutMs: 5000 });
      store.stage('default', 'mcp_od_probe', batchFor('10084', 'mcp_od_probe'));
      await server.call('mcp_od_claims_assert', { response_format: 'json' });
      const payload = JSON.parse(received[0].body);
      const resourceLogs = payload.resourceLogs[0];
      assert.equal(resourceLogs.schemaUrl, `https://opentelemetry.io/schemas/${CLAIM_SEMCONV_VERSION}`);
      assert.equal(resourceLogs.scopeLogs[0].logRecords[0].eventName, 'openesm.claim.asserted');
      const attributes = Object.fromEntries(
        resourceLogs.resource.attributes.map((entry) => [entry.key, entry.value.stringValue]),
      );
      assert.equal(attributes['vendor:zabbix.hostid'], '10084');
      assert.equal(attributes['service.instance.id'], 'instance-under-test');
      assert.equal(received[0].body.includes('tenant'), false, 'tenancy belongs to the credential, never the payload');
    });

    await check('keep:true leaves the batch staged after success', async () => {
      nextResponse = { status: 200, body: {} };
      const { server, store } = setup({ enabled: true, endpoint: base, logsEndpoint: null, exportTimeoutMs: 5000 });
      store.stage('keepme', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
      const response = await server.call('mcp_od_claims_assert', {
        batch_id: 'keepme',
        keep: true,
        response_format: 'json',
      });
      assert.equal(response.structuredContent.cleared, false);
      assert.equal(store.get('keepme').claims.length, 1);
    });

    await check('a partial success is reported as partial, with the count', async () => {
      nextResponse = {
        status: 200,
        body: { partialSuccess: { rejectedLogRecords: '1', errorMessage: 'one bad record' } },
      };
      const { server, store } = setup({ enabled: true, endpoint: base, logsEndpoint: null, exportTimeoutMs: 5000 });
      store.stage('partial', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
      store.stage('partial', 'mcp_od_probe', batchFor('2', 'mcp_od_probe'));
      const response = await server.call('mcp_od_claims_assert', { batch_id: 'partial', response_format: 'json' });
      assert.equal(response.structuredContent.outcome, 'partial');
      // A partial leaves the batch staged: the rejected records are not retryable, but the batch is
      // the only record of what they were, so discarding it would leave a count and nothing to look at.
      assert.equal(response.structuredContent.cleared, false);
      assert.ok(store.get('partial'), 'a partially-accepted batch must remain inspectable');
      // The rejected count arrives as a decimal string; a truthiness or numeric-equality test on it
      // would misreport a half-ingested batch as whole.
      assert.equal(response.structuredContent.rejected, 1);
      // The human summary lives on the markdown branch; the json branch carries the structure.
      const markdown = await server.call('mcp_od_claims_assert', { batch_id: 'partial', response_format: 'markdown' });
      assert.match(textOf(markdown), /accepted 1 of 2/);
    });

    await check('an accepted-with-warning response still reports success', async () => {
      nextResponse = {
        status: 200,
        body: { partialSuccess: { rejectedLogRecords: '0', errorMessage: 'deprecated attribute' } },
      };
      const { server, store } = setup({ enabled: true, endpoint: base, logsEndpoint: null, exportTimeoutMs: 5000 });
      store.stage('warned', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
      const response = await server.call('mcp_od_claims_assert', { batch_id: 'warned', response_format: 'json' });
      assert.equal(response.structuredContent.outcome, 'accepted-with-warning');
      assert.match(response.structuredContent.message, /deprecated attribute/);
    });

    await check('an answer too long to read counts as accepted, says so and KEEPS the batch', async () => {
      nextResponse = { status: 200, body: { padding: 'x'.repeat(64 * 1024) } };
      const { server, store } = setup({ enabled: true, endpoint: base, logsEndpoint: null, exportTimeoutMs: 5000 });
      store.stage('unread', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
      const response = await server.call('mcp_od_claims_assert', { batch_id: 'unread', response_format: 'json' });
      assert.equal(response.isError, undefined);
      assert.equal(response.structuredContent.outcome, 'accepted-details-unread');
      assert.equal(response.structuredContent.accepted, 1);
      assert.match(response.structuredContent.message, /longer than 65536 bytes/);
      assert.equal(response.structuredContent.cleared, false);
      assert.equal(store.get('unread').claims.length, 1, 'the answer may have rejected it, so it stays to look at');
      const markdown = await server.call('mcp_od_claims_assert', { batch_id: 'unread', response_format: 'markdown' });
      assert.match(textOf(markdown), /accepted 1 claims with a warning.*1 claims are staged/);
    });

    await check('a failed export KEEPS the batch and says retrying is safe', async () => {
      nextResponse = { status: 503, body: {} };
      const { server, store } = setup({ enabled: true, endpoint: base, logsEndpoint: null, exportTimeoutMs: 5000 });
      store.stage('failing', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
      const response = await server.call('mcp_od_claims_assert', { batch_id: 'failing', response_format: 'markdown' });
      assert.equal(response.isError, true);
      assert.match(textOf(response), /still staged/);
      assert.match(textOf(response), /safe/);
      assert.equal(
        store.get('failing').claims.length,
        1,
        'the only recovery is to assert again, so the batch must survive',
      );
    });

    await check('re-asserting the same batch sends identical claim ids', async () => {
      received.length = 0;
      nextResponse = { status: 200, body: {} };
      const { server, store } = setup({ enabled: true, endpoint: base, logsEndpoint: null, exportTimeoutMs: 5000 });
      store.stage('twice', 'mcp_od_probe', batchFor('10084', 'mcp_od_probe'));
      await server.call('mcp_od_claims_assert', { batch_id: 'twice', keep: true, response_format: 'json' });
      await server.call('mcp_od_claims_assert', { batch_id: 'twice', keep: true, response_format: 'json' });
      const idsOf = (body) =>
        JSON.parse(body)
          .resourceLogs[0].scopeLogs[0].logRecords[0].attributes.filter((entry) => entry.key === 'claim.id')
          .map((entry) => entry.value.stringValue);
      // Idempotence is a property of the identifier, so a retry is discarded downstream as a
      // duplicate rather than counted as a second observation.
      assert.deepEqual(idsOf(received[0].body), idsOf(received[1].body));
    });

    await check('a per-signal logs endpoint is used verbatim', async () => {
      received.length = 0;
      nextResponse = { status: 200, body: {} };
      const { server, store } = setup({
        enabled: true,
        endpoint: 'http://ignored.invalid:1',
        logsEndpoint: `${base}/custom/logs`,
        exportTimeoutMs: 5000,
      });
      store.stage('default', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
      await server.call('mcp_od_claims_assert', { response_format: 'json' });
      assert.equal(received[0].url, '/custom/logs');
    });

    await check("a caller's cancellation is forwarded to the export", async () => {
      nextResponse = { status: 200, body: {} };
      const { server, store } = setup({ enabled: true, endpoint: base, logsEndpoint: null, exportTimeoutMs: 5000 });
      store.stage('cancel', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
      const controller = new AbortController();
      controller.abort();
      const response = await server.call(
        'mcp_od_claims_assert',
        { batch_id: 'cancel', response_format: 'markdown' },
        { signal: controller.signal },
      );
      assert.equal(response.isError, true, 'an abandoned call must abandon its export');
      assert.ok(store.get('cancel'), 'and must keep the batch');
    });

    await check('an extra without a signal is handled rather than crashing', async () => {
      nextResponse = { status: 200, body: {} };
      const { server, store } = setup({ enabled: true, endpoint: base, logsEndpoint: null, exportTimeoutMs: 5000 });
      store.stage('nosignal', 'mcp_od_probe', batchFor('1', 'mcp_od_probe'));
      const response = await server.call('mcp_od_claims_assert', { batch_id: 'nosignal', response_format: 'json' }, {});
      assert.equal(response.structuredContent.outcome, 'success');
    });
  } finally {
    await new Promise((resolve) => collector.close(resolve));
  }

  // -----------------------------------------------------------------------------------------------
  // 5. The unconfigured path, which is what a one-shot and the sandbox child both see.
  // -----------------------------------------------------------------------------------------------

  await check('an unconfigured runtime registers no tools and offers no sink', async () => {
    runtimeModule.resetDiscoveryClaims();
    const server = stubServer();
    assert.equal(runtimeModule.registerDiscoveryClaimToolsOn(server), 'unconfigured');
    assert.equal(server.tools.size, 0);
    assert.equal(
      runtimeModule.getDiscoveryClaimSink(),
      undefined,
      'no sink means the seam advertises no flags and observes nothing',
    );
    assert.equal(runtimeModule.getDiscoveryClaimStore(), null);
  });

  await check('configuring the runtime makes both the sink and the tools available', async () => {
    runtimeModule.configureDiscoveryClaims({
      config: { enabled: false, endpoint: null, logsEndpoint: null, exportTimeoutMs: 1000 },
      identity: IDENTITY,
    });
    const server = stubServer();
    assert.equal(runtimeModule.registerDiscoveryClaimToolsOn(server), 'registered');
    assert.equal(server.tools.size, 2);
    assert.ok(runtimeModule.getDiscoveryClaimSink());
    assert.ok(runtimeModule.getDiscoveryClaimStore());
    runtimeModule.resetDiscoveryClaims();
  });

  if (failures > 0) {
    console.error(`FAIL test_discovery_claims_tools (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_discovery_claims_tools (a disabled export explains itself, a failed one keeps the batch)');
}

main().catch((error) => {
  console.error(
    'FAIL test_discovery_claims_tools (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
