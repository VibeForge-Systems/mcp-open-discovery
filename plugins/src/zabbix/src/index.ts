import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShape } from 'zod';

import { getZabbixClient, normalisedOrigin, parseTime, resolveZabbixConfig, type ZabbixCall } from './client';
import { extractHostDiscoveryClaims } from './claims';
import { claimBatchMeta, claimBatchSummary } from './discovery-claims';
import { parseEnvFlag } from './env-flag';
import { inlineText, jsonBlock } from './markdown-text';
import { buildErrorResponse, buildTextResponse, type ResponseFormat, type ToolResponse } from './shared';
import {
  AlertsInputShape,
  DEFAULT_LIMIT,
  EventsInputShape,
  HostDiscoverInputShape,
  InventoryInputShape,
  MetricsInputShape,
  ProblemsInputShape,
  TriggersInputShape,
  ZabbixIdempotentReadAnnotations,
  ZabbixReadAnnotations,
} from './types';

/**
 * A tool result that also carries a discovery-claim batch on the MCP result _meta.
 *
 * Widened HERE rather than in the canonical response type on purpose. Adding _meta to
 * plugins/scripts/shared-canonical.ts would re-vendor that module into all ten plugins that hold
 * it, moving ten dist hashes, ten manifests and ten committed archives for the benefit of the one
 * plugin that currently extracts claims. The local widening keeps the blast radius at this bundle;
 * the PAYLOAD is still typed by the vendored claims module, so the contract itself is not local.
 */
type ToolResponseWithClaims = ToolResponse & { _meta: Record<string, unknown> };

type ToolRegistration = {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations: Record<string, unknown>;
  handler: (...args: any[]) => Promise<ToolResponse | ToolResponseWithClaims>;
};

type UnknownRecord = Record<string, unknown>;

const severityMap: Record<string, number> = {
  not_classified: 0,
  information: 1,
  warning: 2,
  average: 3,
  high: 4,
  disaster: 5,
};

function asArray(value: unknown): UnknownRecord[] {
  return Array.isArray(value)
    ? value.filter((item): item is UnknownRecord => typeof item === 'object' && item !== null)
    : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asBooleanString(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function getPrimaryAgentInterface(host: UnknownRecord): UnknownRecord | undefined {
  const interfaces = asArray(host.interfaces);
  return (
    interfaces.find((iface) => asString(iface.type) === '1' && asBooleanString(iface.main)) ??
    interfaces.find((iface) => asString(iface.type) === '1') ??
    interfaces[0]
  );
}

/** Zabbix reports 1 for available, 2 for unavailable, and 0 for a host it has not checked. */
function getHostAvailability(host: UnknownRecord): 'available' | 'unavailable' | 'unknown' {
  const raw = asString((getPrimaryAgentInterface(host) ?? host).available);
  return raw === '1' ? 'available' : raw === '2' ? 'unavailable' : 'unknown';
}

function getHostAvailabilityError(host: UnknownRecord): string | null {
  const primaryInterface = getPrimaryAgentInterface(host);
  return asString(primaryInterface?.error) ?? asString(host.error) ?? null;
}

function openCall(args: UnknownRecord, extra?: { signal?: AbortSignal }): ZabbixCall {
  return getZabbixClient(resolveZabbixConfig(args)).startCall(extra?.signal);
}

function limitOf(args: UnknownRecord): number {
  return typeof args.limit === 'number' ? args.limit : DEFAULT_LIMIT;
}

function filterOf(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** The fields shown of each host, user or item that comes with another record. */
function pick(value: unknown, fields: Record<string, string>): UnknownRecord[] {
  return asArray(value).map((record) =>
    Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, record[field]])),
  );
}

const HOST_FIELDS = { hostId: 'hostid', hostname: 'host', displayName: 'name' };

interface EventObject {
  code: number;
  name: string;
  /** Asked only where event.get has it to give. For the hosts of a discovery event it fails with an SQL error. */
  select: UnknownRecord;
}

const HOSTS_OF_EVENT = { selectHosts: Object.values(HOST_FIELDS) };
const TRIGGER_OBJECT: EventObject = {
  code: 0,
  name: 'Trigger',
  select: { ...HOSTS_OF_EVENT, selectRelatedObject: ['triggerid', 'description', 'priority'] },
};
const ITEM_SELECT = { ...HOSTS_OF_EVENT, selectRelatedObject: ['itemid', 'name', 'key_'] };

const hasHosts = (object: EventObject): boolean => 'selectHosts' in object.select;

/**
 * The event sources of Zabbix, the objects each has events about, and its words for `value`. event.get
 * answers for one object at a time, and for triggers unless told otherwise.
 */
const EVENT_SOURCES: Record<string, { code: number; name: string; objects: EventObject[]; values: string[] }> = {
  trigger: { code: 0, name: 'Trigger', objects: [TRIGGER_OBJECT], values: ['OK', 'PROBLEM'] },
  discovery: {
    code: 1,
    name: 'Discovery',
    objects: [
      { code: 1, name: 'Discovered host', select: { selectRelatedObject: ['dhostid', 'status'] } },
      { code: 2, name: 'Discovered service', select: { selectRelatedObject: ['dserviceid', 'port', 'status'] } },
    ],
    values: ['UP', 'DOWN', 'DISCOVERED', 'LOST'],
  },
  autoregistration: {
    code: 2,
    name: 'Auto registration',
    objects: [{ code: 3, name: 'Auto-registered host', select: {} }],
    values: [],
  },
  internal: {
    code: 3,
    name: 'Internal',
    objects: [
      TRIGGER_OBJECT,
      { code: 4, name: 'Item', select: ITEM_SELECT },
      { code: 5, name: 'LLD rule', select: ITEM_SELECT },
    ],
    values: ['NORMAL', 'UNKNOWN'],
  },
};

/**
 * Resolves hostFilter to host IDs, or returns undefined when no filter was given.
 *
 * A filter that matches no host MUST fail. Dropping it would run the query with no host restriction,
 * and the caller would get the whole estate's records as the answer about one host, with nothing in
 * the result to tell. These answers feed a CMDB, where a confident wrong one is worse than an error.
 *
 * The valid names are NOT listed in the error: an estate can hold thousands of hosts, and an error
 * message must not dump the inventory. The match is EXACT against the visible name, so a substring or
 * a technical host name legitimately matches nothing, and the error says so.
 */
async function resolveHostIds(client: ZabbixCall, hostFilter: unknown, what: string): Promise<string[] | undefined> {
  const name = filterOf(hostFilter);
  if (!name) {
    return undefined;
  }
  const hosts = await client.getRecords('host.get', { filter: { name }, output: ['hostid'] });
  const hostIds = hosts.map((host) => asString(host.hostid)).filter((id): id is string => Boolean(id));
  if (!hostIds.length) {
    throw new Error(
      `Host '${name}' not found in Zabbix: hostFilter is matched exactly against the host's visible name, and no host has it. Refusing to return ${what} for every host; omit hostFilter to ask for those.`,
    );
  }
  return hostIds;
}

/** The hosts of each trigger. problem.get names the trigger of a problem and cannot name its hosts. */
async function hostsOfTriggers(client: ZabbixCall, triggerIds: string[]): Promise<Map<string, unknown>> {
  if (!triggerIds.length) {
    return new Map();
  }
  const triggers = await client.getRecords(
    'trigger.get',
    { triggerids: [...new Set(triggerIds)], output: ['triggerid'], selectHosts: Object.values(HOST_FIELDS) },
    ['triggerid'],
    ['hosts'],
  );
  return new Map(triggers.map((trigger) => [asString(trigger.triggerid) ?? '', trigger.hosts]));
}

/** A record's time field. Zabbix uses 0 for something that has not happened. */
function timeOf(value: unknown): string | null {
  const text = asString(value);
  return text && /^[1-9]\d{0,10}$/.test(text) ? isoTime(Number(text)) : null;
}

const isoTime = (seconds: number): string => new Date(seconds * 1000).toISOString();

/**
 * A result together with the query that was run, so a reader can tell what it is an answer to. The
 * json format carries the query beside the items in structuredContent.
 */
function respond(
  result: unknown[],
  headline: string,
  query: UnknownRecord & { limit: number },
  format: ResponseFormat,
): ToolResponse {
  const ran = { ...query, limitReached: result.length >= query.limit };
  const note = ran.limitReached ? '\nThe limit was reached, so there may be more.' : '';
  const response: ToolResponse = buildTextResponse(
    result,
    `${headline}:\n\nQuery: ${JSON.stringify(ran)}${note}\n\n${jsonBlock(result)}`,
    format,
  );
  if (response.structuredContent) {
    response.structuredContent = { items: result, query: ran };
  }
  return response;
}

const MAX_SUGGESTED_GROUP_NAMES = 25;

/**
 * Appends the host group names that DO exist to a group-not-found error.
 *
 * Reached only on the failure path. hostgroup.get's `filter` is an EXACT, case-sensitive match
 * while the tool advertises groupFilter as 'Filter hosts by group name', so by far the likeliest
 * cause of a miss is a spelling or case difference — and the cheapest fix is to show the caller
 * the real names. Cost is one extra round-trip on a request that is already returning an error.
 *
 * Its own failure is swallowed deliberately: the suggestion list is a convenience, and if it
 * cannot be produced the caller must still receive the not-found error, which is the actual
 * answer to their question. A diagnostic must never be able to replace the diagnosis.
 */
async function describeExistingGroups(client: ZabbixCall): Promise<string> {
  try {
    const groups = await client.getRecords('hostgroup.get', { output: ['name'] });
    const names = groups
      .map((group) => asString(group.name))
      .filter((name): name is string => Boolean(name))
      .sort();
    if (!names.length) {
      return ' No host groups are defined on this Zabbix server.';
    }
    const shown = names.slice(0, MAX_SUGGESTED_GROUP_NAMES);
    const more = names.length > shown.length ? `, ... (${names.length} groups total)` : '';
    return ` Existing groups: ${shown.map((name) => inlineText(name)).join(', ')}${more}.`;
  } catch {
    return '';
  }
}

const toolDefinitions: ToolRegistration[] = [
  {
    name: 'mcp_od_zabbix_host_discover',
    description: 'Discover and retrieve hosts from Zabbix monitoring system.',
    inputSchema: HostDiscoverInputShape,
    annotations: ZabbixReadAnnotations,
    handler: async ({ response_format, ...args }, extra) => {
      try {
        // Read before the request, so an unreadable value stops the call instead of wasting it.
        const callerSourcesAllowed = parseEnvFlag(
          'CLAIMS_ALLOW_CALLER_SOURCES',
          process.env.CLAIMS_ALLOW_CALLER_SOURCES,
          false,
        );
        const config = resolveZabbixConfig(args);
        const client = getZabbixClient(config).startCall(extra?.signal);
        const options: UnknownRecord = {
          output: ['hostid', 'host', 'name', 'status', 'available', 'error'],
          // 6.2 renamed selectGroups, and 7.2 ignores the old name.
          [(await client.isAtLeast(6, 2)) ? 'selectHostGroups' : 'selectGroups']: ['name'],
          selectParentTemplates: ['name'],
          selectInterfaces: ['type', 'ip', 'dns', 'port', 'available', 'error', 'main'],
          selectTags: ['tag', 'value'],
          limit: limitOf(args),
        };

        // A filter the caller SUPPLIED must never be silently dropped.
        //
        // This tool feeds a CMDB, where answering a different question than the one asked is
        // worse than failing: an unresolvable groupFilter used to leave the filter empty, and an
        // empty filter means "no filtering" to Zabbix, so the caller who asked "which hosts are
        // in group X" received the first 100 hosts in the estate under the banner
        // "Successfully discovered 100 hosts". Nothing downstream can tell that apart from a
        // correct answer — there is no error flag, no warning, and the host list looks plausible.
        // So an unresolvable filter fails, naming the value that did not match.
        //
        // An ABSENT groupFilter is NOT an error: an unfiltered discovery is a legitimate request,
        // which is why the guard is on "supplied and did not resolve", not on "no group ids".
        if (typeof args.groupFilter === 'string' && args.groupFilter) {
          const groups = await client.getRecords('hostgroup.get', {
            filter: { name: args.groupFilter },
            output: ['groupid'],
          });
          // Exact-name matching returns at most one group, so first-match is not a narrowing here.
          const firstGroupId = asString(groups[0]?.groupid);
          if (!firstGroupId) {
            throw new Error(
              `Host group '${args.groupFilter}' not found in Zabbix.${await describeExistingGroups(client)}`,
            );
          }
          // groupids is a TOP-LEVEL host.get parameter. It used to be passed inside `filter`,
          // which Zabbix applies only to columns of the host object itself; groupids is not one,
          // so even a group that resolved correctly restricted nothing and the whole estate came
          // back. Same silent-drop failure, one level further in.
          options.groupids = firstGroupId;
        }

        // templateFilter was declared in the input schema and then never read by this handler, so
        // host_discover({ templateFilter: X }) returned every host and reported success for ANY
        // value, including template names that exist. Accepting a filter and ignoring it is the
        // same defect as dropping one that fails to resolve, so it is wired up here rather than
        // left advertised-but-inert. host.get cannot filter by template NAME; it takes
        // templateids, which is what this lookup resolves.
        if (typeof args.templateFilter === 'string' && args.templateFilter) {
          // `host` is a template's TECHNICAL name — the field template.get filters on. A
          // template's visible `name` can differ, hence the hint in the error below.
          const templates = await client.getRecords('template.get', {
            filter: { host: args.templateFilter },
            output: ['templateid'],
          });
          const firstTemplateId = asString(templates[0]?.templateid);
          if (!firstTemplateId) {
            // Groups are enumerated on a miss and templates are not: a stock Zabbix ships
            // hundreds of templates, so the list would be unreadable rather than helpful. The
            // matching rule is named instead, because that is the actionable part.
            throw new Error(
              `Template '${args.templateFilter}' not found in Zabbix. templateFilter is matched exactly (case-sensitively) against a template's technical name, which can differ from its visible name.`,
            );
          }
          options.templateids = firstTemplateId;
        }

        const groupList = 'selectHostGroups' in options ? 'hostgroups' : 'groups';
        const records = await client.getRecords(
          'host.get',
          options,
          ['hostid', 'host', 'status'],
          [groupList, 'parentTemplates', 'interfaces', 'tags'],
        );
        const hosts = records.map((host): UnknownRecord => ({
          ...host,
          groups: host[groupList],
          templates: host.parentTemplates,
        }));
        const result = hosts.map((host) => ({
          hostId: asString(host.hostid),
          hostname: asString(host.host),
          displayName: asString(host.name),
          status: asString(host.status) === '0' ? 'enabled' : 'disabled',
          availability: getHostAvailability(host),
          error: getHostAvailabilityError(host),
          groups: asArray(host.groups)
            .map((group) => asString(group.name))
            .filter(Boolean),
          templates: asArray(host.templates)
            .map((template) => asString(template.name))
            .filter(Boolean),
          interfaces: asArray(host.interfaces).map((iface) => ({
            type: iface.type,
            ip: iface.ip,
            dns: iface.dns,
            port: iface.port,
          })),
          tags: asArray(host.tags).map((tag) => ({ tag: tag.tag, value: tag.value })),
        }));
        // CLAIMS ARE EXTRACTED FROM THE RAW RECORDS, NOT FROM `result`.
        //
        // `result` is worded for a reader: it says unknown for a host that Zabbix has never checked.
        // Asserting that as a claim would put our own missing data into a ledger that keeps it.
        // ./claims reads the raw value and emits no availability claim at all when Zabbix reported
        // none.
        //
        // A server the CALLER named is not one the operator vouches for, so its answers become
        // claims only when the operator allows it, and then every claim says where it came from.
        const claimBatch =
          config.callerChosen && !callerSourcesAllowed
            ? null
            : extractHostDiscoveryClaims({
                hosts,
                baseUrl: config.baseUrl,
                asserter: 'mcp-open-discovery/mcp_od_zabbix_host_discover',
                assertedAt: new Date().toISOString(),
                ...(config.callerChosen
                  ? { source: { origin: normalisedOrigin(config.baseUrl, 'baseUrl'), configured: false as const } }
                  : {}),
              });
        const claimNote = claimBatch
          ? claimBatchSummary(claimBatch)
          : 'no discovery claims: the call named this server, and CLAIMS_ALLOW_CALLER_SOURCES is off';
        const response = respond(
          result,
          `Successfully discovered ${result.length} hosts from Zabbix (${claimNote})`,
          {
            group: filterOf(args.groupFilter) ?? 'all',
            template: filterOf(args.templateFilter) ?? 'all',
            limit: limitOf(args),
          },
          response_format,
        );
        // The batch travels on the result _meta, which is a sibling of `content` and therefore
        // survives the markdown branch where structuredContent is deliberately withheld. Written
        // through the canonical wrapper so nothing can land beside the keys the SDK validates.
        return claimBatch ? { ...response, _meta: claimBatchMeta(claimBatch) } : response;
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_zabbix_get_metrics',
    description: 'Retrieve the latest value of each metric of a host from Zabbix.',
    inputSchema: MetricsInputShape,
    annotations: ZabbixIdempotentReadAnnotations,
    handler: async ({ response_format, ...args }, extra) => {
      try {
        if (filterOf(args.timeFrom) || filterOf(args.timeTill)) {
          // They used to be accepted and ignored, which passed the latest values off as history.
          throw new Error(
            'timeFrom and timeTill are not supported: this tool returns the latest value of each item. Leave them out.',
          );
        }
        const client = openCall(args, extra);
        const hosts = await client.getRecords('host.get', {
          filter: { host: args.hostName },
          output: ['hostid', 'host', 'name'],
        });
        const host = hosts[0];
        const hostId = asString(host?.hostid);
        if (!host || !hostId) {
          throw new Error(`Host '${String(args.hostName)}' not found in Zabbix`);
        }
        const items = await client.getRecords(
          'item.get',
          {
            hostids: hostId,
            output: ['itemid', 'name', 'key_', 'type', 'units', 'lastvalue', 'lastclock'],
            search: typeof args.itemFilter === 'string' && args.itemFilter ? { name: args.itemFilter } : undefined,
            limit: limitOf(args),
            sortfield: 'name',
          },
          ['itemid'],
        );
        const result = {
          host: {
            hostId,
            hostname: asString(host.host),
            displayName: asString(host.name),
          },
          items: items.map((item) => ({
            itemId: asString(item.itemid),
            name: asString(item.name),
            key: asString(item.key_),
            type: item.type,
            units: item.units,
            lastValue: item.lastvalue,
            lastUpdate: timeOf(item.lastclock),
          })),
          query: {
            itemFilter: filterOf(args.itemFilter) ?? 'all',
            limit: limitOf(args),
            limitReached: items.length >= limitOf(args),
          },
        };
        return buildTextResponse(
          result,
          `Successfully retrieved ${result.items.length} metrics from Zabbix host '${String(args.hostName)}':\n\n${jsonBlock(result)}`,
          response_format,
        );
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_zabbix_get_alerts',
    description: 'Retrieve alerts and notifications from Zabbix.',
    inputSchema: AlertsInputShape,
    annotations: ZabbixReadAnnotations,
    handler: async ({ response_format, ...args }, extra) => {
      try {
        const client = openCall(args, extra);
        const options: UnknownRecord = {
          output: ['alertid', 'actionid', 'eventid', 'clock', 'sendto', 'subject', 'message', 'status', 'alerttype'],
          selectHosts: ['host', 'name'],
          selectUsers: ['userid', 'name'],
          limit: limitOf(args),
          sortfield: 'clock',
          sortorder: 'DESC',
        };
        // actionids and eventids belong beside `filter`, not in it: there, Zabbix 6.4 ignores them and
        // answers with every alert, and 7.0 refuses the call.
        //
        // An empty ID list is a filter that can match nothing, so honouring it as "unset" turns
        // `actionIds: []` into "every alert in the estate" — the caller asked to narrow and got
        // the opposite. The old `&& args.actionIds.length` guard did exactly that, silently.
        // Erroring is a real behaviour change for any caller that sent [] to mean "no filter",
        // and that is the point: this server feeds a CMDB, where a confidently wrong answer is
        // undetectable downstream while an error is not.
        if (Array.isArray(args.actionIds)) {
          if (!args.actionIds.length) {
            throw new Error(
              'actionIds was supplied as an empty array, which cannot match any alert. Omit actionIds to search all actions, or supply at least one action ID.',
            );
          }
          options.actionids = args.actionIds;
        }
        if (Array.isArray(args.eventIds)) {
          if (!args.eventIds.length) {
            throw new Error(
              'eventIds was supplied as an empty array, which cannot match any alert. Omit eventIds to search all events, or supply at least one event ID.',
            );
          }
          options.eventids = args.eventIds;
        }
        const hostIds = await resolveHostIds(client, args.hostFilter, 'alerts');
        if (hostIds) {
          options.hostids = hostIds;
        }
        const alerts = await client.getRecords('alert.get', options, ['alertid'], ['hosts', 'users']);
        const statusNames = ['Not sent', 'Sent', 'Failed'];
        const alertTypeNames = ['Message', 'Command'];
        const result = alerts.map((alert) => ({
          alertId: asString(alert.alertid),
          actionId: asString(alert.actionid),
          eventId: asString(alert.eventid),
          timestamp: timeOf(alert.clock),
          recipient: asString(alert.sendto),
          subject: asString(alert.subject),
          message: asString(alert.message),
          status: statusNames[Number.parseInt(asString(alert.status) ?? '-1', 10)] ?? 'Unknown',
          type: alertTypeNames[Number.parseInt(asString(alert.alerttype) ?? '-1', 10)] ?? 'Unknown',
          hosts: pick(alert.hosts, { host: 'host', name: 'name' }),
          users: pick(alert.users, { userid: 'userid', name: 'name' }),
        }));
        return respond(
          result,
          `Retrieved ${result.length} alerts from Zabbix`,
          {
            hosts: filterOf(args.hostFilter) ?? 'all',
            actionIds: args.actionIds ?? 'all',
            eventIds: args.eventIds ?? 'all',
            limit: limitOf(args),
          },
          response_format,
        );
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_zabbix_get_inventory',
    description: 'Retrieve detailed inventory information for hosts from Zabbix.',
    inputSchema: InventoryInputShape,
    annotations: ZabbixIdempotentReadAnnotations,
    handler: async ({ response_format, ...args }, extra) => {
      try {
        const client = openCall(args, extra);
        const options: UnknownRecord = {
          output: ['hostid', 'host', 'name', 'inventory_mode'],
          selectInventory: 'extend',
          limit: limitOf(args),
        };
        if (typeof args.hostFilter === 'string' && args.hostFilter) {
          options.search = { name: args.hostFilter };
        }
        if (typeof args.inventoryMode === 'string' && args.inventoryMode) {
          const modeMap: Record<string, number> = { disabled: -1, manual: 0, automatic: 1 };
          options.filter = { inventory_mode: modeMap[args.inventoryMode] };
        }
        const hosts = await client.getRecords('host.get', options, ['hostid', 'host', 'inventory_mode']);
        const result = hosts.map((host) => ({
          hostId: asString(host.hostid),
          hostname: asString(host.host),
          displayName: asString(host.name),
          inventoryMode:
            asString(host.inventory_mode) === '-1'
              ? 'disabled'
              : asString(host.inventory_mode) === '0'
                ? 'manual'
                : 'automatic',
          inventory: host.inventory ?? {},
        }));
        return respond(
          result,
          `Host inventory data (${result.length} hosts)`,
          {
            hosts: filterOf(args.hostFilter) ?? 'all',
            inventoryMode: filterOf(args.inventoryMode) ?? 'all',
            limit: limitOf(args),
          },
          response_format,
        );
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_zabbix_get_problems',
    description: 'Retrieve current active problems from Zabbix.',
    inputSchema: ProblemsInputShape,
    annotations: ZabbixReadAnnotations,
    handler: async ({ response_format, ...args }, extra) => {
      try {
        const client = openCall(args, extra);
        const options: UnknownRecord = {
          output: ['eventid', 'objectid', 'clock', 'name', 'severity', 'acknowledged'],
          selectAcknowledges: ['clock', 'message', 'userid'],
          limit: limitOf(args),
        };
        const hostIds = await resolveHostIds(client, args.hostFilter, 'problems');
        if (hostIds) {
          options.hostids = hostIds;
        }
        if (typeof args.severityFilter === 'string') {
          options.severities = [severityMap[args.severityFilter]];
        }
        if (typeof args.acknowledged === 'boolean') {
          options.acknowledged = args.acknowledged;
        }
        if (args.recent === true) {
          options.time_from = Math.floor((Date.now() - 86400000) / 1000);
        }
        const problems = await client.getRecords('problem.get', options, ['eventid', 'objectid'], ['acknowledges']);
        const hostsByTrigger = await hostsOfTriggers(
          client,
          problems.map((problem) => asString(problem.objectid) ?? ''),
        );
        const severityNames = ['Not classified', 'Information', 'Warning', 'Average', 'High', 'Disaster'];
        const result = problems.map((problem) => ({
          eventId: asString(problem.eventid),
          triggerId: asString(problem.objectid),
          timestamp: timeOf(problem.clock),
          name: asString(problem.name),
          severity: severityNames[Number.parseInt(asString(problem.severity) ?? '-1', 10)] ?? 'Unknown',
          acknowledged: asBooleanString(problem.acknowledged),
          hosts: pick(hostsByTrigger.get(asString(problem.objectid) ?? ''), HOST_FIELDS),
          acknowledges: asArray(problem.acknowledges).map((ack) => ({
            timestamp: timeOf(ack.clock),
            message: ack.message,
            userId: ack.userid,
          })),
        }));
        return respond(
          result,
          `Active problems (${result.length} problems)`,
          {
            hosts: filterOf(args.hostFilter) ?? 'all',
            severity: args.severityFilter ?? 'all',
            acknowledged: args.acknowledged ?? 'all',
            timeFrom: typeof options.time_from === 'number' ? isoTime(options.time_from) : 'any',
            limit: limitOf(args),
          },
          response_format,
        );
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_zabbix_get_events',
    description: 'Retrieve historical events from Zabbix for audit and analysis.',
    inputSchema: EventsInputShape,
    annotations: ZabbixReadAnnotations,
    handler: async ({ response_format, ...args }, extra) => {
      try {
        const timeFrom = parseTime(asString(args.timeFrom), 'timeFrom');
        const timeTill = parseTime(asString(args.timeTill), 'timeTill');
        if (timeFrom !== undefined && timeTill !== undefined && timeFrom > timeTill) {
          throw new Error('timeFrom is later than timeTill, so no event can match.');
        }
        const eventType = filterOf(args.eventType) ?? 'trigger';
        const source = EVENT_SOURCES[eventType];
        if (!source) {
          throw new Error(`Unknown eventType '${eventType}'.`);
        }
        if (filterOf(args.hostFilter) && !source.objects.some(hasHosts)) {
          // Zabbix 6.4 ignores the filter here and answers with every event, and 8.0 fails with a database error.
          throw new Error(`hostFilter cannot be used with eventType '${eventType}': these events belong to no host.`);
        }
        const client = openCall(args, extra);
        const options: UnknownRecord = {
          output: ['eventid', 'source', 'object', 'objectid', 'clock', 'value', 'acknowledged', 'name'],
          sortfield: 'clock',
          sortorder: 'DESC',
          limit: limitOf(args),
        };
        const hostIds = await resolveHostIds(client, args.hostFilter, 'events');
        if (hostIds) {
          options.hostids = hostIds;
        }
        if (typeof timeFrom === 'number') {
          options.time_from = timeFrom;
        }
        if (typeof timeTill === 'number') {
          options.time_till = timeTill;
        }
        if (typeof args.acknowledged === 'boolean') {
          options.acknowledged = args.acknowledged;
        }
        const found: Array<{ event: UnknownRecord; object: EventObject }> = [];
        for (const object of source.objects) {
          const events = await client.getRecords(
            'event.get',
            { ...options, ...object.select, source: source.code, object: object.code },
            ['eventid', 'clock', 'value'],
            hasHosts(object) ? ['hosts'] : [],
          );
          found.push(...events.map((event) => ({ event, object })));
        }
        const newestFirst = (field: string) => (left: { event: UnknownRecord }, right: { event: UnknownRecord }) =>
          Number(right.event[field]) - Number(left.event[field]);
        found.sort((left, right) => newestFirst('clock')(left, right) || newestFirst('eventid')(left, right));
        const result = found.slice(0, limitOf(args)).map(({ event, object }) => ({
          eventId: asString(event.eventid),
          source: source.name,
          objectType: object.name,
          objectId: asString(event.objectid),
          timestamp: timeOf(event.clock),
          value: source.values[Number(event.value)] ?? null,
          acknowledged: asBooleanString(event.acknowledged),
          name: asString(event.name),
          hosts: pick(event.hosts, HOST_FIELDS),
          relatedObject: event.relatedObject ?? null,
        }));
        return respond(
          result,
          `Historical events (${result.length} events)`,
          {
            hosts: filterOf(args.hostFilter) ?? 'all',
            eventType,
            acknowledged: args.acknowledged ?? 'all',
            timeFrom: timeFrom === undefined ? 'any' : isoTime(timeFrom),
            timeTill: timeTill === undefined ? 'any' : isoTime(timeTill),
            limit: limitOf(args),
          },
          response_format,
        );
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_zabbix_get_triggers',
    description: 'Retrieve and manage trigger configurations from Zabbix.',
    inputSchema: TriggersInputShape,
    annotations: ZabbixIdempotentReadAnnotations,
    handler: async ({ response_format, ...args }, extra) => {
      try {
        const client = openCall(args, extra);
        const options: UnknownRecord = {
          output: ['triggerid', 'description', 'expression', 'status', 'priority', 'lastchange', 'value', 'error'],
          selectHosts: ['hostid', 'host', 'name'],
          selectItems: ['itemid', 'name', 'key_'],
          expandExpression: true,
          sortfield: 'priority',
          sortorder: 'DESC',
          limit: limitOf(args),
        };
        const hostIds = await resolveHostIds(client, args.hostFilter, 'triggers');
        if (hostIds) {
          options.hostids = hostIds;
        }
        const filter: UnknownRecord = {};
        if (typeof args.statusFilter === 'string') {
          filter.status = args.statusFilter === 'enabled' ? 0 : 1;
        }
        if (typeof args.severityFilter === 'string') {
          filter.priority = severityMap[args.severityFilter];
        }
        if (args.activeOnly === true) {
          filter.value = 1;
        }
        if (Object.keys(filter).length) {
          options.filter = filter;
        }
        if (typeof args.templated === 'boolean') {
          options.templated = args.templated;
        }
        const triggers = await client.getRecords(
          'trigger.get',
          options,
          ['triggerid', 'status', 'value'],
          ['hosts', 'items'],
        );
        const severityNames = ['Not classified', 'Information', 'Warning', 'Average', 'High', 'Disaster'];
        const result = triggers.map((trigger) => ({
          triggerId: asString(trigger.triggerid),
          description: asString(trigger.description),
          expression: asString(trigger.expression),
          status: asString(trigger.status) === '0' ? 'enabled' : 'disabled',
          severity: severityNames[Number.parseInt(asString(trigger.priority) ?? '-1', 10)] ?? 'Unknown',
          lastChange: timeOf(trigger.lastchange),
          value: asString(trigger.value) === '1' ? 'PROBLEM' : 'OK',
          error: asString(trigger.error) ?? null,
          hosts: pick(trigger.hosts, HOST_FIELDS),
          items: pick(trigger.items, { itemId: 'itemid', name: 'name', key: 'key_' }),
        }));
        return respond(
          result,
          `Zabbix triggers (${result.length} triggers)`,
          {
            hosts: filterOf(args.hostFilter) ?? 'all',
            status: args.statusFilter ?? 'all',
            severity: args.severityFilter ?? 'all',
            activeOnly: args.activeOnly === true,
            templated: args.templated ?? 'all',
            limit: limitOf(args),
          },
          response_format,
        );
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
];

export async function createPlugin(server: McpServer): Promise<void> {
  for (const tool of toolDefinitions) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      },
      tool.handler as unknown as Parameters<typeof server.registerTool>[2],
    );
  }
}
