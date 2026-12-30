'use strict';

// THE OTLP ENCODING, CHECKED AGAINST THE PROTOCOL RATHER THAN AGAINST ITSELF.
//
// This server encodes OTLP/HTTP+JSON by hand instead of using the OpenTelemetry SDK. That is
// forced: a claim's identifying keys belong at RESOURCE level and one probe asserts claims about
// many entities, while in the JS Logs SDK the resource is a LoggerProvider constructor option and
// the emit call takes none — so the SDK cannot express per-entity resources at all. Hand-rolling
// also costs nothing in dependencies, since global fetch is not a module and therefore cannot
// enter the sandbox child's measured package graph.
//
// WHAT IT COSTS IS THE REASON THIS SUITE IS SHAPED THE WAY IT IS. The protobuf-JSON mapping is
// strict and drift is SILENT AT THE RECEIVER:
//
//   "OTLP/JSON receivers MUST ignore message fields with unknown names and MUST unmarshal the
//   message as if the unknown field was not present."
//
// So a single misspelling — resourceLogs written as resource_logs — decodes to an EMPTY request,
// and a conforming collector answers HTTP 200 with partial_success unset, which is byte-identical
// to total success. The assert tool would report success and nothing would be ingested.
//
// A STUB RECEIVER CANNOT DETECT THAT, and this is the central design point of this file. A stub
// written by the encoder's author asserts the encoder against that author's own reading of the
// mapping — the same reading that produced the encoder. It proves self-consistency and nothing
// else. So the oracle here is a JSON Schema TRANSCRIBED FROM THE UPSTREAM PROTO
// (opentelemetry/proto/logs/v1/logs.proto and collector/logs/v1/logs_service.proto) with
// additionalProperties disallowed at every level, validated with ajv. Under that schema an unknown
// or snake_case key is a hard failure instead of a field a receiver would quietly ignore.
//
// Three layers, because no one of them is sufficient:
//   1. the schema below      -> proves the MAPPING  (runs here, no daemon)
//   2. the stub receiver     -> proves the TRANSPORT and the response decode (runs here)
//   3. a real collector      -> proves ACCEPTANCE (a manual-stage gate check; a live service
//                               cannot run in the commit or push lane by the bar's own scope rule)

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const Ajv = require('ajv');

const REPO = path.resolve(__dirname, '..');
const { listenEphemeral } = require('./helpers/ephemeral');
const claims = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'claims.js'));
const otlp = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'otlp.js'));
const validation = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'validate.js'));

const { ALIAS_KEYS, CLAIM_CONFIDENCE, aliasKey, buildClaimBatch } = claims;
const {
  decodeExportResponse,
  encodeClaimBatch,
  endpointCarriesCredentials,
  exportClaimBatch,
  redactEndpointForDisplay,
  resolveLogsEndpoint,
  scrubCredentials,
} = otlp;

// The tool the fixtures below are produced BY. batchOf() stamps its claims with
// mcp-open-discovery/mcp_od_zabbix_host_discover, and the host validator now requires the asserter
// to name the tool the seam actually observed.
const ASSERTING_TOOL = 'mcp_od_zabbix_host_discover';

// Now, because the host refuses a claim whose time is not the time of the call it came from.
const ASSERTED_AT = new Date().toISOString();
const { validateClaimBatch } = validation;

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

const ENCODE_OPTIONS = {
  // DELIBERATELY NOT A REAL CONVENTIONS VERSION. The encoder takes the version as a parameter, so
  // a fixture that happens to equal the real pin would still pass if the encoder hardcoded the pin
  // and ignored the argument. A value no release will ever carry makes that threading observable.
  // The real pin reaching schemaUrl is proved in test_discovery_claims_tools.js, which reads
  // CLAIM_SEMCONV_VERSION directly.
  semconvVersion: '9.9.9',
  serviceName: 'mcp-open-discovery',
  serviceVersion: '3.0.0-test',
  serviceInstanceId: 'instance-under-test',
};

// =================================================================================================
// THE ORACLE. Transcribed from the upstream proto, not from this repo's encoder.
//
// Every object disallows additional properties. That is what converts a silently-ignored field
// into a test failure. The scalar types are the proto3 JSON mapping, and two of them are the ones
// a hand-rolled encoder gets wrong:
//
//   fixed64 / int64  -> a DECIMAL STRING, never a number (a number is dropped by the receiver)
//   double           -> a number, never a string
//
// AnyValue is a oneof, so exactly one key is permitted.
// =================================================================================================

const ANY_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  maxProperties: 1,
  properties: {
    stringValue: { type: 'string' },
    boolValue: { type: 'boolean' },
    // int64 on the wire is a decimal string. A JSON number here is the classic silent drop.
    intValue: { type: 'string', pattern: '^-?[0-9]+$' },
    doubleValue: { type: 'number' },
    bytesValue: { type: 'string' },
    arrayValue: {
      type: 'object',
      additionalProperties: false,
      properties: { values: { type: 'array', items: { $ref: '#/definitions/anyValue' } } },
    },
    kvlistValue: {
      type: 'object',
      additionalProperties: false,
      properties: { values: { type: 'array', items: { $ref: '#/definitions/keyValue' } } },
    },
  },
};

const EXPORT_LOGS_SERVICE_REQUEST_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['resourceLogs'],
  properties: {
    resourceLogs: { type: 'array', items: { $ref: '#/definitions/resourceLogs' } },
  },
  definitions: {
    anyValue: ANY_VALUE_SCHEMA,
    keyValue: {
      type: 'object',
      additionalProperties: false,
      required: ['key', 'value'],
      properties: { key: { type: 'string' }, value: { $ref: '#/definitions/anyValue' } },
    },
    resource: {
      type: 'object',
      additionalProperties: false,
      properties: {
        attributes: { type: 'array', items: { $ref: '#/definitions/keyValue' } },
        droppedAttributesCount: { type: 'integer', minimum: 0 },
        entityRefs: { type: 'array' },
      },
    },
    instrumentationScope: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string' },
        version: { type: 'string' },
        attributes: { type: 'array', items: { $ref: '#/definitions/keyValue' } },
        droppedAttributesCount: { type: 'integer', minimum: 0 },
      },
    },
    logRecord: {
      type: 'object',
      additionalProperties: false,
      properties: {
        // fixed64 -> decimal string
        timeUnixNano: { type: 'string', pattern: '^[0-9]+$' },
        observedTimeUnixNano: { type: 'string', pattern: '^[0-9]+$' },
        severityNumber: { type: 'integer', minimum: 0, maximum: 24 },
        severityText: { type: 'string' },
        body: { $ref: '#/definitions/anyValue' },
        attributes: { type: 'array', items: { $ref: '#/definitions/keyValue' } },
        droppedAttributesCount: { type: 'integer', minimum: 0 },
        flags: { type: 'integer', minimum: 0 },
        traceId: { type: 'string' },
        spanId: { type: 'string' },
        eventName: { type: 'string' },
      },
    },
    scopeLogs: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: { $ref: '#/definitions/instrumentationScope' },
        logRecords: { type: 'array', items: { $ref: '#/definitions/logRecord' } },
        schemaUrl: { type: 'string' },
      },
    },
    resourceLogs: {
      type: 'object',
      additionalProperties: false,
      properties: {
        resource: { $ref: '#/definitions/resource' },
        scopeLogs: { type: 'array', items: { $ref: '#/definitions/scopeLogs' } },
        schemaUrl: { type: 'string' },
      },
    },
  },
};

const ajv = new Ajv({ allErrors: true, strict: false });
const validateWire = ajv.compile(EXPORT_LOGS_SERVICE_REQUEST_SCHEMA);

function assertWireValid(payload, label) {
  const ok = validateWire(payload);
  if (!ok) {
    const detail = (validateWire.errors ?? [])
      .map((issue) => `${issue.instancePath || '/'} ${issue.message}`)
      .join('; ');
    assert.fail(`${label} violates the transcribed OTLP schema: ${detail}`);
  }
}

// -------------------------------------------------------------------------------------------------

function draft(overrides = {}) {
  return {
    type: 'observed',
    subject: [aliasKey(ALIAS_KEYS.zabbixHostId, '10084', 'zbx1'), aliasKey(ALIAS_KEYS.hostName, 'sw1.lab.example')],
    predicate: 'present',
    value: true,
    confidence: CLAIM_CONFIDENCE.zabbixApi,
    evidence_ref: 'zabbix host.get',
    ...overrides,
  };
}

function batchOf(drafts) {
  return buildClaimBatch({
    asserter: 'mcp-open-discovery/mcp_od_zabbix_host_discover',
    asserted_at: ASSERTED_AT,
    drafts,
  });
}

async function main() {
  // ---------------------------------------------------------------------------------------------
  // 1. The mapping, against the transcribed schema.
  // ---------------------------------------------------------------------------------------------

  await check('an encoded batch satisfies the transcribed OTLP schema', () => {
    const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
    assertWireValid(payload, 'a single-claim batch');
  });

  await check('every claim type and value shape satisfies the schema', () => {
    const payload = encodeClaimBatch(
      batchOf([
        draft({ type: 'observed', value: true }),
        draft({ type: 'has_property', predicate: 'status', value: 'enabled' }),
        draft({ type: 'has_property', predicate: 'port', value: 10050 }),
        draft({ type: 'has_property', predicate: 'load', value: 0.75 }),
        draft({ type: 'has_property', predicate: 'groups', value: ['switches', 'core'] }),
        draft({ type: 'has_property', predicate: 'iface', value: { ip: '10.0.0.1', port: '10050' } }),
        draft({ type: 'relates_to', predicate: 'member_of', value: 'group:core' }),
        draft({ type: 'state_changed', predicate: 'availability', value: 'available' }),
        draft({ type: 'absent', predicate: 'agent_unreachable', value: true }),
        draft({ type: 'retracted', predicate: 'present', value: false }),
      ]),
      ENCODE_OPTIONS,
    );
    assertWireValid(payload, 'a mixed batch');
  });

  await check('the schema oracle actually rejects snake_case drift', () => {
    // The guard for the guard. If this passes, the schema is not policing what it claims to, and
    // every other check in this section is theatre.
    const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
    const drifted = { resource_logs: payload.resourceLogs };
    assert.equal(
      validateWire(drifted),
      false,
      'the oracle must reject the exact drift a collector would silently ignore',
    );
  });

  await check('the schema oracle rejects a numeric timeUnixNano', () => {
    const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
    payload.resourceLogs[0].scopeLogs[0].logRecords[0].timeUnixNano = 1791374400000000000;
    assert.equal(validateWire(payload), false, 'fixed64 must be a decimal string; a number is dropped by the receiver');
  });

  await check('the schema oracle rejects a numeric intValue', () => {
    const payload = encodeClaimBatch(batchOf([draft({ value: 8080 })]), ENCODE_OPTIONS);
    const body = payload.resourceLogs[0].scopeLogs[0].logRecords[0].body;
    body.kvlistValue.values = [{ key: 'value', value: { intValue: 8080 } }];
    assert.equal(validateWire(payload), false);
  });

  await check('the schema oracle rejects an AnyValue carrying two variants', () => {
    const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
    payload.resourceLogs[0].resource.attributes.push({ key: 'bogus', value: { stringValue: 'a', boolValue: true } });
    assert.equal(validateWire(payload), false, 'AnyValue is a oneof');
  });

  // ---------------------------------------------------------------------------------------------
  // 2. The encoding decisions the design turns on.
  // ---------------------------------------------------------------------------------------------

  await check('an integer is a decimal string and a non-integer is a number', () => {
    const asInt = encodeClaimBatch(batchOf([draft({ value: 8080 })]), ENCODE_OPTIONS);
    const asDouble = encodeClaimBatch(batchOf([draft({ value: 0.75 })]), ENCODE_OPTIONS);
    const readValue = (payload) =>
      payload.resourceLogs[0].scopeLogs[0].logRecords[0].body.kvlistValue.values.find((entry) => entry.key === 'value')
        .value;
    assert.deepEqual(readValue(asInt), { intValue: '8080' });
    assert.deepEqual(readValue(asDouble), { doubleValue: 0.75 });
  });

  await check('timeUnixNano keeps nanosecond precision', () => {
    const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
    const nanos = payload.resourceLogs[0].scopeLogs[0].logRecords[0].timeUnixNano;
    // Computed with BigInt in the encoder: 2026 in nanoseconds exceeds Number.MAX_SAFE_INTEGER, so
    // a Number would silently lose the low digits.
    assert.match(nanos, /^[0-9]{19}$/);
    assert.equal(nanos.endsWith('000000'), true, 'millisecond input must land on a whole-millisecond nanosecond value');
    assert.equal(BigInt(nanos) / 1000000n, BigInt(Date.parse(ASSERTED_AT)));
  });

  await check('the event name is carried BOTH as a field and as an attribute', () => {
    const record = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS).resourceLogs[0].scopeLogs[0].logRecords[0];
    assert.equal(record.eventName, 'openesm.claim.asserted', 'the top-level field is what makes the record an Event');
    const attributeNames = record.attributes.filter((entry) => entry.key === 'event.name');
    assert.equal(attributeNames.length, 1, 'the attribute is the carrier for receivers predating the dedicated field');
    assert.equal(attributeNames[0].value.stringValue, 'openesm.claim.asserted');
  });

  await check('schemaUrl is pinned on both ResourceLogs and ScopeLogs', () => {
    const resourceLogs = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS).resourceLogs[0];
    const expected = `https://opentelemetry.io/schemas/${ENCODE_OPTIONS.semconvVersion}`;
    assert.equal(resourceLogs.schemaUrl, expected);
    assert.equal(resourceLogs.scopeLogs[0].schemaUrl, expected);
  });

  await check('alias keys are resource attributes, with scope as a companion', () => {
    const attributes = Object.fromEntries(
      encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS).resourceLogs[0].resource.attributes.map((entry) => [
        entry.key,
        entry.value,
      ]),
    );
    assert.deepEqual(attributes['vendor:zabbix.hostid'], { stringValue: '10084' });
    assert.deepEqual(attributes['vendor:zabbix.hostid.scope'], { stringValue: 'zbx1' });
    // The convention spelling is NOT mangled to carry the scope.
    assert.deepEqual(attributes['host.name'], { stringValue: 'sw1.lab.example' });
  });

  await check('a claim may not attribute itself to a tool that did not produce it', () => {
    // The asserter rides INSIDE the payload, so for a sandboxed plugin it is a string chosen by
    // code the host does not trust with its own egress — and it is the field a consumer weighs the
    // observation by. A plugin attributing its findings to another tool, or to another server,
    // would be invisible downstream.
    const batch = batchOf([draft()]);
    const spoofed = JSON.parse(JSON.stringify(batch));
    spoofed.claims[0].asserter = 'mcp-open-discovery/mcp_od_proxmox_list_nodes';
    const result = validateClaimBatch(spoofed, ASSERTING_TOOL);
    assert.equal(result.batch.claims.length, 0, 'a spoofed asserter must not reach the batch');
    assert.equal(result.rejections.length, 1);
    assert.match(
      result.rejections[0].reason,
      /is not mcp_od_zabbix_host_discover or mcp-open-discovery\/mcp_od_zabbix_host_discover/,
    );
    // Refused, not rewritten: the claim id is a content hash over the asserter, so correcting the
    // field in place would leave an id that no longer describes its own claim.
    assert.equal(result.batch.dropped, 1);
  });

  await check('an asserter naming a DIFFERENT PRODUCT is refused, not just a different tool', () => {
    // The first version of this check used endsWith, which accepted any prefix — so a plugin could
    // not claim another tool but could still claim another SERVER. Half a check reads like a whole
    // one. Both halves of the asserter are now checked against values the host holds.
    const batch = batchOf([draft()]);
    for (const spoofed of [
      `some-other-product/${ASSERTING_TOOL}`,
      `evil/${ASSERTING_TOOL}`,
      `mcp-open-discovery-evil/${ASSERTING_TOOL}`,
      `a/b/${ASSERTING_TOOL}`,
    ]) {
      const tampered = JSON.parse(JSON.stringify(batch));
      tampered.claims[0].asserter = spoofed;
      const result = validateClaimBatch(tampered, ASSERTING_TOOL);
      assert.equal(result.batch.claims.length, 0, `${spoofed} must not reach the batch`);
      assert.match(result.rejections[0].reason, /is not/);
    }
  });

  await check('credentials cannot reach a failure message', () => {
    // Redacting the endpoint FIELD was not enough. Node refuses to construct a request from a URL
    // carrying credentials and quotes the whole URL back in the TypeError, which becomes the
    // failure outcome returned to the caller and written to the log.
    const leaky =
      'Request cannot be constructed from a URL that includes credentials: http://probe:s3cr3t@collector.internal/v1/logs';
    const scrubbed = scrubCredentials(leaky);
    assert.equal(scrubbed.includes('s3cr3t'), false, scrubbed);
    assert.match(scrubbed, /\/\/\*\*\*@collector\.internal/);
    // Globally, not once.
    const twice = scrubCredentials('a http://u:p1@h1/x and b https://v:p2@h2/y');
    assert.equal(twice.includes('p1'), false);
    assert.equal(twice.includes('p2'), false);
    // An ordinary at-sign in prose is left alone.
    assert.equal(scrubCredentials('contact a@b.example for access'), 'contact a@b.example for access');
  });

  await check('a credentialed endpoint is detected so it can be refused before a request', () => {
    assert.equal(endpointCarriesCredentials('https://probe:s3cr3t@collector.internal/v1/logs'), true);
    assert.equal(endpointCarriesCredentials('https://tokenonly@collector.internal/v1/logs'), true);
    assert.equal(endpointCarriesCredentials('http://collector.internal:4318/v1/logs'), false);
    assert.equal(endpointCarriesCredentials('not a url//user:pw@host/x'), true);
    assert.equal(endpointCarriesCredentials('not a url at all'), false);
  });

  await check('both the bare and the namespaced asserter spelling are accepted', () => {
    const batch = batchOf([draft()]);
    const bare = JSON.parse(JSON.stringify(batch));
    bare.claims[0].asserter = ASSERTING_TOOL;
    assert.equal(validateClaimBatch(bare, ASSERTING_TOOL).batch.claims.length, 1);
    assert.equal(validateClaimBatch(batch, ASSERTING_TOOL).batch.claims.length, 1);
    // A tool whose name merely CONTAINS the asserting tool's name is not a match either.
    const sneaky = JSON.parse(JSON.stringify(batch));
    sneaky.claims[0].asserter = `mcp-open-discovery/${ASSERTING_TOOL}_extra`;
    assert.equal(validateClaimBatch(sneaky, ASSERTING_TOOL).batch.claims.length, 0);
  });

  await check('the endpoint is redacted before anything echoes it', () => {
    // An operator-supplied collector URL may legitimately carry basic-auth userinfo, and this
    // server reports the endpoint back on both the success report and the failure message.
    assert.equal(
      redactEndpointForDisplay('https://probe:s3cr3t@collector.internal:4318/v1/logs'),
      'https://***@collector.internal:4318/v1/logs',
    );
    assert.equal(
      redactEndpointForDisplay('https://tokenonly@collector.internal/v1/logs'),
      'https://***@collector.internal/v1/logs',
    );
    // No credentials: returned untouched, so the ordinary diagnostic stays readable.
    assert.equal(
      redactEndpointForDisplay('http://collector.internal:4318/v1/logs'),
      'http://collector.internal:4318/v1/logs',
    );
    // Unparseable AND carrying credentials is redacted by shape rather than returned, because the
    // error path of a malformed URL is exactly where a token would otherwise be printed.
    assert.equal(redactEndpointForDisplay('not a url//user:pw@host/x'), 'not a url//***@host/x');
    for (const spelling of ['https://probe:s3cr3t@collector.internal:4318/v1/logs', 'not a url//user:pw@host/x']) {
      assert.equal(redactEndpointForDisplay(spelling).includes('s3cr3t'), false);
      assert.equal(redactEndpointForDisplay(spelling).includes('pw@'), false);
    }
  });

  await check('a multi-valued alias key is ONE attribute carrying an array, not two attributes', () => {
    // host.mac is typed string[] in the registry, and a switch or a bridge has one address per
    // interface, so a subject with a repeated name is the ordinary case rather than the edge one.
    // An OTLP attribute collection is a MAP: two entries sharing a key are a malformed collection,
    // the JSON stays structurally valid so the schema oracle above passes it, and a receiver is
    // free to keep either entry. The loss would be silent at every layer.
    //
    // Note also that the Object.fromEntries idiom the neighbouring checks use would itself hide a
    // duplicate by keeping the last one, which is why this check reads the raw array and counts.
    const subject = [
      aliasKey(ALIAS_KEYS.hostMac, 'AA-BB-CC-DD-EE-01'),
      aliasKey(ALIAS_KEYS.hostMac, 'AA-BB-CC-DD-EE-02'),
      aliasKey(ALIAS_KEYS.hostName, 'sw1.lab.example'),
    ];
    const payload = encodeClaimBatch(batchOf([draft({ subject })]), ENCODE_OPTIONS);
    const raw = payload.resourceLogs[0].resource.attributes;
    assert.equal(
      new Set(raw.map((entry) => entry.key)).size,
      raw.length,
      `duplicate attribute keys: ${raw.map((entry) => entry.key).join(', ')}`,
    );
    const macEntries = raw.filter((entry) => entry.key === 'host.mac');
    assert.equal(macEntries.length, 1);
    assert.deepEqual(macEntries[0].value, {
      arrayValue: { values: [{ stringValue: 'AA-BB-CC-DD-EE-01' }, { stringValue: 'AA-BB-CC-DD-EE-02' }] },
    });
    // A single-valued key stays a scalar instead of becoming a one-element array, so the ordinary
    // case keeps the shape every other emitter uses for it.
    const nameEntries = raw.filter((entry) => entry.key === 'host.name');
    assert.equal(nameEntries.length, 1);
    assert.deepEqual(nameEntries[0].value, { stringValue: 'sw1.lab.example' });
    assertWireValid(payload, 'a subject with a multi-valued alias key');
  });

  await check('the producer identity rides alongside the subject keys', () => {
    const attributes = Object.fromEntries(
      encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS).resourceLogs[0].resource.attributes.map((entry) => [
        entry.key,
        entry.value.stringValue,
      ]),
    );
    // Required at resource level by the pinned conventions. Omitting it would make every
    // ResourceLogs violate the schema it declares and bucket discovery under an unknown service.
    assert.equal(attributes['service.name'], 'mcp-open-discovery');
    assert.equal(attributes['service.version'], '3.0.0-test');
    assert.equal(attributes['service.instance.id'], 'instance-under-test');
  });

  await check('two different subject key-sets stay two resources, never merged', () => {
    const payload = encodeClaimBatch(
      batchOf([
        draft(),
        draft({ subject: [aliasKey(ALIAS_KEYS.zabbixHostId, '10084', 'zbx1')] }),
        draft({ subject: [aliasKey(ALIAS_KEYS.hostName, 'other.lab.example')] }),
      ]),
      ENCODE_OPTIONS,
    );
    // The second draft's keys are a SUBSET of the first's, and a human would call them one host.
    // Merging them here would be identity resolution, which this server is specified never to do.
    assert.equal(
      payload.resourceLogs.length,
      3,
      'grouping is by the key-set a tool asserted, not by an entity we infer',
    );
  });

  await check('a null value is omitted rather than sent as an empty string', () => {
    const record = encodeClaimBatch(batchOf([draft({ value: null })]), ENCODE_OPTIONS).resourceLogs[0].scopeLogs[0]
      .logRecords[0];
    const keys = record.body.kvlistValue.values.map((entry) => entry.key);
    assert.equal(
      keys.includes('value'),
      false,
      'absence must stay absence; a receiver cannot tell an invented empty string from a real one',
    );
  });

  await check('no encoded payload carries a tenant field', () => {
    const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
    assert.equal(JSON.stringify(payload).includes('tenant'), false, 'tenancy is carried by the exporter credential');
  });

  await check('the host-stamped action and correlation ids reach the record', () => {
    const payload = encodeClaimBatch(batchOf([draft()]), {
      ...ENCODE_OPTIONS,
      actionId: 'act-1',
      correlationId: 'corr-1',
    });
    const attributes = Object.fromEntries(
      payload.resourceLogs[0].scopeLogs[0].logRecords[0].attributes.map((entry) => [
        entry.key,
        entry.value.stringValue,
      ]),
    );
    // Stamped by the host, because the sandbox proxy discards the request context before a child
    // ever sees it — an extractor could not read them even if it wanted to.
    assert.equal(attributes['claim.action_id'], 'act-1');
    assert.equal(attributes['claim.correlation_id'], 'corr-1');
  });

  await check('absent action and correlation ids emit no attribute at all', () => {
    const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
    const keys = payload.resourceLogs[0].scopeLogs[0].logRecords[0].attributes.map((entry) => entry.key);
    assert.equal(keys.includes('claim.action_id'), false);
    assert.equal(keys.includes('claim.correlation_id'), false);
  });

  // ---------------------------------------------------------------------------------------------
  // 3. Endpoint resolution. Two configuration names that mean different things.
  // ---------------------------------------------------------------------------------------------

  const ENDPOINT_CASES = [
    [
      'a per-signal logs endpoint is used verbatim',
      { logsEndpoint: 'http://c:4318/custom/logs' },
      'http://c:4318/custom/logs',
    ],
    ['a base endpoint gains v1/logs', { endpoint: 'http://c:4318' }, 'http://c:4318/v1/logs'],
    ['a base endpoint keeps its mount prefix', { endpoint: 'http://c:4318/otlp' }, 'http://c:4318/otlp/v1/logs'],
    ['a trailing slash is not doubled', { endpoint: 'http://c:4318/otlp/' }, 'http://c:4318/otlp/v1/logs'],
    [
      'the per-signal name wins over the base',
      { endpoint: 'http://a:1', logsEndpoint: 'http://b:2/v1/logs' },
      'http://b:2/v1/logs',
    ],
    ['no configuration yields no endpoint', {}, null],
    ['an unparseable endpoint yields no endpoint', { endpoint: 'not a url' }, null],
  ];

  for (const [label, input, expected] of ENDPOINT_CASES) {
    await check(`endpoint: ${label}`, () => {
      assert.equal(resolveLogsEndpoint(input), expected);
    });
  }

  // ---------------------------------------------------------------------------------------------
  // 4. The response decode. Three outcomes, two of which look alike to a naive check.
  // ---------------------------------------------------------------------------------------------

  const DECODE_CASES = [
    ['an absent partial_success is full success', 200, {}, 'success'],
    ['an empty body is full success', 200, null, 'success'],
    [
      'a rejected count as a DECIMAL STRING is partial',
      200,
      { partialSuccess: { rejectedLogRecords: '3' } },
      'partial',
    ],
    ['a rejected count as a number is partial', 200, { partialSuccess: { rejectedLogRecords: 3 } }, 'partial'],
    [
      'a zero rejected count WITH a message is accepted-with-warning',
      200,
      { partialSuccess: { rejectedLogRecords: '0', errorMessage: 'deprecated field' } },
      'accepted-with-warning',
    ],
    [
      'a zero rejected count with no message is success',
      200,
      { partialSuccess: { rejectedLogRecords: '0' } },
      'success',
    ],
    ['an empty partial_success object is success', 200, { partialSuccess: {} }, 'success'],
    ['a 503 is a failure', 503, {}, 'failed'],
    ['a 400 is a failure', 400, { error: 'bad' }, 'failed'],
  ];

  for (const [label, status, body, expectedKind] of DECODE_CASES) {
    await check(`decode: ${label}`, () => {
      assert.equal(decodeExportResponse(status, body, 5).kind, expectedKind);
    });
  }

  await check('a partial outcome reports the count parsed from the decimal string', () => {
    const outcome = decodeExportResponse(
      200,
      { partialSuccess: { rejectedLogRecords: '7', errorMessage: 'nope' } },
      10,
    );
    assert.equal(outcome.kind, 'partial');
    assert.equal(
      outcome.rejected,
      7,
      'a truthiness test on the string would misreport, and a numeric compare would never match',
    );
    assert.equal(outcome.message, 'nope');
  });

  // ---------------------------------------------------------------------------------------------
  // 5. The transport, against a stub receiver on a kernel-assigned port.
  // ---------------------------------------------------------------------------------------------

  const received = [];
  let nextResponse = { status: 200, body: {} };
  let hang = false;

  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      received.push({
        url: request.url,
        method: request.method,
        contentType: request.headers['content-type'],
        authorization: request.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (hang) {
        // Deliberately never answers, to exercise the timeout path.
        return;
      }
      response.writeHead(nextResponse.status, { 'Content-Type': 'application/json' });
      response.end(nextResponse.body === null ? '' : JSON.stringify(nextResponse.body));
    });
  });

  const port = await listenEphemeral(server);
  const endpoint = `http://127.0.0.1:${port}/v1/logs`;

  try {
    await check('a successful export posts valid JSON with an explicit content type', async () => {
      received.length = 0;
      nextResponse = { status: 200, body: {} };
      const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
      const outcome = await exportClaimBatch({ endpoint, payload, recordCount: 1, timeoutMs: 5000 });
      assert.equal(outcome.kind, 'success');
      assert.equal(received.length, 1);
      assert.equal(received[0].method, 'POST');
      // Set explicitly in the encoder rather than inferred from the body: a pre-serialised payload
      // would otherwise go out with no content type and the receiver would refuse it.
      assert.equal(received[0].contentType, 'application/json');
      assertWireValid(JSON.parse(received[0].body), 'the body as the receiver saw it');
    });

    await check('a partial success is reported to the caller, not swallowed', async () => {
      nextResponse = {
        status: 200,
        body: { partialSuccess: { rejectedLogRecords: '2', errorMessage: 'two bad records' } },
      };
      const payload = encodeClaimBatch(batchOf([draft(), draft({ value: false })]), ENCODE_OPTIONS);
      const outcome = await exportClaimBatch({ endpoint, payload, recordCount: 2, timeoutMs: 5000 });
      assert.equal(outcome.kind, 'partial');
      assert.equal(outcome.rejected, 2);
    });

    await check('an empty 200 body is treated as success', async () => {
      nextResponse = { status: 200, body: null };
      const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
      const outcome = await exportClaimBatch({ endpoint, payload, recordCount: 1, timeoutMs: 5000 });
      assert.equal(
        outcome.kind,
        'success',
        'the specification lets a server answer an accepted request with an empty body',
      );
    });

    await check('a 503 is reported as a failure rather than thrown', async () => {
      nextResponse = { status: 503, body: {} };
      const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
      const outcome = await exportClaimBatch({ endpoint, payload, recordCount: 1, timeoutMs: 5000 });
      assert.equal(outcome.kind, 'failed');
      assert.equal(outcome.status, 503);
    });

    await check('extra headers are sent, and do not displace the content type', async () => {
      received.length = 0;
      nextResponse = { status: 200, body: {} };
      const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
      await exportClaimBatch({
        endpoint,
        payload,
        recordCount: 1,
        timeoutMs: 5000,
        headers: { Authorization: 'Bearer synthetic-token' },
      });
      assert.equal(received[0].authorization, 'Bearer synthetic-token');
      assert.equal(received[0].contentType, 'application/json');
    });

    await check('a black-holed collector times out instead of leaking the request', async () => {
      hang = true;
      const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
      const started = Date.now();
      const outcome = await exportClaimBatch({ endpoint, payload, recordCount: 1, timeoutMs: 250 });
      hang = false;
      // The default for fetch is no timeout at all: un-timed, the promise never settles, the
      // promised report reaches nobody and the socket leaks for the life of the process.
      assert.equal(outcome.kind, 'failed');
      assert.ok(Date.now() - started < 4000, 'the timeout must actually fire');
    });

    await check("a caller's cancellation aborts the export", async () => {
      hang = true;
      const controller = new AbortController();
      const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
      const pending = exportClaimBatch({
        endpoint,
        payload,
        recordCount: 1,
        timeoutMs: 10000,
        signal: controller.signal,
      });
      controller.abort();
      const outcome = await pending;
      hang = false;
      assert.equal(outcome.kind, 'failed', 'a client abandoning the tool call must abandon the POST with it');
    });

    await check('an unreachable collector is a reported failure, not an exception', async () => {
      const payload = encodeClaimBatch(batchOf([draft()]), ENCODE_OPTIONS);
      const outcome = await exportClaimBatch({
        endpoint: 'http://127.0.0.1:1/v1/logs',
        payload,
        recordCount: 1,
        timeoutMs: 2000,
      });
      assert.equal(outcome.kind, 'failed');
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // ---------------------------------------------------------------------------------------------
  // 6. The host-side validator, which sees batches from a contained process.
  // ---------------------------------------------------------------------------------------------

  await check('the validator does not mutate the batch it was given', () => {
    const incoming = JSON.parse(JSON.stringify(batchOf([draft(), draft({ value: false })])));
    const before = JSON.stringify(incoming);
    validateClaimBatch(incoming, ASSERTING_TOOL);
    // The host and the MCP client SHARE the result object by reference — nothing clones a tool
    // result between the handler and the wire — and the suite guarding the universal wrapper
    // asserts reference identity of the RESULT, which is blind to a nested write. Normalising in
    // place would silently rewrite the bytes the caller receives while every test still passed.
    assert.equal(JSON.stringify(incoming), before, 'the validator must be a pure producer');
  });

  await check('an unregistered alias key is refused and the refusal is reported', () => {
    const tampered = JSON.parse(JSON.stringify(batchOf([draft(), draft({ value: false })])));
    tampered.claims[0].subject[0].name = 'vendor:made.up';
    const result = validateClaimBatch(tampered, ASSERTING_TOOL);
    assert.equal(result.batch.claims.length, 1);
    assert.equal(
      result.rejections.some((entry) => /registry/.test(entry.reason)),
      true,
    );
  });

  await check('an identity claim from a stale producer is refused', () => {
    const tampered = JSON.parse(JSON.stringify(batchOf([draft(), draft({ value: false })])));
    tampered.claims[0].type = 'same_as';
    const result = validateClaimBatch(tampered, ASSERTING_TOOL);
    assert.equal(result.batch.claims.length, 1, 'a contained process may vendor an older copy of the union');
    assert.equal(result.rejections.length, 1);
  });

  await check('a payload that is not a claim batch yields null rather than throwing', () => {
    assert.equal(validateClaimBatch({ unrelated: true }, ASSERTING_TOOL), null);
    assert.equal(validateClaimBatch(null, ASSERTING_TOOL), null);
    assert.equal(validateClaimBatch('a string', ASSERTING_TOOL), null);
  });

  await check('an unreadable envelope version is refused whole, not partially interpreted', () => {
    const result = validateClaimBatch({ v: 99, claims: [{}, {}] }, ASSERTING_TOOL);
    assert.equal(result.batch.claims.length, 0);
    assert.match(result.rejections[0].reason, /unsupported claim batch version/);
  });

  await check('a deeply nested value degrades instead of aborting the call', () => {
    const tampered = JSON.parse(JSON.stringify(batchOf([draft()])));
    let node = {};
    const root = node;
    for (let depth = 0; depth < 60; depth += 1) {
      node.child = {};
      node = node.child;
    }
    tampered.claims[0].value = root;
    const result = validateClaimBatch(tampered, ASSERTING_TOOL);
    // There is no IPC size cap to appeal to, and a kilobyte-sized child structure has already
    // aborted this process once. Degradation is permissive and reported.
    assert.equal(result.batch.claims.length, 1);
    assert.match(JSON.stringify(result.batch.claims[0].value), /depth bound/);
  });

  await check('a validated batch still satisfies the wire schema', () => {
    const incoming = JSON.parse(JSON.stringify(batchOf([draft(), draft({ type: 'has_property', value: 'enabled' })])));
    const result = validateClaimBatch(incoming, ASSERTING_TOOL);
    assertWireValid(encodeClaimBatch(result.batch, ENCODE_OPTIONS), 'a round-tripped batch');
  });

  if (failures > 0) {
    console.error(`FAIL test_discovery_claims_otlp (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_discovery_claims_otlp (the mapping is checked against the proto, not against the encoder)');
}

main().catch((error) => {
  console.error(
    'FAIL test_discovery_claims_otlp (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
