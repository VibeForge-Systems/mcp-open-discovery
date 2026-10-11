'use strict';

// THE ZABBIX CLAIM EXTRACTOR, AND THE ONE BUG IT EXISTS TO NOT HAVE.
//
// Zabbix reports interface availability as a TRI-STATE: 0 unknown or never checked, 1 available,
// 2 unavailable. The plugin's existing getHostAvailability helper answers a two-valued question —
// `asString(iface.available) === '1' ? 'available' : 'unavailable'` — so a host Zabbix has not yet
// probed is reported as UNAVAILABLE.
//
// For a human reading a tool result that is a small inaccuracy. As a CLAIM it is a different kind
// of thing: a fact about the device, manufactured out of our own missing data, asserted at
// confidence 0.9 into a ledger that will keep it and that a reconciler will act on. The SNMP
// plugin already holds the precedent and the reasoning — decodeIfMibStatus returns undefined
// rather than down for an unreadable interface, because otherwise "the tool would publish a CLAIM
// ABOUT THE DEVICE ... manufactured out of our own missing data".
//
// So the extractor reads the RAW records rather than the mapped tool result, and claims
// availability only for a value Zabbix positively reported. The first group of checks below is
// that rule, stated four ways. If someone later "simplifies" the extractor to reuse the existing
// helper, those four fail.
//
// ALL FIXTURES ARE SYNTHETIC. No real hostname, address, MAC or guest name appears here.

const assert = require('node:assert/strict');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const extractor = require(path.join(REPO, 'dist-ts', 'plugins', 'src', 'zabbix', 'src', 'claims.js'));
const otlp = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'otlp.js'));

const { extractHostDiscoveryClaims, zabbixInstanceScope } = extractor;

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

const BASE_URL = 'http://zabbix.invalid:8080';
const ASSERTED_AT = '2026-10-10T12:00:00.000Z';
const ASSERTER = 'mcp-open-discovery/mcp_od_zabbix_host_discover';

function host(overrides = {}) {
  return {
    hostid: '10084',
    host: 'sw1.lab.example',
    name: 'Core switch 1',
    status: '0',
    interfaces: [{ type: '1', ip: '192.0.2.10', dns: '', port: '10050', available: '1' }],
    groups: [{ name: 'Network devices' }],
    templates: [{ name: 'Generic SNMP' }],
    tags: [{ tag: 'site', value: 'lab' }],
    ...overrides,
  };
}

function extract(hosts, baseUrl = BASE_URL) {
  return extractHostDiscoveryClaims({ hosts, baseUrl, asserter: ASSERTER, assertedAt: ASSERTED_AT });
}

function predicatesOf(batch) {
  return batch.claims.map((claim) => claim.predicate);
}

function claimFor(batch, predicate) {
  return batch.claims.find((claim) => claim.predicate === predicate);
}

// -------------------------------------------------------------------------------------------------
// 1. Absence is never a negative. The reason this file exists.
// -------------------------------------------------------------------------------------------------

check('availability 0 (unknown) produces NO availability claim', () => {
  const batch = extract([host({ interfaces: [{ type: '1', ip: '192.0.2.10', port: '10050', available: '0' }] })]);
  assert.equal(
    predicatesOf(batch).includes('agent_availability'),
    false,
    'Zabbix 0 means never checked; claiming unavailable from it asserts a fact we never observed',
  );
});

check('an absent availability field produces NO availability claim', () => {
  const batch = extract([host({ interfaces: [{ type: '1', ip: '192.0.2.10', port: '10050' }], available: undefined })]);
  assert.equal(predicatesOf(batch).includes('agent_availability'), false);
});

check('availability 1 is claimed as available', () => {
  const batch = extract([host()]);
  assert.equal(claimFor(batch, 'agent_availability').value, 'available');
});

check('availability 2 is claimed as unavailable', () => {
  const batch = extract([host({ interfaces: [{ type: '1', ip: '192.0.2.10', port: '10050', available: '2' }] })]);
  assert.equal(claimFor(batch, 'agent_availability').value, 'unavailable');
});

check('an unrecognised availability value produces no claim rather than a guess', () => {
  const batch = extract([host({ interfaces: [{ type: '1', available: '7' }] })]);
  assert.equal(predicatesOf(batch).includes('agent_availability'), false);
});

check('an unknown monitoring status produces no claim', () => {
  const claimed = extract([host({ status: '0' })]);
  const notClaimed = extract([host({ status: '9' })]);
  assert.equal(claimFor(claimed, 'monitoring_status').value, 'monitored');
  assert.equal(predicatesOf(notClaimed).includes('monitoring_status'), false);
});

check('status 1 is not_monitored, not a boolean guess', () => {
  assert.equal(claimFor(extract([host({ status: '1' })]), 'monitoring_status').value, 'not_monitored');
});

// -------------------------------------------------------------------------------------------------
// 2. Subject keys: scoped, strong, and silent where they would be weak.
// -------------------------------------------------------------------------------------------------

check('the hostid is scoped by the Zabbix instance', () => {
  const subject = extract([host()]).claims[0].subject;
  const hostIdKey = subject.find((key) => key.name === 'vendor:zabbix.hostid');
  // A hostid is an integer unique only within one Zabbix server, so unscoped it collides the
  // moment a second instance is probed.
  assert.deepEqual(hostIdKey, { name: 'vendor:zabbix.hostid', value: '10084', scope: 'zabbix.invalid' });
});

check('a qualified technical name becomes host.name', () => {
  const subject = extract([host({ host: 'sw1.lab.example' })]).claims[0].subject;
  assert.equal(
    subject.some((key) => key.name === 'host.name' && key.value === 'sw1.lab.example'),
    true,
  );
});

check('a BARE technical name is not claimed as host.name', () => {
  const subject = extract([host({ host: 'sw1' })]).claims[0].subject;
  // The convention defines host.name as an FQDN. A bare label asserted as one is a weak key that
  // collides across sites, so it is omitted and the hostid carries the identity alone.
  assert.equal(
    subject.some((key) => key.name === 'host.name'),
    false,
  );
  assert.equal(subject.length, 1);
});

check('no IP address becomes an alias key, even though interfaces carry one', () => {
  const subject = extract([host()]).claims[0].subject;
  const serialised = JSON.stringify(subject);
  // Scope is part of an identity and an address is unique only inside a VLAN, VRF or subnet that
  // Zabbix does not report here. An unscoped address key would fuse every estate using one
  // private range.
  assert.equal(serialised.includes('192.0.2.10'), false, 'an address must not be an identity without its scope');
});

check('addresses are still reported, as a descriptive property', () => {
  const interfaces = claimFor(extract([host()]), 'interfaces').value;
  assert.deepEqual(interfaces, [{ type: '1', ip: '192.0.2.10', port: '10050' }]);
  // An empty dns is omitted rather than carried as an empty string.
  assert.equal('dns' in interfaces[0], false);
});

check('a host with no hostid is dropped and counted, never emitted', () => {
  const batch = extract([host({ hostid: undefined, host: 'sw9' }), host()]);
  const hostIds = new Set(
    batch.claims.flatMap((claim) =>
      claim.subject.filter((key) => key.name === 'vendor:zabbix.hostid').map((key) => key.value),
    ),
  );
  assert.deepEqual(hostIds, new Set(['10084']));
});

check('an unparseable base URL yields an unscoped hostid rather than a bogus scope', () => {
  const subject = extract([host()], 'not a url').claims[0].subject;
  const hostIdKey = subject.find((key) => key.name === 'vendor:zabbix.hostid');
  assert.deepEqual(hostIdKey, { name: 'vendor:zabbix.hostid', value: '10084' });
  assert.equal('scope' in hostIdKey, false);
});

check('the instance scope is the hostname alone, never the whole URL', () => {
  // A base URL can carry a userinfo component; the hostname cannot, so nothing credential-shaped
  // can reach a claim through the scope.
  assert.equal(zabbixInstanceScope('https://user:secret@zabbix.invalid:8443/zabbix'), 'zabbix.invalid');
  assert.equal(zabbixInstanceScope('not a url'), null);
});

// -------------------------------------------------------------------------------------------------
// 3. Relationships and properties.
// -------------------------------------------------------------------------------------------------

check('group membership is a relates_to claim', () => {
  const claim = claimFor(extract([host()]), 'member_of_host_group');
  assert.equal(claim.type, 'relates_to');
  assert.equal(claim.value, 'Network devices');
});

check('template attachment is a relates_to claim', () => {
  const claim = claimFor(extract([host()]), 'monitored_by_template');
  assert.equal(claim.type, 'relates_to');
  assert.equal(claim.value, 'Generic SNMP');
});

check('every group and template yields its own claim', () => {
  const batch = extract([
    host({ groups: [{ name: 'A' }, { name: 'B' }], templates: [{ name: 'T1' }, { name: 'T2' }] }),
  ]);
  assert.equal(batch.claims.filter((claim) => claim.predicate === 'member_of_host_group').length, 2);
  assert.equal(batch.claims.filter((claim) => claim.predicate === 'monitored_by_template').length, 2);
});

check('a nameless group or template contributes nothing', () => {
  const batch = extract([host({ groups: [{ noname: true }], templates: [{}] })]);
  assert.equal(predicatesOf(batch).includes('member_of_host_group'), false);
  assert.equal(predicatesOf(batch).includes('monitored_by_template'), false);
});

check('presence is observed, with the Zabbix API confidence', () => {
  const claim = claimFor(extract([host()]), 'present_in_monitoring');
  assert.equal(claim.type, 'observed');
  assert.equal(claim.value, true);
  assert.equal(claim.confidence, 0.9);
  assert.equal(claim.asserter, ASSERTER);
  assert.equal(claim.evidence_ref, 'zabbix:host.get');
});

check('the evidence reference names the call and carries no argument values', () => {
  const batch = extract([host()]);
  for (const claim of batch.claims) {
    assert.equal(claim.evidence_ref, 'zabbix:host.get');
    // Handler arguments are never exported: one of this server's tools takes a plaintext secret
    // as an argument, and the universal wrapper refuses to touch arguments for that reason.
    assert.equal(/secret|password|token/i.test(claim.evidence_ref), false);
  }
});

check('no claim carries a credential or a tenant', () => {
  const serialised = JSON.stringify(extract([host()], 'https://user:secret@zabbix.invalid:8080'));
  assert.equal(serialised.includes('secret'), false);
  assert.equal(serialised.includes('tenant'), false);
});

// -------------------------------------------------------------------------------------------------
// 4. Batch shape, and it still encodes.
// -------------------------------------------------------------------------------------------------

check('a non-array hosts payload is an empty batch, not a throw', () => {
  for (const payload of [undefined, null, 'hosts', 42, {}]) {
    const batch = extract(payload);
    assert.equal(batch.claims.length, 0);
    assert.equal(batch.truncated, false);
  }
});

check('an empty host list is a well-formed empty batch', () => {
  assert.deepEqual(extract([]), { v: 1, claims: [], truncated: false, dropped: 0 });
});

check('every claim in a realistic batch shares one observation time', () => {
  const batch = extract([host(), host({ hostid: '10085', host: 'sw2.lab.example' })]);
  const times = new Set(batch.claims.map((claim) => claim.asserted_at));
  assert.deepEqual(times, new Set([ASSERTED_AT]), 'one call stamps one time, so claims from it agree');
});

check('two hosts produce two subject key-sets and nothing merged', () => {
  const batch = extract([host(), host({ hostid: '10085', host: 'sw2.lab.example' })]);
  const payload = otlp.encodeClaimBatch(batch, {
    semconvVersion: '9.9.9',
    serviceName: 'mcp-open-discovery',
    serviceVersion: '3.0.0-test',
    serviceInstanceId: 'instance-under-test',
  });
  assert.equal(payload.resourceLogs.length, 2);
});

check('a realistic batch encodes to a well-formed OTLP request', () => {
  const batch = extract([host(), host({ hostid: '10085', host: 'sw2', status: '1', interfaces: [] })]);
  const payload = otlp.encodeClaimBatch(batch, {
    semconvVersion: '9.9.9',
    serviceName: 'mcp-open-discovery',
    serviceVersion: '3.0.0-test',
    serviceInstanceId: 'instance-under-test',
  });
  assert.ok(Array.isArray(payload.resourceLogs) && payload.resourceLogs.length > 0);
  for (const resourceLogs of payload.resourceLogs) {
    assert.ok(resourceLogs.scopeLogs[0].logRecords.length > 0);
    for (const record of resourceLogs.scopeLogs[0].logRecords) {
      assert.equal(record.eventName, 'openesm.claim.asserted');
      assert.match(record.timeUnixNano, /^[0-9]+$/);
    }
  }
});

// -------------------------------------------------------------------------------------------------

if (failures > 0) {
  console.error(`FAIL test_discovery_claims_zabbix_extractor (${failures} check(s) failed)`);
  process.exit(1);
}
console.log('PASS test_discovery_claims_zabbix_extractor (unknown availability is never claimed as unavailable)');
