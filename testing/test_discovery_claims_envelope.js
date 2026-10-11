'use strict';

// THE DISCOVERY-CLAIM ENVELOPE, AND THE THREE PROPERTIES THAT MAKE IT SAFE TO EMIT.
//
// A discovery claim is a provisional assertion that something was observed, encoded as an
// OpenTelemetry event and consumed by an identity-resolution layer OUTSIDE this server. Three
// properties carry that whole design, and each of them is a bug this suite exists to prevent:
//
//   1. IDENTITY IS NEVER RESOLVED HERE. The claim-type union excludes same_as and not_same_as
//      deliberately. If either ever appears, this server has started doing the one job the
//      architecture assigns downstream, and the exit test's "nothing in MCP-OD merged or
//      deduplicated anything" becomes false.
//
//   2. A MISSING IDENTIFYING VALUE PRODUCES NO KEY. The SNMP plugin substitutes the literal
//      Unknown for an unreadable sysName (plugins/src/snmp/src/tools.ts). Passed through as an
//      identifying value, every partially-responsive device in a 254-host sweep would share one
//      key — downstream that is not a weak identity, it is a merge bomb that fuses unrelated
//      hosts into one entity. Placeholder rejection is the guard, and it is tested per value.
//
//   3. RE-ASSERTING IS HARMLESS. The only recovery path for a failed export is to export again,
//      so claim_id is a hash of the claim's own content rather than a random id. Two asserts of
//      one observation carry one id and a consumer discards the duplicate; with a random id the
//      ledger would double-count every retry. Idempotence is therefore a property of the
//      identifier, which is why this suite pins it rather than leaving it to a dedup table.
//
// The envelope also travels in THREE copies — the canonical module, the host twin, and one
// vendored copy per extracting plugin — because plugins are isolated dist bundles that cannot
// import host code. Byte-identity is asserted here rather than behavioural equivalence: a copy
// that has drifted cannot pass a byte check, while it can easily pass a spot-check of whichever
// behaviours someone thought to list.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const CANONICAL_SOURCE = path.join(REPO, 'plugins', 'scripts', 'discovery-claims-canonical.ts');
const HOST_TWIN_SOURCE = path.join(REPO, 'src', 'discovery-claims', 'claims.ts');
const PLUGINS_SRC = path.join(REPO, 'plugins', 'src');

const claims = require(path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'claims.js'));

const {
  ALIAS_KEYS,
  CLAIM_BOUNDS,
  CLAIM_BATCH_META_KEY,
  CLAIM_BATCH_VERSION,
  CLAIM_CONFIDENCE,
  DISCOVERY_CLAIM_TYPES,
  aliasKey,
  aliasKeys,
  buildClaimBatch,
  claimBatchMeta,
  claimBatchSummary,
  claimId,
  isRegisteredAliasKey,
  normalizeMac,
} = claims;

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

/** A draft with a usable subject, so a test can vary one thing at a time. */
function draft(overrides = {}) {
  return {
    type: 'observed',
    subject: [aliasKey(ALIAS_KEYS.zabbixHostId, '10084', 'zbx1')],
    predicate: 'present',
    value: true,
    confidence: CLAIM_CONFIDENCE.zabbixApi,
    evidence_ref: 'zabbix host.get',
    ...overrides,
  };
}

function batchOf(drafts, assertedAt = '2026-10-10T12:00:00.000Z') {
  return buildClaimBatch({ asserter: 'mcp-open-discovery/test', asserted_at: assertedAt, drafts });
}

// -------------------------------------------------------------------------------------------------
// 1. The three copies are byte-identical.
// -------------------------------------------------------------------------------------------------

check('the host twin is byte-identical to the canonical module', () => {
  const canonical = fs.readFileSync(CANONICAL_SOURCE, 'utf8');
  const twin = fs.readFileSync(HOST_TWIN_SOURCE, 'utf8');
  assert.equal(
    twin,
    canonical,
    'src/discovery-claims/claims.ts has drifted from plugins/scripts/discovery-claims-canonical.ts; copy the canonical file over it',
  );
});

check('every vendored plugin copy is byte-identical to the canonical module', () => {
  const canonical = fs.readFileSync(CANONICAL_SOURCE, 'utf8');
  // DISCOVERED from the filesystem, not enumerated: vendoring is opt-in per plugin, exactly as
  // creds-crypto.ts reaches two plugins and shared.ts reaches ten. A hardcoded list is how a
  // divergent copy once passed an in-sync check in this repo.
  const vendored = fs
    .readdirSync(PLUGINS_SRC, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(PLUGINS_SRC, entry.name, 'src', 'discovery-claims.ts'))
    .filter((candidate) => fs.existsSync(candidate));
  for (const copy of vendored) {
    assert.equal(
      fs.readFileSync(copy, 'utf8'),
      canonical,
      `${path.relative(REPO, copy)} has drifted; run node plugins/scripts/sync-shared.js`,
    );
  }
  console.log(`     (${vendored.length} vendored cop${vendored.length === 1 ? 'y' : 'ies'})`);
});

// -------------------------------------------------------------------------------------------------
// 2. Identity is never resolved here.
// -------------------------------------------------------------------------------------------------

check('the claim-type union is exactly the six emittable types', () => {
  assert.deepEqual([...DISCOVERY_CLAIM_TYPES].sort(), [
    'absent',
    'has_property',
    'observed',
    'relates_to',
    'retracted',
    'state_changed',
  ]);
});

check('same_as and not_same_as are absent from the union', () => {
  assert.equal(DISCOVERY_CLAIM_TYPES.includes('same_as'), false, 'same_as would make this server an identity resolver');
  assert.equal(DISCOVERY_CLAIM_TYPES.includes('not_same_as'), false);
});

check('the union is frozen, so it cannot be widened at runtime', () => {
  assert.equal(Object.isFrozen(DISCOVERY_CLAIM_TYPES), true);
});

// -------------------------------------------------------------------------------------------------
// 3. A missing identifying value produces no key.
// -------------------------------------------------------------------------------------------------

const PLACEHOLDERS = [
  'Unknown',
  'unknown',
  '',
  '   ',
  '-',
  'n/a',
  'none',
  'null',
  'undefined',
  '0.0.0.0',
  'localhost',
  'localhost.localdomain',
];

for (const placeholder of PLACEHOLDERS) {
  check(`placeholder refused as an identifying value: ${JSON.stringify(placeholder)}`, () => {
    assert.equal(
      aliasKey(ALIAS_KEYS.snmpSysName, placeholder),
      null,
      'a placeholder accepted as a key fuses every device that failed to answer into one entity',
    );
  });
}

check('the all-zero MAC is refused', () => {
  assert.equal(aliasKey(ALIAS_KEYS.hostMac, '00:00:00:00:00:00'), null);
});

check('an unregistered key name is refused', () => {
  assert.equal(isRegisteredAliasKey('vendor:made.up'), false);
  assert.equal(
    aliasKey('vendor:made.up', 'real-value'),
    null,
    'the registry is the vocabulary; a tool may not extend it inline',
  );
});

check('a non-string, non-number value is refused', () => {
  assert.equal(aliasKey(ALIAS_KEYS.hostName, { nested: true }), null);
  assert.equal(aliasKey(ALIAS_KEYS.hostName, null), null);
  assert.equal(aliasKey(ALIAS_KEYS.hostName, undefined), null);
});

check('net-snmp quoting does not create a second entity', () => {
  // The SNMP plugin's own fixture asserts a value that arrives WITH its double quotes.
  const quoted = aliasKey(ALIAS_KEYS.snmpSysName, '"synthetic-agent"');
  const bare = aliasKey(ALIAS_KEYS.snmpSysName, 'synthetic-agent');
  assert.equal(quoted.value, 'synthetic-agent');
  assert.deepEqual(quoted, bare, 'a quoted and an unquoted spelling of one name must be one key');
});

check('MAC spellings normalise to one key, in the form the registry mandates', () => {
  const spellings = ['AA-BB-CC-DD-EE-FF', 'aabb.ccdd.eeff', 'AA:BB:CC:DD:EE:FF', 'aabbccddeeff'];
  const values = spellings.map((spelling) => aliasKey(ALIAS_KEYS.hostMac, spelling).value);
  // IEEE RA hexadecimal form: hyphen-separated octets, upper case. The registry makes this a MUST
  // for host.mac, and the house form this once used (lower case, colons) would have split one
  // address into two entities against anything else following the conventions.
  assert.deepEqual(new Set(values), new Set(['AA-BB-CC-DD-EE-FF']), `spellings disagreed: ${values.join(' ')}`);
});

check('the MAC key is the one the registry actually defines', () => {
  // network.mac was emitted here until it was checked against the registry, which has no such
  // attribute: the network namespace defines interface.name, local.address, peer.address and the
  // protocol keys, and the MAC lives under host. An unregistered name is neither a convention
  // spelling nor a vendor: spelling, so it satisfied neither half of the key rule.
  assert.equal(ALIAS_KEYS.hostMac, 'host.mac');
  assert.equal(isRegisteredAliasKey('network.mac'), false, 'network.mac is not a registry attribute');
  assert.equal(aliasKey('network.mac', 'AA-BB-CC-DD-EE-FF'), null);
});

check('a malformed MAC yields no key rather than a mangled one', () => {
  assert.equal(normalizeMac('aa:bb:cc'), null);
  assert.equal(aliasKey(ALIAS_KEYS.hostMac, 'aa:bb:cc'), null);
});

check('an absent scope is OMITTED, not set to undefined', () => {
  const key = aliasKey(ALIAS_KEYS.hostName, 'sw1.lab.example');
  assert.equal('scope' in key, false, 'a present-but-undefined scope serialises differently and changes the claim id');
});

check('a scope is preserved, and a numeric value is stringified', () => {
  const key = aliasKey(ALIAS_KEYS.pveVmid, 101, 'cluster-a');
  assert.deepEqual(key, { name: 'vendor:pve.vmid', value: '101', scope: 'cluster-a' });
});

check('aliasKeys drops nulls, de-duplicates, and respects the subject-key cap', () => {
  const collected = aliasKeys([
    aliasKey(ALIAS_KEYS.hostName, 'a.example'),
    null,
    aliasKey(ALIAS_KEYS.hostName, 'a.example'),
    aliasKey(ALIAS_KEYS.snmpSysName, 'Unknown'),
    aliasKey(ALIAS_KEYS.hostId, 'abc'),
  ]);
  assert.deepEqual(collected, [
    { name: 'host.name', value: 'a.example' },
    { name: 'host.id', value: 'abc' },
  ]);
  const many = Array.from({ length: CLAIM_BOUNDS.maxSubjectKeysPerClaim + 10 }, (unused, index) =>
    aliasKey(ALIAS_KEYS.hostName, `h${index}.example`),
  );
  assert.equal(aliasKeys(many).length, CLAIM_BOUNDS.maxSubjectKeysPerClaim);
});

// -------------------------------------------------------------------------------------------------
// 4. Re-asserting is harmless.
// -------------------------------------------------------------------------------------------------

check('the same observation re-asserted within one second carries one claim id', () => {
  const first = batchOf([draft()], '2026-10-10T12:00:00.123Z');
  const second = batchOf([draft()], '2026-10-10T12:00:00.987Z');
  assert.equal(
    first.claims[0].claim_id,
    second.claims[0].claim_id,
    're-assert is the only recovery path for a failed export; a changing id makes the ledger double-count',
  );
});

check('a different second is a different observation', () => {
  const first = batchOf([draft()], '2026-10-10T12:00:00.000Z');
  const later = batchOf([draft()], '2026-10-10T12:00:01.000Z');
  assert.notEqual(first.claims[0].claim_id, later.claims[0].claim_id);
});

check('the asserter is part of the identity', () => {
  const mine = buildClaimBatch({
    asserter: 'mcp-open-discovery/a',
    asserted_at: '2026-10-10T12:00:00Z',
    drafts: [draft()],
  });
  const theirs = buildClaimBatch({
    asserter: 'mcp-open-discovery/b',
    asserted_at: '2026-10-10T12:00:00Z',
    drafts: [draft()],
  });
  assert.notEqual(
    mine.claims[0].claim_id,
    theirs.claims[0].claim_id,
    'two tools observing the same fact are two claims',
  );
});

check('the subject and the value are part of the identity', () => {
  const base = batchOf([draft()]).claims[0].claim_id;
  const otherSubject = batchOf([draft({ subject: [aliasKey(ALIAS_KEYS.zabbixHostId, '99999', 'zbx1')] })]).claims[0]
    .claim_id;
  const otherValue = batchOf([draft({ value: false })]).claims[0].claim_id;
  const otherPredicate = batchOf([draft({ predicate: 'absent-from-inventory' })]).claims[0].claim_id;
  assert.equal(new Set([base, otherSubject, otherValue, otherPredicate]).size, 4);
});

check('the claim id is 32 lower-case hex characters', () => {
  assert.match(batchOf([draft()]).claims[0].claim_id, /^[0-9a-f]{32}$/);
});

check('a scope change changes the identity', () => {
  const clusterA = batchOf([draft({ subject: [aliasKey(ALIAS_KEYS.pveVmid, '101', 'cluster-a')] })]).claims[0].claim_id;
  const clusterB = batchOf([draft({ subject: [aliasKey(ALIAS_KEYS.pveVmid, '101', 'cluster-b')] })]).claims[0].claim_id;
  assert.notEqual(clusterA, clusterB, 'scope is part of the key, so vmid 101 in two clusters is two entities');
});

check('ten thousand distinct observations produce ten thousand distinct ids', () => {
  const ids = new Set();
  for (let index = 0; index < 10000; index += 1) {
    ids.add(
      claimId({
        asserter: 'mcp-open-discovery/test',
        subject: [{ name: ALIAS_KEYS.hostName, value: `h${index}.example` }],
        predicate: 'present',
        value: index,
        asserted_at: '2026-10-10T12:00:00Z',
      }),
    );
  }
  assert.equal(ids.size, 10000, 'fingerprint collisions would silently merge unrelated observations');
});

check('an unserializable value still produces a well-formed claim', () => {
  const cyclic = { name: 'loop' };
  cyclic.self = cyclic;
  const built = batchOf([draft({ value: cyclic })]);
  assert.equal(built.claims.length, 1, 'a value that cannot be serialised must not throw on the tool-call path');
  assert.match(built.claims[0].claim_id, /^[0-9a-f]{32}$/);
});

// -------------------------------------------------------------------------------------------------
// 5. The envelope's fixed shape.
// -------------------------------------------------------------------------------------------------

check('a claim carries no valid_to', () => {
  const claim = batchOf([draft()]).claims[0];
  assert.equal(
    'valid_to' in claim,
    false,
    'a point-in-time probe cannot know when a fact stops being true; inventing an end is a claim about the device made out of our own ignorance',
  );
});

check('valid_from equals asserted_at, and both are when we looked', () => {
  const claim = batchOf([draft()], '2026-10-10T12:00:00.000Z').claims[0];
  assert.equal(claim.asserted_at, '2026-10-10T12:00:00.000Z');
  assert.equal(claim.valid_from, claim.asserted_at);
});

check('status and asserter_class are fixed', () => {
  const claim = batchOf([draft()]).claims[0];
  assert.equal(claim.status, 'provisional');
  assert.equal(claim.asserter_class, 'scanned');
});

check('no claim carries a tenant field', () => {
  const claim = batchOf([draft()]).claims[0];
  assert.equal(
    'tenant' in claim,
    false,
    'tenancy comes from the exporter credential, so a claim cannot name its own tenant',
  );
  assert.equal(JSON.stringify(claim).includes('tenant'), false);
});

check('the per-extractor confidence constants are the agreed values', () => {
  assert.equal(CLAIM_CONFIDENCE.livenessPing, 0.3);
  assert.equal(CLAIM_CONFIDENCE.snmpInventory, 0.9);
  assert.equal(CLAIM_CONFIDENCE.proxmoxApi, 0.9);
  assert.equal(CLAIM_CONFIDENCE.zabbixApi, 0.9);
});

check('the batch declares its envelope version', () => {
  assert.equal(batchOf([draft()]).v, CLAIM_BATCH_VERSION);
});

// -------------------------------------------------------------------------------------------------
// 6. Drops are reported, never silent.
// -------------------------------------------------------------------------------------------------

check('a draft with no usable subject key is dropped AND reported', () => {
  const built = batchOf([
    draft({ subject: [null] }),
    draft({ subject: [aliasKey(ALIAS_KEYS.snmpSysName, 'Unknown')] }),
  ]);
  assert.equal(built.claims.length, 0, 'a claim whose subject cannot be named is an assertion about nothing');
  assert.equal(built.dropped, 2);
  assert.equal(built.truncated, true, 'a caller must be able to tell it is seeing less than was found');
});

check('the batch claim cap is enforced AND reported', () => {
  const over = CLAIM_BOUNDS.maxClaimsPerBatch + 7;
  const built = batchOf(Array.from({ length: over }, () => draft()));
  assert.equal(built.claims.length, CLAIM_BOUNDS.maxClaimsPerBatch);
  assert.equal(built.dropped, 7);
  assert.equal(built.truncated, true);
});

check('an over-long predicate is truncated rather than refused', () => {
  const built = batchOf([draft({ predicate: 'p'.repeat(CLAIM_BOUNDS.maxPredicateLength + 50) })]);
  assert.equal(built.claims[0].predicate.length, CLAIM_BOUNDS.maxPredicateLength);
});

check('an empty draft list is a well-formed empty batch, not a failure', () => {
  const built = batchOf([]);
  assert.deepEqual(built, { v: CLAIM_BATCH_VERSION, claims: [], truncated: false, dropped: 0 });
});

// -------------------------------------------------------------------------------------------------
// 7. The _meta channel carries exactly one key.
// -------------------------------------------------------------------------------------------------

check('the meta wrapper sets only this module reserved key', () => {
  const meta = claimBatchMeta(batchOf([draft()]));
  assert.deepEqual(Object.keys(meta), [CLAIM_BATCH_META_KEY]);
});

check('the meta wrapper never writes the SDK reserved keys', () => {
  const meta = claimBatchMeta(batchOf([draft()]));
  // A malformed value on either of these REJECTS the result parse, and for a sandboxed plugin that
  // parse is on the tool call's critical path — so a bad _meta does not lose the claims, it
  // destroys the probe result and bypasses the four sandbox outcomes.
  assert.equal('progressToken' in meta, false);
  assert.equal('io.modelcontextprotocol/related-task' in meta, false);
});

check('the meta key is namespaced', () => {
  assert.equal(
    CLAIM_BATCH_META_KEY.includes('/'),
    true,
    'an unnamespaced key risks colliding with a future SDK reserved name',
  );
});

check('the human summary names counts a reader can check', () => {
  const built = batchOf([draft(), draft({ type: 'has_property', predicate: 'status', value: 'enabled' })]);
  assert.equal(claimBatchSummary(built), '2 discovery claims about 1 entities');
});

check('the human summary reports dropped claims', () => {
  const built = batchOf([draft(), draft({ subject: [null] })]);
  assert.match(claimBatchSummary(built), /1 dropped by bounds/);
});

// -------------------------------------------------------------------------------------------------

if (failures > 0) {
  console.error(`FAIL test_discovery_claims_envelope (${failures} check(s) failed)`);
  process.exit(1);
}
console.log(
  'PASS test_discovery_claims_envelope (identity stays downstream, placeholders are refused, re-assert is idempotent)',
);
