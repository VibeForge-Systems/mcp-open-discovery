'use strict';

// WHAT THE HOST KEEPS OF A CLAIM, AND WHAT IT DECIDES FOR ITSELF.
//
// A batch arrives from a plugin, possibly from a contained process. The host sets the id, checks the
// times against the call, limits the confidence, records the plugin and the caller, and bounds how
// much is kept: per claim, per store, and in the list of refusals. An export removes what it sent
// and nothing that was staged while it was under way.

const assert = require('node:assert/strict');
const path = require('node:path');
const v8 = require('node:v8');
const vm = require('node:vm');

const { startHttp } = require('./helpers/http_fixture.js');

const DIST = path.resolve(__dirname, '..', 'dist-ts', 'src');
const claims = require(path.join(DIST, 'discovery-claims', 'claims.js'));
const validate = require(path.join(DIST, 'discovery-claims', 'validate.js'));
const sinks = require(path.join(DIST, 'discovery-claims', 'sink.js'));
const runtime = require(path.join(DIST, 'discovery-claims', 'runtime.js'));
const { registerDiscoveryClaimTools } = require(path.join(DIST, 'discovery-claims', 'tools.js'));
const { applyCapturedRegistrations } = require(path.join(DIST, 'plugins', 'plugin-loader.js'));

v8.setFlagsFromString('--expose-gc');
const collectGarbage = vm.runInNewContext('gc');

const TOOL = 'mcp_od_probe';
const { MAX_CLAIM_BYTES, MAX_CLAIM_TIME_SKEW_MS, MAX_REJECTIONS } = validate;

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.stack}`);
  }
}

function batchOf(hosts, { tool = TOOL, value = true, at = new Date().toISOString() } = {}) {
  return claims.buildClaimBatch({
    asserter: `mcp-open-discovery/${tool}`,
    asserted_at: at,
    drafts: hosts.map((host) => ({
      type: 'observed',
      subject: [claims.aliasKey(claims.ALIAS_KEYS.zabbixHostId, host, 'zbx1')],
      predicate: 'present',
      value,
      confidence: 0.9,
      evidence_ref: 'test:probe',
    })),
  });
}

function hostsOf(batch) {
  return (batch?.claims ?? []).map((claim) => claim.subject[0].value).sort();
}

function range(count, from = 1) {
  return Array.from({ length: count }, (_, index) => String(from + index));
}

/** The export tools over a store, and a collector that waits until it is told to answer. */
async function withCollector(fn) {
  const waiting = [];
  const collector = await startHttp((res, hit) => waiting.push({ res, hit }));
  const store = sinks.createDiscoveryClaimStore();
  const tools = new Map();
  registerDiscoveryClaimTools(
    { registerTool: (name, _config, handler) => tools.set(name, handler) },
    {
      store,
      config: { enabled: true, endpoint: collector.url, logsEndpoint: null, exportTimeoutMs: 20_000, headers: {} },
      identity: { name: 'mcp-open-discovery', version: '0.0.0', instanceId: 'test' },
    },
  );
  const call = async (name, args) => tools.get(name)({ response_format: 'json', ...args }, {});
  const arrived = async () => {
    while (!waiting.length) await new Promise((resolve) => setTimeout(resolve, 5));
    const { res, hit } = waiting.shift();
    const sent = JSON.parse(hit.body).resourceLogs.flatMap((logs) => logs.scopeLogs[0].logRecords).length;
    return {
      sent,
      answer(status, body = {}) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      },
    };
  };
  try {
    await fn({ store, arrived, assertBatch: (args) => call('mcp_od_claims_assert', args), call });
  } finally {
    await collector.close();
  }
}

async function exporting() {
  await check('a claim staged while an export waits is still staged after it, and the counts say so', () =>
    withCollector(async ({ store, arrived, assertBatch, call }) => {
      store.stage('b', TOOL, batchOf(['1', '2']));
      const pending = assertBatch({ batch_id: 'b' });
      const request = await arrived();
      store.stage('b', TOOL, batchOf(['3']));
      request.answer(200);
      const { structuredContent: report } = await pending;

      assert.equal(request.sent, 2);
      assert.equal(report.claim_count, request.sent);
      assert.equal(report.accepted, 2);
      assert.equal(report.remaining, 1);
      assert.equal(report.cleared, true);
      assert.deepEqual(hostsOf(store.get('b')), ['3']);
      assert.equal(store.size(), 1);

      const listed = await call('mcp_od_claims_pending', {});
      assert.equal(listed.structuredContent.batches[0].claimCount, 1);
      const next = assertBatch({ batch_id: 'b' });
      const second = await arrived();
      assert.equal(second.sent, 1);
      second.answer(200);
      assert.equal((await next).structuredContent.remaining, 0);
      assert.equal(store.get('b'), null, 'an empty batch is not left behind');
    }),
  );

  await check('two exports of one batch at once remove each claim once', () =>
    withCollector(async ({ store, arrived, assertBatch }) => {
      store.stage('b', TOOL, batchOf(['1', '2']));
      const first = assertBatch({ batch_id: 'b' });
      const one = await arrived();
      const second = assertBatch({ batch_id: 'b' });
      const two = await arrived();
      one.answer(200);
      await first;
      store.stage('b', TOOL, batchOf(['3']));
      two.answer(200);
      assert.equal((await second).structuredContent.remaining, 1);
      assert.deepEqual(hostsOf(store.get('b')), ['3']);
      assert.equal(store.size(), 1);
    }),
  );

  await check('a failed or partial export removes nothing, and says what is there', () =>
    withCollector(async ({ store, arrived, assertBatch }) => {
      store.stage('b', TOOL, batchOf(['1', '2']));
      const failing = assertBatch({ batch_id: 'b' });
      (await arrived()).answer(503);
      assert.equal((await failing).isError, true);
      assert.equal(store.get('b').claims.length, 2);

      const partial = assertBatch({ batch_id: 'b' });
      const request = await arrived();
      store.stage('b', TOOL, batchOf(['3']));
      request.answer(200, { partialSuccess: { rejectedLogRecords: '1', errorMessage: 'one was refused' } });
      const { structuredContent: report } = await partial;
      assert.deepEqual([report.claim_count, report.accepted, report.rejected, report.remaining], [2, 1, 1, 3]);
      assert.equal(report.cleared, false);
    }),
  );

  await check('a claim refused during an export is not forgotten when the export clears the batch', () =>
    withCollector(async ({ store, arrived, assertBatch }) => {
      store.stage('b', TOOL, batchOf(['1']));
      const pending = assertBatch({ batch_id: 'b' });
      const request = await arrived();
      store.stage('b', TOOL, batchOf(['2'], { tool: 'mcp_od_other' }));
      request.answer(200);
      await pending;
      assert.equal(store.get('b').dropped, 1);
      assert.equal(store.get('b').rejections.length, 1);
    }),
  );
}

async function bounds() {
  await check('a claim over the size limit is refused by name, and the ones beside it are kept', () => {
    // Each string is inside its own limit: it is the claim as a whole that is too large.
    const large = Object.fromEntries(range(40).map((key) => [key, 'x'.repeat(2048)]));
    const payload = batchOf(['1', '2', '3']);
    payload.claims[1].value = large;
    const store = sinks.createDiscoveryClaimStore();
    const staged = store.stage('b', TOOL, payload);
    assert.deepEqual(hostsOf(staged), ['1', '3']);
    assert.equal(staged.dropped, 1);
    assert.match(staged.rejections[0].reason, new RegExp(`^claim too large: \\d+ bytes, .* ${MAX_CLAIM_BYTES}$`));
  });

  await check('a claim just inside the size limit is kept', () => {
    const payload = batchOf(['1'], { value: Object.fromEntries(range(30).map((key) => [key, 'x'.repeat(2048)])) });
    assert.equal(sinks.createDiscoveryClaimStore().stage('b', TOOL, payload).claims.length, 1);
  });

  await check('the list of refusals never exceeds its maximum, keeps the latest, and counts the rest', () => {
    const store = sinks.createDiscoveryClaimStore();
    for (let round = 0; round < 5; round += 1) {
      const staged = store.stage('b', TOOL, batchOf(range(200), { tool: `mcp_od_other_${round}` }));
      assert.ok(staged.rejections.length <= MAX_REJECTIONS, `${staged.rejections.length} refusals are listed`);
      assert.equal(staged.rejections.length + staged.rejectionsDropped, (round + 1) * 200);
      assert.equal(staged.dropped, (round + 1) * 200);
    }
    const last = store.get('b').rejections.at(-1);
    assert.equal(last.index, 199);
    assert.match(last.reason, /mcp_od_other_4/);
  });

  await check('a refusal does not repeat an unbounded text from the producer', () => {
    const payload = batchOf(['1']);
    payload.claims[0]['k'.repeat(1_000_000)] = 1;
    const [refusal] = sinks.createDiscoveryClaimStore().stage('b', TOOL, payload).rejections;
    assert.ok(refusal.reason.length < 400, `${refusal.reason.length} characters`);
  });

  await check('all batches together stay inside the byte limit, and what was removed is counted', () => {
    const store = sinks.createDiscoveryClaimStore();
    const value = Object.fromEntries(range(30).map((key) => [key, 'x'.repeat(2048)]));
    for (let index = 0; index < 5; index += 1) store.stage(`b${index}`, TOOL, batchOf(range(100), { value }));
    const kept = store.list().flatMap(({ batchId }) => store.get(batchId).claims);
    const bytes = kept.reduce((total, claim) => total + Buffer.byteLength(JSON.stringify(claim)), 0);
    assert.ok(bytes <= sinks.MAX_STAGED_BYTES, `${bytes} bytes are staged`);
    assert.ok(store.get('b4'), 'the newest batch was removed');
    assert.equal(kept.length + store.evicted().claims, 500);
    assert.equal(store.size(), kept.length);
  });

  await check('a batch that fills up keeps what it has and refuses the rest with a reason', () => {
    const store = sinks.createDiscoveryClaimStore();
    let staged;
    for (let round = 0; round < 5; round += 1) staged = store.stage('b', TOOL, batchOf(range(2048, round * 2048)));
    assert.equal(staged.claims.length, 8192);
    assert.equal(staged.dropped, 2048);
    assert.match(staged.rejections.at(-1).reason, /the batch is full, so 2048 claims were not staged/);
  });

  await check('a stored claim shares no memory with the payload it came from', () => {
    const store = sinks.createDiscoveryClaimStore();
    const held = () => {
      collectGarbage();
      collectGarbage();
      return process.memoryUsage().heapUsed;
    };
    const before = held();
    for (let index = 0; index < 20; index += 1) {
      // A new string each time, of which only the first 2,048 characters are kept. It is made without
      // a Buffer: memory outside the heap is given back later, at a time that depends on the load.
      store.stage(
        'b',
        TOOL,
        batchOf([String(index)], { value: JSON.parse(`"${String(index % 10).repeat(8 * 1024 * 1024)}"`) }),
      );
    }
    const grown = (held() - before) / 1024 / 1024;
    assert.equal(store.size(), 20);
    // Kept whole, the values are 160 MiB. The last one or two may still be on the stack when this runs.
    assert.ok(grown < 32, `${grown.toFixed(1)} MiB are held for 20 short claims`);
  });
}

async function provenance() {
  await check('two producers cannot write the same claim id', () => {
    const store = sinks.createDiscoveryClaimStore();
    const at = new Date().toISOString();
    const victim = batchOf(['1'], { tool: 'mcp_od_first', at });
    const copy = batchOf(['1'], { tool: 'mcp_od_second', at });
    copy.claims[0].claim_id = victim.claims[0].claim_id;
    const first = store.stage('b', 'mcp_od_first', victim, { producer: 'first@1.0.0' }).claims[0];
    const second = store.stage('b', 'mcp_od_second', copy, { producer: 'second@1.0.0' }).claims[1];
    assert.notEqual(second.claim_id, first.claim_id);

    // The same tool name, served by another plugin later on.
    const later = store.stage('c', 'mcp_od_first', victim, { producer: 'other@1.0.0' }).claims[0];
    assert.notEqual(later.claim_id, first.claim_id);
    // And one id for one observation, which is what makes a repeated export harmless.
    const again = store.stage('d', 'mcp_od_first', victim, { producer: 'first@1.0.0' }).claims[0];
    assert.equal(again.claim_id, first.claim_id);
  });

  await check('a claim id tells apart what a joined text would confuse', () => {
    const id = (subject, predicate) => {
      const payload = batchOf(['1'], { at: '2026-01-01T00:00:00.000Z' });
      Object.assign(payload.claims[0], { subject, predicate });
      const now = Date.parse('2026-01-01T00:00:00.000Z');
      return validate.validateClaimBatch(payload, TOOL, { receivedAt: now }).batch.claims[0].claim_id;
    };
    const name = 'host.name';
    assert.notEqual(id([{ name, value: `a,${name}=b` }], 'p'), id([{ name, value: 'a' }, { name, value: 'b' }], 'p')); // prettier-ignore
    assert.notEqual(id([{ name, value: 'a\u0000b' }], 'c'), id([{ name, value: 'a' }], 'b\u0000c'));
  });

  await check('a time outside the allowed skew is refused, both times and both directions', () => {
    const startedAt = Date.now() - 600_000;
    const receivedAt = Date.now();
    const verdict = (field, value) => {
      const payload = batchOf(['1'], { at: new Date(receivedAt).toISOString() });
      payload.claims[0][field] = value;
      return validate.validateClaimBatch(payload, TOOL, { startedAt, receivedAt });
    };
    const iso = (time) => new Date(time).toISOString();
    for (const field of ['asserted_at', 'valid_from']) {
      for (const outside of [
        iso(startedAt - MAX_CLAIM_TIME_SKEW_MS - 1),
        iso(receivedAt + MAX_CLAIM_TIME_SKEW_MS + 1),
        'yesterday',
        '1',
        '2026-10-10',
      ]) {
        const { batch, rejections } = verdict(field, outside);
        assert.equal(batch.claims.length, 0, `${field} ${outside} was kept`);
        assert.match(rejections[0].reason, /within 60 seconds of the call/);
      }
      // A long probe stamps its claims when it begins, and that is inside its own call.
      for (const inside of [iso(startedAt), iso(receivedAt), iso(startedAt - MAX_CLAIM_TIME_SKEW_MS + 1000)]) {
        assert.equal(verdict(field, inside).batch.claims.length, 1, `${field} ${inside} was refused`);
      }
    }
  });

  await check('confidence is limited to the most a scanned claim may carry', () => {
    const payload = batchOf(['1', '2']);
    payload.claims[0].confidence = 1;
    payload.claims[1].confidence = 0.3;
    const staged = sinks.createDiscoveryClaimStore().stage('b', TOOL, payload);
    assert.deepEqual(
      staged.claims.map((claim) => claim.confidence),
      [0.9, 0.3],
    );
  });

  await check('a claim says which plugin made it and who called, through the seam the server uses', async () => {
    runtime.configureDiscoveryClaims({
      config: { enabled: false, endpoint: null, logsEndpoint: null, exportTimeoutMs: 1000, headers: {} },
      identity: { name: 'x', version: '0', instanceId: 'x' },
    });
    const handlers = new Map();
    const server = { registerTool: (name, _config, handler) => handlers.set(name, handler) };
    const tool = (name, inputSchema) => ({
      name,
      config: { description: name, ...(inputSchema ? { inputSchema } : {}) },
      handler: async () => ({ content: [], _meta: claims.claimBatchMeta(batchOf(['1'], { tool: name })) }),
    });
    const tools = [tool('mcp_od_with', { target: {} }), tool('mcp_od_without')];
    const captured = { tools, resources: [], prompts: [] };
    await applyCapturedRegistrations(server, captured, undefined, runtime.getDiscoveryClaimSink('probe@1.0.0'));

    const signedIn = { authInfo: { clientId: 'app', extra: { sub: 'someone' } } };
    await handlers.get('mcp_od_with')({}, signedIn);
    await handlers.get('mcp_od_with')({}, {});
    await handlers.get('mcp_od_without')(signedIn);
    const stored = runtime.getDiscoveryClaimStore().get('default').claims;
    assert.deepEqual(
      stored.map((claim) => claim.caller),
      ['oauth:someone', 'unauthenticated', 'oauth:someone'],
    );
    assert.deepEqual([...new Set(stored.map((claim) => claim.producer))], ['probe@1.0.0']);

    // A producer has no field for either, so it cannot fill them in.
    const forged = batchOf(['1']);
    forged.claims[0].caller = 'oauth:someone-else';
    const refused = validate.validateClaimBatch(forged, TOOL);
    assert.equal(refused.batch.claims.length, 0);
    runtime.resetDiscoveryClaims();
  });

  await check("the server's copy of the caller module is the one the plugins have", () => {
    const { readFileSync } = require('node:fs');
    const root = path.resolve(__dirname, '..');
    const read = (file) => readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(read('src/runtime/caller.ts'), read('plugins/scripts/caller-canonical.ts'));
  });
}

async function main() {
  await exporting();
  await bounds();
  await provenance();
  if (failures) {
    console.error(`FAIL test_discovery_claims_staging (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_discovery_claims_staging');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
