import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShape } from 'zod';

import { getZabbixClient, parseTimeString, resolveZabbixConfig } from './client';
import { extractHostDiscoveryClaims } from './claims';
import { claimBatchMeta, claimBatchSummary } from './discovery-claims';
import { buildErrorResponse, buildTextResponse, type ToolResponse } from './shared';
import {
  AlertsInputShape,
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

function getHostAvailability(host: UnknownRecord): 'available' | 'unavailable' {
  const primaryInterface = getPrimaryAgentInterface(host);
  if (primaryInterface) {
    return asString(primaryInterface.available) === '1' ? 'available' : 'unavailable';
  }

  return asString(host.available) === '1' ? 'available' : 'unavailable';
}

function getHostAvailabilityError(host: UnknownRecord): string | null {
  const primaryInterface = getPrimaryAgentInterface(host);
  return asString(primaryInterface?.error) ?? asString(host.error) ?? null;
}

type ZabbixApiCaller = { apiRequest<T>(method: string, params?: UnknownRecord): Promise<T> };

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
async function describeExistingGroups(client: ZabbixApiCaller): Promise<string> {
  try {
    const groups = await client.apiRequest<UnknownRecord[]>('hostgroup.get', { output: ['name'] });
    const names = groups
      .map((group) => asString(group.name))
      .filter((name): name is string => Boolean(name))
      .sort();
    if (!names.length) {
      return ' No host groups are defined on this Zabbix server.';
    }
    const shown = names.slice(0, MAX_SUGGESTED_GROUP_NAMES);
    const more = names.length > shown.length ? `, ... (${names.length} groups total)` : '';
    return ` Existing groups: ${shown.join(', ')}${more}.`;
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
    handler: async ({ response_format, ...args }) => {
      try {
        const config = resolveZabbixConfig(args);
        const client = getZabbixClient(config);
        const options: UnknownRecord = {
          output: ['hostid', 'host', 'name', 'status', 'available', 'error'],
          selectGroups: ['name'],
          selectTemplates: ['name'],
          selectInterfaces: ['type', 'ip', 'dns', 'port', 'available', 'error', 'main'],
          selectTags: ['tag', 'value'],
          limit: typeof args.limit === 'number' ? args.limit : 100,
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
          const groups = await client.apiRequest<UnknownRecord[]>('hostgroup.get', {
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
          const templates = await client.apiRequest<UnknownRecord[]>('template.get', {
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

        const hosts = await client.apiRequest<UnknownRecord[]>('host.get', options);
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
        // `result` has already collapsed Zabbix's tri-state `available` into available-or-
        // unavailable, so a host Zabbix has never checked reads as unavailable. Asserting that as
        // a claim would publish a fact about the device manufactured out of our own missing data,
        // at high confidence, into a ledger that keeps it. ./claims reads the raw value and emits
        // no availability claim at all when Zabbix reported none.
        const claimBatch = extractHostDiscoveryClaims({
          hosts,
          baseUrl: config.baseUrl,
          asserter: 'mcp-open-discovery/mcp_od_zabbix_host_discover',
          assertedAt: new Date().toISOString(),
        });
        const response = buildTextResponse(
          result,
          `Successfully discovered ${result.length} hosts from Zabbix:\n\n${JSON.stringify(result, null, 2)}\n\n${claimBatchSummary(claimBatch)}.`,
          response_format,
        );
        // The batch travels on the result _meta, which is a sibling of `content` and therefore
        // survives the markdown branch where structuredContent is deliberately withheld. Written
        // through the canonical wrapper so nothing can land beside the keys the SDK validates.
        return { ...response, _meta: claimBatchMeta(claimBatch) };
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_zabbix_get_metrics',
    description: 'Retrieve performance metrics and historical data from Zabbix.',
    inputSchema: MetricsInputShape,
    annotations: ZabbixIdempotentReadAnnotations,
    handler: async ({ response_format, ...args }) => {
      try {
        const client = getZabbixClient(resolveZabbixConfig(args));
        const hosts = await client.apiRequest<UnknownRecord[]>('host.get', {
          filter: { host: args.hostName },
          output: ['hostid', 'host', 'name'],
        });
        const host = hosts[0];
        const hostId = asString(host?.hostid);
        if (!host || !hostId) {
          throw new Error(`Host '${String(args.hostName)}' not found in Zabbix`);
        }
        const items = await client.apiRequest<UnknownRecord[]>('item.get', {
          hostids: hostId,
          output: ['itemid', 'name', 'key_', 'type', 'units', 'lastvalue', 'lastclock'],
          search: typeof args.itemFilter === 'string' && args.itemFilter ? { name: args.itemFilter } : undefined,
          limit: typeof args.limit === 'number' ? args.limit : 100,
          sortfield: 'name',
        });
        const result = {
          host: {
            hostId,
            hostname: asString(host.host),
            displayName: asString(host.name),
          },
          items: items.map((item) => {
            const lastclock = asString(item.lastclock);
            return {
              itemId: asString(item.itemid),
              name: asString(item.name),
              key: asString(item.key_),
              type: item.type,
              units: item.units,
              lastValue: item.lastvalue,
              lastUpdate: lastclock ? new Date(Number.parseInt(lastclock, 10) * 1000).toISOString() : null,
            };
          }),
        };
        return buildTextResponse(
          result,
          `Successfully retrieved ${result.items.length} metrics from Zabbix host '${String(args.hostName)}':\n\n${JSON.stringify(result, null, 2)}`,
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
    handler: async ({ response_format, ...args }) => {
      try {
        const client = getZabbixClient(resolveZabbixConfig(args));
        // OPEN QUESTION, deliberately not changed here: Zabbix's `filter` matches column names
        // (`actionid`/`eventid`, singular) whereas `actionids`/`eventids` are top-level alert.get
        // parameters, and Zabbix drops unrecognised filter keys silently — so these two may never
        // have narrowed anything. Confirming that needs a live Zabbix, and swapping the placement
        // unverified would trade a silent drop for silently-WRONG results against a CMDB, which is
        // worse. Tracked apart from the hostFilter fix below; do not "tidy" it in passing.
        const filter: UnknownRecord = {};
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
          filter.actionids = args.actionIds;
        }
        if (Array.isArray(args.eventIds)) {
          if (!args.eventIds.length) {
            throw new Error(
              'eventIds was supplied as an empty array, which cannot match any alert. Omit eventIds to search all events, or supply at least one event ID.',
            );
          }
          filter.eventids = args.eventIds;
        }
        const options: UnknownRecord = {
          output: ['alertid', 'actionid', 'eventid', 'clock', 'sendto', 'subject', 'message', 'status', 'alerttype'],
          selectHosts: ['host', 'name'],
          selectUsers: ['userid', 'name'],
          filter,
          limit: typeof args.limit === 'number' ? args.limit : 100,
          sortfield: 'clock',
          sortorder: 'DESC',
        };
        // hostFilter has been advertised in AlertsInputShape since this tool was written and was
        // never read here: alert.get ran unscoped, so "alerts for host X" returned the most
        // recent alerts for the ENTIRE estate under the heading "Retrieved N alerts from Zabbix"
        // — success, no warning, no isError. Resolving the host and scoping the query is the
        // missing half of the feature; failing when it does not resolve is the other half, and
        // they have to land together. Adding the lookup with a silent-drop else would only move
        // the defect: the tool would still answer a different question than the one asked.
        if (typeof args.hostFilter === 'string' && args.hostFilter) {
          const hosts = await client.apiRequest<UnknownRecord[]>('host.get', {
            filter: { name: args.hostFilter },
            output: ['hostid'],
          });
          const hostIds = hosts
            .map((host) => asString(host.hostid))
            .filter((hostId): hostId is string => Boolean(hostId));
          if (!hostIds.length) {
            // Mirrors get_metrics' "not found in Zabbix". The thrown Error is routed by the catch
            // below into buildErrorResponse, which sets isError — the caller sees a failure, not
            // an unfiltered estate dump they have no way to recognise as wrong.
            //
            // The offending value is named; valid hostnames are deliberately NOT enumerated. The
            // only source of candidates would be a second, unbounded host.get, and these errors
            // land in CMDB logs, so a suggestion list would both cost an estate-wide query and
            // spill the inventory into them.
            throw new Error(
              `Host '${String(args.hostFilter)}' not found in Zabbix: hostFilter matched no host, so no alerts were retrieved. Check the host name, or omit hostFilter to search all hosts.`,
            );
          }
          options.hostids = hostIds;
        }
        const alerts = await client.apiRequest<UnknownRecord[]>('alert.get', options);
        const statusNames = ['Not sent', 'Sent', 'Failed'];
        const alertTypeNames = ['Message', 'Command'];
        const result = alerts.map((alert) => ({
          alertId: asString(alert.alertid),
          actionId: asString(alert.actionid),
          eventId: asString(alert.eventid),
          timestamp: asString(alert.clock)
            ? new Date(Number.parseInt(asString(alert.clock) ?? '0', 10) * 1000).toISOString()
            : null,
          recipient: asString(alert.sendto),
          subject: asString(alert.subject),
          message: asString(alert.message),
          status: statusNames[Number.parseInt(asString(alert.status) ?? '-1', 10)] ?? 'Unknown',
          type: alertTypeNames[Number.parseInt(asString(alert.alerttype) ?? '-1', 10)] ?? 'Unknown',
          hosts: asArray(alert.hosts),
          users: asArray(alert.users),
        }));
        return buildTextResponse(
          result,
          `Retrieved ${result.length} alerts from Zabbix:\n\n${JSON.stringify(result, null, 2)}`,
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
    handler: async ({ response_format, ...args }) => {
      try {
        const client = getZabbixClient(resolveZabbixConfig(args));
        const options: UnknownRecord = {
          output: ['hostid', 'host', 'name', 'inventory_mode'],
          selectInventory: 'extend',
          limit: typeof args.limit === 'number' ? args.limit : 100,
        };
        if (typeof args.hostFilter === 'string' && args.hostFilter) {
          options.search = { name: args.hostFilter };
        }
        if (typeof args.inventoryMode === 'string' && args.inventoryMode) {
          const modeMap: Record<string, number> = { disabled: -1, manual: 0, automatic: 1 };
          options.filter = { inventory_mode: modeMap[args.inventoryMode] };
        }
        const hosts = await client.apiRequest<UnknownRecord[]>('host.get', options);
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
        return buildTextResponse(
          result,
          `Host inventory data (${result.length} hosts):\n\n${JSON.stringify(result, null, 2)}`,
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
    handler: async ({ response_format, ...args }) => {
      try {
        const client = getZabbixClient(resolveZabbixConfig(args));
        const options: UnknownRecord = {
          output: ['eventid', 'objectid', 'clock', 'name', 'severity', 'acknowledged'],
          selectHosts: ['hostid', 'host', 'name'],
          selectAcknowledges: ['clock', 'message', 'userid'],
          limit: typeof args.limit === 'number' ? args.limit : 100,
        };
        if (typeof args.hostFilter === 'string' && args.hostFilter) {
          const hosts = await client.apiRequest<UnknownRecord[]>('host.get', {
            filter: { name: args.hostFilter },
            output: ['hostid'],
          });
          // An unresolvable filter MUST fail. Previously this was `if (hosts.length)` with no else,
          // so a hostFilter that matched nothing left options.hostids unset and problem.get below
          // ran with NO host restriction: the caller asked "problems on host X" and got every
          // active problem in the estate, formatted as `Active problems (N problems):` with
          // resultType 'complete' and no isError. Nothing in the payload recorded that a filter had
          // been requested and discarded, so the wrong answer was undetectable downstream — and
          // this server feeds a CMDB, where a confident wrong answer is worse than an error.
          //
          // Failing on [] is safe: apiRequest/post throw on HTTP failure, on a JSON-RPC `error`
          // member and on a missing `result`, so an empty array means "the lookup succeeded and
          // matched no host", never "the lookup failed".
          //
          // Thrown rather than early-returned so the handler's own catch renders it through
          // buildErrorResponse (isError: true, structuredContent.error), matching what
          // mcp_od_zabbix_get_metrics already does for an unknown hostName.
          //
          // The valid host names are deliberately NOT enumerated: unlike hostgroup.get, host.get
          // over an estate can be thousands of rows, and an error message must not dump inventory.
          // Naming the value and the field it was matched against is the cheap, sufficient error —
          // note the match is EXACT against the host's visible name, so a substring or a technical
          // host name legitimately matches nothing and the caller needs to be told which it was.
          if (!hosts.length) {
            throw new Error(
              `No Zabbix host matches hostFilter '${String(args.hostFilter)}' (matched exactly against the host's visible name). Refusing to return problems for every host.`,
            );
          }
          options.hostids = hosts.map((host) => host.hostid);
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
        const problems = await client.apiRequest<UnknownRecord[]>('problem.get', options);
        const severityNames = ['Not classified', 'Information', 'Warning', 'Average', 'High', 'Disaster'];
        const result = problems.map((problem) => ({
          eventId: asString(problem.eventid),
          triggerId: asString(problem.objectid),
          timestamp: asString(problem.clock)
            ? new Date(Number.parseInt(asString(problem.clock) ?? '0', 10) * 1000).toISOString()
            : null,
          name: asString(problem.name),
          severity: severityNames[Number.parseInt(asString(problem.severity) ?? '0', 10)] ?? 'Unknown',
          acknowledged: asBooleanString(problem.acknowledged),
          hosts: asArray(problem.hosts).map((host) => ({
            hostId: host.hostid,
            hostname: host.host,
            displayName: host.name,
          })),
          acknowledges: asArray(problem.acknowledges).map((ack) => ({
            timestamp: asString(ack.clock)
              ? new Date(Number.parseInt(asString(ack.clock) ?? '0', 10) * 1000).toISOString()
              : null,
            message: ack.message,
            userId: ack.userid,
          })),
        }));
        return buildTextResponse(
          result,
          `Active problems (${result.length} problems):\n\n${JSON.stringify(result, null, 2)}`,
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
    handler: async ({ response_format, ...args }) => {
      try {
        const client = getZabbixClient(resolveZabbixConfig(args));
        const options: UnknownRecord = {
          output: ['eventid', 'source', 'object', 'objectid', 'clock', 'value', 'acknowledged', 'name'],
          selectHosts: ['hostid', 'host', 'name'],
          selectRelatedObject: ['triggerid', 'description', 'priority'],
          sortfield: 'clock',
          sortorder: 'DESC',
          limit: typeof args.limit === 'number' ? args.limit : 100,
        };
        if (typeof args.hostFilter === 'string' && args.hostFilter) {
          const hosts = await client.apiRequest<UnknownRecord[]>('host.get', {
            filter: { name: args.hostFilter },
            output: ['hostid'],
          });
          if (hosts.length) {
            options.hostids = hosts.map((host) => host.hostid);
          }
        }
        if (typeof args.eventType === 'string') {
          const sourceMap: Record<string, number> = { trigger: 0, discovery: 1, autoregistration: 2, internal: 3 };
          options.source = sourceMap[args.eventType];
        }
        const timeFrom = parseTimeString(typeof args.timeFrom === 'string' ? args.timeFrom : undefined);
        const timeTill = parseTimeString(typeof args.timeTill === 'string' ? args.timeTill : undefined);
        if (typeof timeFrom === 'number') {
          options.time_from = timeFrom;
        }
        if (typeof timeTill === 'number') {
          options.time_till = timeTill;
        }
        if (typeof args.acknowledged === 'boolean') {
          options.acknowledged = args.acknowledged;
        }
        const events = await client.apiRequest<UnknownRecord[]>('event.get', options);
        const sources = ['Trigger', 'Discovery', 'Auto registration', 'Internal'];
        const objectTypes = [
          'Trigger',
          'Discovered host',
          'Discovered service',
          'Auto-registered host',
          'Item',
          'LLD rule',
        ];
        const result = events.map((event) => ({
          eventId: asString(event.eventid),
          source: sources[Number.parseInt(asString(event.source) ?? '0', 10)] ?? 'Unknown',
          objectType: objectTypes[Number.parseInt(asString(event.object) ?? '0', 10)] ?? 'Unknown',
          objectId: asString(event.objectid),
          timestamp: asString(event.clock)
            ? new Date(Number.parseInt(asString(event.clock) ?? '0', 10) * 1000).toISOString()
            : null,
          value: asString(event.value) === '1' ? 'PROBLEM' : 'OK',
          acknowledged: asBooleanString(event.acknowledged),
          name: asString(event.name),
          hosts: asArray(event.hosts).map((host) => ({
            hostId: host.hostid,
            hostname: host.host,
            displayName: host.name,
          })),
          relatedObject: event.relatedObject ?? null,
        }));
        return buildTextResponse(
          result,
          `Historical events (${result.length} events):\n\n${JSON.stringify(result, null, 2)}`,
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
    handler: async ({ response_format, ...args }) => {
      try {
        const client = getZabbixClient(resolveZabbixConfig(args));
        const options: UnknownRecord = {
          output: ['triggerid', 'description', 'expression', 'status', 'priority', 'lastchange', 'value', 'error'],
          selectHosts: ['hostid', 'host', 'name'],
          selectItems: ['itemid', 'name', 'key_'],
          expandExpression: true,
          sortfield: 'priority',
          sortorder: 'DESC',
          limit: typeof args.limit === 'number' ? args.limit : 100,
        };
        if (typeof args.hostFilter === 'string' && args.hostFilter) {
          const hosts = await client.apiRequest<UnknownRecord[]>('host.get', {
            filter: { name: args.hostFilter },
            output: ['hostid'],
          });
          if (hosts.length) {
            options.hostids = hosts.map((host) => host.hostid);
          }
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
        const triggers = await client.apiRequest<UnknownRecord[]>('trigger.get', options);
        const severityNames = ['Not classified', 'Information', 'Warning', 'Average', 'High', 'Disaster'];
        const result = triggers.map((trigger) => ({
          triggerId: asString(trigger.triggerid),
          description: asString(trigger.description),
          expression: asString(trigger.expression),
          status: asString(trigger.status) === '0' ? 'enabled' : 'disabled',
          severity: severityNames[Number.parseInt(asString(trigger.priority) ?? '0', 10)] ?? 'Unknown',
          lastChange: asString(trigger.lastchange)
            ? new Date(Number.parseInt(asString(trigger.lastchange) ?? '0', 10) * 1000).toISOString()
            : null,
          value: asString(trigger.value) === '1' ? 'PROBLEM' : 'OK',
          error: asString(trigger.error) ?? null,
          hosts: asArray(trigger.hosts).map((host) => ({
            hostId: host.hostid,
            hostname: host.host,
            displayName: host.name,
          })),
          items: asArray(trigger.items).map((item) => ({ itemId: item.itemid, name: item.name, key: item.key_ })),
        }));
        return buildTextResponse(
          result,
          `Zabbix triggers (${result.length} triggers):\n\n${JSON.stringify(result, null, 2)}`,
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
