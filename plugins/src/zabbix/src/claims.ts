// DISCOVERY-CLAIM EXTRACTION FOR ZABBIX HOST DISCOVERY.
//
// A thick extractor, deliberately: it is the only thing that knows what a Zabbix host record
// MEANS. Everything after it — bounding, encoding, export — is generic and lives in the host.
// This file reads one tool's own output and returns claims; it performs no identity resolution,
// reads no environment, and makes no network call.
//
// WHY THIS DOES NOT REUSE getHostAvailability FROM index.ts, which is the subtlest thing here.
//
// That helper answers available-or-unavailable: `asString(iface.available) === '1' ? 'available' :
// 'unavailable'`. Zabbix's `available` field is TRI-STATE — 0 means unknown or never checked, 1
// means available, 2 means unavailable — so a host Zabbix has not yet probed is reported by that
// helper as UNAVAILABLE. For a human reading a tool result that is a small inaccuracy. As a CLAIM
// it is a fact about the device manufactured out of our own missing data, asserted at confidence
// 0.9 into a ledger that will keep it.
//
// This repo already holds the precedent and the reasoning, in the SNMP plugin: decodeIfMibStatus
// returns undefined rather than down for an unreadable interface, because otherwise the tool
// would publish a claim about the device made out of data it never collected. So availability here
// is claimed ONLY for a value this extractor positively recognises, and an unknown availability
// produces NO CLAIM AT ALL rather than a confident wrong one.
//
// The existing helper is left exactly as it is. Changing what the tool returns to its callers is a
// wire-contract change and belongs in its own decision, not smuggled in beside a new feature.

import {
  ALIAS_KEYS,
  CLAIM_CONFIDENCE,
  aliasKey,
  aliasKeys,
  buildClaimBatch,
  type AliasKey,
  type ClaimDraft,
  type ClaimSource,
  type DiscoveryClaimBatch,
} from './discovery-claims';

type UnknownRecord = Record<string, unknown>;

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function records(value: unknown): UnknownRecord[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is UnknownRecord => typeof entry === 'object' && entry !== null)
    : [];
}

/**
 * The Zabbix instance a hostid belongs to, as a scope.
 *
 * A hostid is an integer unique only WITHIN one Zabbix server, so unscoped it collides the moment
 * a second instance is probed. The hostname of the configured base URL is used rather than the URL
 * itself: it is stable, it identifies the instance, and it cannot carry a userinfo component or a
 * query string, so nothing credential-shaped can reach a claim through it.
 */
export function zabbixInstanceScope(baseUrl: string): string | null {
  try {
    const parsed = new URL(baseUrl);
    return parsed.hostname.length > 0 ? parsed.hostname : null;
  } catch {
    return null;
  }
}

/**
 * The subject keys for one Zabbix host.
 *
 * TWO JUDGEMENTS, both deliberate:
 *
 *   host.name is claimed ONLY when the technical name looks fully qualified. The semantic
 *   convention defines host.name as an FQDN, and Zabbix's `host` field is a free-text technical
 *   name that is frequently a bare label like sw1 or db-primary. A bare label asserted as an FQDN
 *   is a weak key that collides across sites, so it is omitted rather than guessed at. The
 *   hostid remains, and it is the strong key.
 *
 *   NO IP ALIAS KEY, even though interfaces carry addresses. Scope is part of an identity, and an
 *   address is only unique inside a VLAN, VRF or subnet that Zabbix does not report here. An
 *   unscoped IP key would fuse every estate that uses the same private range. Addresses are still
 *   reported, as a descriptive property rather than an identity.
 */
function subjectFor(host: UnknownRecord, instanceScope: string | null): AliasKey[] {
  const hostId = text(host.hostid);
  const technicalName = text(host.host);
  const looksQualified = typeof technicalName === 'string' && technicalName.includes('.');
  return aliasKeys([
    instanceScope
      ? aliasKey(ALIAS_KEYS.zabbixHostId, hostId, instanceScope)
      : aliasKey(ALIAS_KEYS.zabbixHostId, hostId),
    looksQualified ? aliasKey(ALIAS_KEYS.hostName, technicalName) : null,
  ]);
}

/** Zabbix `status`: 0 is monitored, 1 is not monitored. Anything else is not claimed. */
function monitoringStatus(host: UnknownRecord): 'monitored' | 'not_monitored' | null {
  const status = text(host.status);
  if (status === '0') {
    return 'monitored';
  }
  if (status === '1') {
    return 'not_monitored';
  }
  return null;
}

/**
 * Zabbix `available`: 0 unknown, 1 available, 2 unavailable.
 *
 * Returns null for 0 and for anything unrecognised, which is what keeps an unprobed host from
 * being claimed as unreachable. See the header.
 */
function agentAvailability(host: UnknownRecord): 'available' | 'unavailable' | null {
  const interfaces = records(host.interfaces);
  const agentInterface = interfaces.find((entry) => text(entry.type) === '1') ?? interfaces[0];
  const raw = text(agentInterface?.available) ?? text(host.available);
  if (raw === '1') {
    return 'available';
  }
  if (raw === '2') {
    return 'unavailable';
  }
  return null;
}

/** One interface as a descriptive value. Addresses only; nothing here is an identity. */
function describeInterface(entry: UnknownRecord): UnknownRecord {
  const described: UnknownRecord = {};
  const ip = text(entry.ip);
  const dns = text(entry.dns);
  const port = text(entry.port);
  const type = text(entry.type);
  // Keys are omitted rather than set to undefined so an absent address does not serialise as a
  // present-but-empty one in the encoded attribute.
  if (type) {
    described.type = type;
  }
  if (ip) {
    described.ip = ip;
  }
  if (dns) {
    described.dns = dns;
  }
  if (port) {
    described.port = port;
  }
  return described;
}

export interface HostDiscoveryClaimInput {
  /** The raw host.get records, NOT the mapped tool result: the mapping is lossy for availability. */
  hosts: unknown;
  /** The configured Zabbix base URL, used only to derive an instance scope. */
  baseUrl: string;
  /** The tool that observed this, as a service principal. */
  asserter: string;
  /** When we looked. Supplied by the caller so one call stamps one time across every claim. */
  assertedAt: string;
  /** Set when the call, not the operator, named the Zabbix server. */
  source?: ClaimSource;
}

/**
 * Claims from one host.get call.
 *
 * Every claim carries the Zabbix API confidence, because every one of them is an authenticated
 * read of a system describing its own inventory. A host with no usable subject key contributes
 * nothing and is counted as dropped by the batch builder, never emitted as an assertion about an
 * entity that cannot be named.
 */
export function extractHostDiscoveryClaims(input: HostDiscoveryClaimInput): DiscoveryClaimBatch {
  const instanceScope = zabbixInstanceScope(input.baseUrl);
  const evidence = 'zabbix:host.get';
  const drafts: ClaimDraft[] = [];

  for (const host of records(input.hosts)) {
    const subject = subjectFor(host, instanceScope);
    if (subject.length === 0) {
      continue;
    }

    drafts.push({
      type: 'observed',
      subject,
      predicate: 'present_in_monitoring',
      value: true,
      confidence: CLAIM_CONFIDENCE.zabbixApi,
      evidence_ref: evidence,
    });

    const visibleName = text(host.name);
    if (visibleName) {
      drafts.push({
        type: 'has_property',
        subject,
        predicate: 'display_name',
        value: visibleName,
        confidence: CLAIM_CONFIDENCE.zabbixApi,
        evidence_ref: evidence,
      });
    }

    const status = monitoringStatus(host);
    if (status) {
      drafts.push({
        type: 'has_property',
        subject,
        predicate: 'monitoring_status',
        value: status,
        confidence: CLAIM_CONFIDENCE.zabbixApi,
        evidence_ref: evidence,
      });
    }

    const availability = agentAvailability(host);
    if (availability) {
      // Only ever reached for a value Zabbix positively reported. An unknown availability is
      // absent from the batch rather than claimed, which is the point of the header note.
      drafts.push({
        type: 'has_property',
        subject,
        predicate: 'agent_availability',
        value: availability,
        confidence: CLAIM_CONFIDENCE.zabbixApi,
        evidence_ref: evidence,
      });
    }

    const interfaces = records(host.interfaces)
      .map(describeInterface)
      .filter((entry) => Object.keys(entry).length > 0);
    if (interfaces.length > 0) {
      drafts.push({
        type: 'has_property',
        subject,
        predicate: 'interfaces',
        value: interfaces,
        confidence: CLAIM_CONFIDENCE.zabbixApi,
        evidence_ref: evidence,
      });
    }

    for (const group of records(host.groups)) {
      const groupName = text(group.name);
      if (groupName) {
        drafts.push({
          type: 'relates_to',
          subject,
          predicate: 'member_of_host_group',
          value: groupName,
          confidence: CLAIM_CONFIDENCE.zabbixApi,
          evidence_ref: evidence,
        });
      }
    }

    for (const template of records(host.templates)) {
      const templateName = text(template.name);
      if (templateName) {
        drafts.push({
          type: 'relates_to',
          subject,
          predicate: 'monitored_by_template',
          value: templateName,
          confidence: CLAIM_CONFIDENCE.zabbixApi,
          evidence_ref: evidence,
        });
      }
    }

    const tags = records(host.tags)
      .map((tag) => ({ tag: text(tag.tag), value: text(tag.value) }))
      .filter((tag): tag is { tag: string; value: string | undefined } => typeof tag.tag === 'string');
    if (tags.length > 0) {
      drafts.push({
        type: 'has_property',
        subject,
        predicate: 'tags',
        value: tags,
        confidence: CLAIM_CONFIDENCE.zabbixApi,
        evidence_ref: evidence,
      });
    }
  }

  return buildClaimBatch({
    asserter: input.asserter,
    asserted_at: input.assertedAt,
    drafts,
    ...(input.source ? { source: input.source } : {}),
  });
}
