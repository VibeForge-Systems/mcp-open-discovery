// CANONICAL discovery-claim envelope, alias-key registry and batch builder. This file is the
// single source of truth; the per-plugin plugins/src/<name>/src/discovery-claims.ts copies are
// generated from it by plugins/scripts/sync-shared.js. Do NOT edit the per-plugin copies
// directly — edit this file and run `node plugins/scripts/sync-shared.js`. The sync is enforced
// by testing/test_shared_ts_sync.js, and the host twin in src/discovery-claims/ is held
// semantically identical by testing/test_discovery_claims_parity.js.
//
// Vendoring is OPT-IN per plugin: sync-shared.js discovers only the plugin directories that
// already hold src/discovery-claims.ts, exactly as creds-crypto.ts reaches two plugins and not
// ten. A plugin that does not extract claims never gains this module and never re-blesses.
//
// A DISCOVERY CLAIM IS NOT A MANIFEST CLAIM, AND THE POLARITY IS OPPOSITE.
//
// Elsewhere in this repo a claim is a promise made to an operator that the code must make true or
// formally retract — see testing/helpers/manifest_claims.js and the capability-truth suites — and
// in src/plugins/directory-claims.ts it is a cross-process ownership lock. A DISCOVERY claim is
// the reverse: a provisional, revisable assertion that something was observed, expected to be
// superseded or retracted as better evidence arrives. Nothing here asserts a guarantee about this
// server's own behaviour.
//
// WHAT THIS MODULE MAY NOT DO, and why each rule exists:
//
//   1. NO IDENTITY RESOLUTION. No merging, no alias table, no dedup, no same_as. Identity is
//      resolved downstream; this server only reports what it saw. Two claims about what is
//      probably one host stay two claims, each with its own asserter and confidence.
//   2. NO ENVIRONMENT READS. An extractor is a pure function of its tool's own output. The
//      per-plugin half of the sandbox environment allowlist is a regenerated source scan that
//      fails in both directions, so one process.env read here would move the grant fingerprint
//      and restart the sandbox child. Every knob lives host-side in createAppConfig.
//   3. NO PLACEHOLDER KEYS. A missing identifying value produces NO key, never a filler. The SNMP
//      plugin currently substitutes a literal Unknown for an absent sysName; as an identifying
//      value that would give every partially-responsive device in a sweep one shared key, which
//      downstream is a merge bomb rather than an identity.
//   4. NO MANUFACTURED ABSENCE. An absent claim requires positive evidence of absence. Data we
//      failed to collect produces no claim at all. This is the same invariant the SNMP plugin
//      enforces by returning undefined rather than down for an unreadable interface status.

/** The six claim types this server may emit. */
export type DiscoveryClaimType = 'observed' | 'has_property' | 'relates_to' | 'state_changed' | 'absent' | 'retracted';

/**
 * same_as and not_same_as are DELIBERATELY ABSENT from DiscoveryClaimType.
 *
 * They are the identity-resolution verbs, and resolving identity here is the one thing this layer
 * must never do. Adding either to the union is a design violation rather than a feature, and the
 * claims suite asserts this list to keep that decision from eroding quietly.
 */
export const DISCOVERY_CLAIM_TYPES: readonly DiscoveryClaimType[] = Object.freeze([
  'observed',
  'has_property',
  'relates_to',
  'state_changed',
  'absent',
  'retracted',
]);

/**
 * The namespaced key a claim batch travels under, on the MCP tool result's _meta.
 *
 * _meta rather than structuredContent because structuredContent is attached ONLY for
 * response_format json, and the default is markdown — a batch carried there would vanish on most
 * real calls. _meta is a sibling of content, so it survives both branches, and the host reads it
 * without ever writing to the result.
 *
 * THE TWO RESERVED KEYS. The SDK declares progressToken and a related-task key on result _meta,
 * and a malformed value on either REJECTS the result parse. For a sandboxed plugin that parse sits
 * on the tool call's critical path, so a bad _meta does not merely lose the claims — it destroys
 * the probe result and bypasses the four sandbox outcomes. A writer therefore sets ONLY this key
 * and never spreads caller-supplied data into _meta.
 */
export const CLAIM_BATCH_META_KEY = 'vibeforge.io/discovery-claims';

/** Envelope version. Bumped only for a breaking payload change; the host refuses what it cannot read. */
export const CLAIM_BATCH_VERSION = 1;

/**
 * Per-extractor confidence. Fixed constants, never computed and never a tool parameter: a number
 * an extractor invents per call is not calibratable downstream, and the whole point of recording
 * confidence is that a consumer can learn how much to trust each producer.
 */
export const CLAIM_CONFIDENCE = Object.freeze({
  /** A host answered a liveness probe. Says almost nothing about what it is. */
  livenessPing: 0.3,
  /** An SNMP agent returned inventory for itself. */
  snmpInventory: 0.9,
  /** The Proxmox API described its own cluster. */
  proxmoxApi: 0.9,
  /** An authenticated Zabbix API read. */
  zabbixApi: 0.9,
});

/**
 * Bounds. These travel with the module because BOTH legs need them: the batch rides out to the
 * calling client on every probe call, and it also crosses the sandbox IPC from a child the host
 * does not trust. There is no IPC size cap to appeal to, and a kilobyte-sized child structure has
 * already aborted this process once.
 *
 * Sized from real results rather than guessed: an SNMP sweep is capped at 254 hosts, a device can
 * carry ~400 interfaces, and OTel's own default attribute-count limit per record is 128.
 */
export const CLAIM_BOUNDS = Object.freeze({
  maxClaimsPerBatch: 2048,
  maxSubjectKeysPerClaim: 16,
  maxAttributesPerClaim: 128,
  maxAttributeValueLength: 2048,
  maxPredicateLength: 128,
});

/**
 * One identifying key for one entity.
 *
 * `name` comes from the registry below and is never invented per tool. `scope` is part of the
 * identity, not decoration: a vmid is unique within a cluster, a hostid within one Zabbix
 * instance, an IP within a VLAN or VRF. An unscoped key that needs a scope is a collision waiting
 * for a second estate.
 */
export interface AliasKey {
  name: string;
  value: string;
  scope?: string;
}

/**
 * Where a claim's data came from, present ONLY when the caller of the tool chose the source.
 *
 * A claim without it was read from the source the operator configured. `configured` can only be
 * false: a producer has no way to state that an unconfigured source is configured, and a consumer
 * has one field to test. The host stages such a claim only when CLAIMS_ALLOW_CALLER_SOURCES is on.
 */
export interface ClaimSource {
  /** Scheme, host and port. Never a path, a query or a user name. */
  origin: string;
  configured: false;
}

/** One provisional assertion about one entity. */
export interface DiscoveryClaim {
  claim_id: string;
  type: DiscoveryClaimType;
  subject: AliasKey[];
  predicate: string;
  value: unknown;
  asserter: string;
  asserter_class: 'scanned';
  asserted_at: string;
  valid_from: string;
  confidence: number;
  evidence_ref: string;
  status: 'provisional';
  source?: ClaimSource;
}

/**
 * valid_to is ABSENT from DiscoveryClaim, and that is the design rather than an omission.
 *
 * A probe is point-in-time. It can say when it looked; it cannot know when the fact it observed
 * stops being true. Writing valid_to equal to valid_from would publish a fact about the entity
 * manufactured out of our own ignorance — the same error as reporting an unreadable interface as
 * down. A consumer that needs an end bound derives it from the next observation.
 *
 * Under exactOptionalPropertyTypes an optional property set to undefined is not the same as an
 * absent one, so the field is not declared at all rather than declared and left unset.
 */
export interface DiscoveryClaimBatch {
  v: number;
  claims: DiscoveryClaim[];
  /** True when bounds dropped claims. Never silent: a caller is told what it is not seeing. */
  truncated: boolean;
  /** How many claims were dropped. Zero when truncated is false. */
  dropped: number;
}

/**
 * THE ALIAS-KEY REGISTRY.
 *
 * OpenTelemetry resource semantic conventions where one exists, and a vendor namespace of the same
 * shape where none does. Extractors pick from here; a tool that needs a new key adds it here, so
 * two plugins cannot mint two spellings for one identity. That is the artifact downstream identity
 * resolution actually depends on.
 */
export const ALIAS_KEYS = Object.freeze({
  /** Stable machine id where one is readable. */
  hostId: 'host.id',
  /** Fully-qualified domain name. Not a short name, not a display label. */
  hostName: 'host.name',
  /**
   * A MAC address in IEEE RA hexadecimal form, as normalizeMac produces it.
   *
   * host.mac, not network.mac. The registry has no network.mac at all: the network namespace
   * carries interface.name, local.address, peer.address and the protocol keys, and the MAC lives
   * under host. An unregistered spelling here is the one thing this registry exists to prevent,
   * and it would have reached the wire as soon as interface discovery landed.
   *
   * Registry status is development rather than stable for every host key below. That is worth
   * stating rather than hiding: the names downstream identity resolution joins on carry no
   * stability guarantee, so a conventions bump can rename them, and the pinned schema version is
   * what makes such a rename visible instead of silent.
   */
  hostMac: 'host.mac',
  /** Proxmox guest id. Scope is the cluster: a vmid is only unique inside one. */
  pveVmid: 'vendor:pve.vmid',
  /** Proxmox node name. Scope is the cluster. */
  pveNode: 'vendor:pve.node',
  /** Zabbix internal host id. Scope is the Zabbix instance. */
  zabbixHostId: 'vendor:zabbix.hostid',
  /** SNMP sysName as reported by the agent. */
  snmpSysName: 'vendor:snmp.sysName',
  /**
   * SNMP engine id. DECLARED BUT NOT YET PRODUCED: no extractor emits this today and the SNMP
   * plugin reads no engine id at all. Listed so the name is reserved and spelled once, rather
   * than implying a key that appears in output.
   */
  snmpEngineId: 'vendor:snmp.engineID',
  /** Hardware serial number. */
  hardwareSerial: 'vendor:hw.serial',
});

const REGISTERED_ALIAS_KEY_NAMES: ReadonlySet<string> = new Set(Object.values(ALIAS_KEYS));

/** Whether a key name is in the registry. The host refuses an unregistered name rather than forwarding it. */
export function isRegisteredAliasKey(name: string): boolean {
  return REGISTERED_ALIAS_KEY_NAMES.has(name);
}

/**
 * Values that are never an identity, whatever a tool reports.
 *
 * These are the placeholders probe output actually contains. The SNMP plugin substitutes Unknown
 * for an unreadable sysName; command output yields empty strings and dashes. As a descriptive
 * attribute any of these is merely unhelpful; as an identifying key it silently fuses every device
 * that failed to answer into one entity.
 */
const PLACEHOLDER_VALUES: ReadonlySet<string> = new Set([
  '',
  '-',
  'n/a',
  'na',
  'none',
  'null',
  'nil',
  'undefined',
  'unknown',
  'unspecified',
  'not set',
  'notset',
  '0.0.0.0',
  '::',
  '00:00:00:00:00:00',
  '00-00-00-00-00-00',
  'ff-ff-ff-ff-ff-ff',
  'localhost',
  'localhost.localdomain',
]);

/**
 * Strip the quoting and whitespace probe output carries, without changing identity.
 *
 * net-snmp prints string values WITH their double quotes, and the SNMP plugin passes them through
 * verbatim — its own fixture asserts a quoted agent name. A quoted and an unquoted spelling of one
 * name must not become two entities.
 */
function normalizeKeyValue(raw: string): string {
  let value = raw.trim();
  while (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

/**
 * A MAC in one spelling: IEEE RA hexadecimal form, which the registry makes mandatory for
 * host.mac — hyphen-separated octets in upper-case hex, most significant octet first. Returns
 * null when the input is not a MAC.
 *
 * The spelling is not cosmetic. A MAC is an identity key, and two spellings of one address are
 * two entities to anything joining on it, which is exactly the split this registry exists to
 * prevent. Normalising to the registry form rather than a house form is what lets a claim join
 * against telemetry emitted by anything else following the same conventions.
 */
export function normalizeMac(raw: string): string | null {
  const hex = normalizeKeyValue(raw)
    .toUpperCase()
    .replace(/[^0-9A-F]/g, '');
  if (hex.length !== 12) {
    return null;
  }
  const pairs = hex.match(/.{2}/g);
  if (!pairs) {
    return null;
  }
  return pairs.join('-');
}

/**
 * One alias key, or null when the value cannot identify anything.
 *
 * Returning null rather than a key with a filler value is rule 3 of this module. Callers collect
 * with aliasKeys() and simply get fewer keys; a claim that ends up with none is not emitted.
 */
export function aliasKey(name: string, value: unknown, scope?: string): AliasKey | null {
  if (!isRegisteredAliasKey(name)) {
    return null;
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }
  const normalized = name === ALIAS_KEYS.hostMac ? normalizeMac(String(value)) : normalizeKeyValue(String(value));
  if (normalized === null || normalized.length === 0) {
    return null;
  }
  if (PLACEHOLDER_VALUES.has(normalized.toLowerCase())) {
    return null;
  }
  const scoped = typeof scope === 'string' ? normalizeKeyValue(scope) : '';
  // The key is OMITTED rather than set to undefined: under exactOptionalPropertyTypes an explicit
  // undefined is a present property whose value is undefined, which is not the same thing.
  return scoped.length > 0 ? { name, value: normalized, scope: scoped } : { name, value: normalized };
}

/**
 * Every non-null key, de-duplicated by name plus scope plus value. Order is preserved: strongest
 * key first, by convention.
 *
 * The value belongs in that fingerprint. host.mac is multi-valued by definition, so folding two
 * different addresses together under one name would silently discard an identity key.
 */
export function aliasKeys(candidates: Array<AliasKey | null>): AliasKey[] {
  const seen = new Set<string>();
  const keys: AliasKey[] = [];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const fingerprint = `${candidate.name}\u0000${candidate.scope ?? ''}\u0000${candidate.value}`;
    if (seen.has(fingerprint)) {
      continue;
    }
    seen.add(fingerprint);
    keys.push(candidate);
    if (keys.length >= CLAIM_BOUNDS.maxSubjectKeysPerClaim) {
      break;
    }
  }
  return keys;
}

/**
 * A stable claim id, computed from the claim's own content.
 *
 * WHY A CONTENT HASH AND NOT A RANDOM ID. Asserting the same batch twice has to be harmless,
 * because the only recovery path for a failed export is to assert again. With a content hash the
 * second assert carries the identical claim_id and a consumer discards it as a duplicate; with a
 * random id it lands as a second, independent observation and the ledger double-counts. So
 * idempotence is a property of the identifier rather than of a dedup table someone has to build.
 *
 * asserted_at is bucketed to the second rather than used verbatim: two extractors reporting the
 * same fact within one probe must agree, and sub-second jitter would make them differ.
 *
 * This is a FINGERPRINT, not a security primitive. It is a non-cryptographic hash chosen so this
 * module stays dependency-free and identical in the host and in every plugin bundle.
 */
export function claimId(parts: {
  asserter: string;
  subject: AliasKey[];
  predicate: string;
  value: unknown;
  asserted_at: string;
  source?: ClaimSource;
}): string {
  const keys = parts.subject
    .map((key) => `${key.name}=${key.value}@${key.scope ?? ''}`)
    .sort()
    .join(',');
  let serializedValue: string;
  try {
    serializedValue = JSON.stringify(parts.value) ?? 'null';
  } catch {
    // A value that cannot be serialized still has to produce a stable id rather than throw on the
    // tool-call path, so it contributes its type alone and the claim remains well-formed.
    serializedValue = `unserializable:${typeof parts.value}`;
  }
  const bucket = parts.asserted_at.slice(0, 19);
  // Added only when present, so a claim from the configured source keeps the id it always had.
  const source = parts.source ? `\u0000${parts.source.origin}` : '';
  return fingerprint(
    `${parts.asserter}\u0000${keys}\u0000${parts.predicate}\u0000${serializedValue}\u0000${bucket}${source}`,
  );
}

/**
 * A 128-bit FNV-1a-style fingerprint as 32 lower-case hex characters.
 *
 * Deliberately not a crypto import: this module is vendored into plugin bundles whose reachable
 * package and module set is measured, and a hash used only to deduplicate observations does not
 * need collision resistance against an adversary. Four interleaved 32-bit lanes give a wide enough
 * digest that accidental collisions across an estate are not a practical concern.
 */
function fingerprint(input: string): string {
  const lanes = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b];
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    for (let lane = 0; lane < lanes.length; lane += 1) {
      // Non-null assertion avoided: noUncheckedIndexedAccess makes every indexed read optional, so
      // the running value is read through a local with an explicit default instead.
      const current = lanes[lane] ?? 0;
      const mixed = (current ^ (code + lane * 0x9e37)) >>> 0;
      lanes[lane] = Math.imul(mixed, 0x01000193) >>> 0;
    }
  }
  return lanes.map((lane) => (lane >>> 0).toString(16).padStart(8, '0')).join('');
}

/** What an extractor supplies; everything else on the claim is derived here. */
export interface ClaimDraft {
  type: DiscoveryClaimType;
  subject: AliasKey[];
  predicate: string;
  value: unknown;
  confidence: number;
  evidence_ref: string;
}

/**
 * Drafts turned into a well-formed batch, with the bounds applied and reported.
 *
 * A draft with no subject key is DROPPED rather than emitted: a claim whose subject cannot be
 * named is unusable downstream and would otherwise arrive as an assertion about nothing. Drops are
 * counted into `dropped` and `truncated`, never silent — a caller is always able to tell that it
 * is seeing less than was found.
 *
 * `asserter` is the tool as a service principal. The HOST stamps the correlation and action ids
 * later, because the sandbox proxy discards the request context before a child ever sees it, so an
 * extractor could not read them even if it wanted to.
 */
export function buildClaimBatch(input: {
  asserter: string;
  asserted_at: string;
  drafts: ClaimDraft[];
  /** Set when the caller chose where the data was read from; see ClaimSource. */
  source?: ClaimSource;
}): DiscoveryClaimBatch {
  const claims: DiscoveryClaim[] = [];
  let dropped = 0;
  for (const draft of input.drafts) {
    if (claims.length >= CLAIM_BOUNDS.maxClaimsPerBatch) {
      dropped += 1;
      continue;
    }
    const subject = aliasKeys(draft.subject.map((key) => key));
    if (subject.length === 0) {
      dropped += 1;
      continue;
    }
    const predicate = draft.predicate.slice(0, CLAIM_BOUNDS.maxPredicateLength);
    claims.push({
      claim_id: claimId({
        asserter: input.asserter,
        subject,
        predicate,
        value: draft.value,
        asserted_at: input.asserted_at,
        ...(input.source ? { source: input.source } : {}),
      }),
      type: draft.type,
      subject,
      predicate,
      value: draft.value,
      asserter: input.asserter,
      asserter_class: 'scanned',
      asserted_at: input.asserted_at,
      valid_from: input.asserted_at,
      confidence: draft.confidence,
      evidence_ref: draft.evidence_ref,
      status: 'provisional',
      ...(input.source ? { source: input.source } : {}),
    });
  }
  return { v: CLAIM_BATCH_VERSION, claims, truncated: dropped > 0, dropped };
}

/**
 * The batch wrapped for the result _meta, under this module's single reserved key.
 *
 * A writer uses THIS rather than assembling _meta by hand, so no caller-supplied object is ever
 * spread into _meta alongside the two keys the SDK validates.
 */
export function claimBatchMeta(batch: DiscoveryClaimBatch): Record<string, DiscoveryClaimBatch> {
  return { [CLAIM_BATCH_META_KEY]: batch };
}

/**
 * One human line for the rendered surface.
 *
 * On the default markdown path the agent that just ran the probe sees text and nothing else, so a
 * batch carried only in _meta would be invisible to it. This line is what makes the preview real
 * rather than nominal.
 */
export function claimBatchSummary(batch: DiscoveryClaimBatch): string {
  const entities = new Set(
    batch.claims.map((claim) =>
      claim.subject
        .map((key) => `${key.name}=${key.value}@${key.scope ?? ''}`)
        .sort()
        .join(','),
    ),
  ).size;
  const suffix = batch.truncated ? ` (${batch.dropped} dropped by bounds)` : '';
  return `${batch.claims.length} discovery claims about ${entities} entities${suffix}`;
}
