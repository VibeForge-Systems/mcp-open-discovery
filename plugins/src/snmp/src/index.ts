import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShape } from 'zod';

import { signalFrom } from './command';
import { fitResponse, maxResultBytes } from './result-limit';
import { buildErrorResponse, buildJsonResponse, buildTextResponse, type ToolResponse } from './shared';
import {
  CloseSessionInputShape,
  CreateSessionInputShape,
  DiscoverInputShape,
  HostInputShape,
  SessionCloseAnnotations,
  SessionCreateAnnotations,
  SessionOidArrayInputShape,
  SessionOidInputShape,
  SnmpGetAnnotations,
  SnmpReadAnnotations,
  TopologyInputShape,
  type ResponseFormat,
  type SnmpItems,
} from './types';
import {
  clearSnmpSessions,
  closeSnmpSession,
  createSnmpSession,
  snmpDeviceInventory,
  snmpDiscover,
  snmpGet,
  snmpGetNext,
  snmpInterfaceDiscovery,
  snmpNetworkTopologyMapper,
  snmpServiceDiscovery,
  snmpSystemHealthCheck,
  snmpTable,
  snmpWalk,
} from './tools';

type ToolRegistration = {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations: Record<string, unknown>;
  handler: (...args: any[]) => Promise<ToolResponse>;
};

const TRUNCATED_NOTE = 'The device returned more than the server keeps. Ask for a smaller subtree.';

/** The values as a list, or, when some are missing or were left out, as an object that says so. */
function itemsResponse(result: SnmpItems, heading: string, format: ResponseFormat): ToolResponse {
  const { items, dropped } = result;
  return fitResponse(items.length, (count): ToolResponse => {
    const truncated = result.truncated || count < items.length;
    if (!truncated && dropped === 0) {
      return buildTextResponse(items, `${heading}${JSON.stringify(items, null, 2)}`, format);
    }
    const data = {
      items: items.slice(0, count),
      ...(truncated ? { truncated, note: TRUNCATED_NOTE } : {}),
      ...(dropped > 0 ? { droppedVarbinds: dropped } : {}),
    };
    return buildTextResponse(data, `${heading}${JSON.stringify(data, null, 2)}`, format);
  });
}

/**
 * A result whose rows are at `path`, with as many of them as fit. `truncated` goes beside the rows,
 * where the tools put it themselves when the device had more.
 */
function rowsResponse(data: object, path: string[], heading: string, format: ResponseFormat): ToolResponse {
  const rows = path.reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], data);
  const entries = Object.entries(rows ?? {});
  return fitResponse(entries.length, (count): ToolResponse => {
    const kept = Array.isArray(rows) ? rows.slice(0, count) : Object.fromEntries(entries.slice(0, count));
    const shown = count === entries.length ? data : withRows(data, path, kept);
    return buildTextResponse(shown, `${heading}\n\n${JSON.stringify(shown, null, 2)}`, format);
  });
}

function withRows(data: object, path: string[], kept: unknown): object {
  const [key, ...rest] = path;
  if (key === undefined) {
    return { items: kept, truncated: true, note: TRUNCATED_NOTE };
  }
  const inner = rest.length > 0 ? withRows((data as Record<string, object>)[key] ?? {}, rest, kept) : kept;
  return { ...data, [key]: inner, ...(rest.length === 0 ? { truncated: true } : {}) };
}

const toolDefinitions: ToolRegistration[] = [
  {
    name: 'mcp_od_snmp_create_session',
    description: 'Creates an SNMP session with a target device for further operations.',
    inputSchema: CreateSessionInputShape,
    annotations: SessionCreateAnnotations,
    handler: async (args) => {
      try {
        return buildJsonResponse(createSnmpSession(args.host, args));
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_snmp_close_session',
    description: 'Closes an SNMP session.',
    inputSchema: CloseSessionInputShape,
    annotations: SessionCloseAnnotations,
    handler: async ({ sessionId }) => {
      try {
        return buildJsonResponse({ success: closeSnmpSession(sessionId) });
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_snmp_get',
    description: 'Performs an SNMP GET operation to retrieve specific OID values.',
    inputSchema: SessionOidArrayInputShape,
    annotations: SnmpGetAnnotations,
    handler: async ({ oids, response_format, sessionId }, extra) => {
      try {
        const result = await snmpGet(sessionId, oids, signalFrom(extra));
        return itemsResponse(result, `SNMP GET results for ${oids.length} OID(s)\n\n`, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_snmp_get_next',
    description: 'Performs an SNMP GETNEXT operation for OIDs.',
    inputSchema: SessionOidArrayInputShape,
    annotations: SnmpGetAnnotations,
    handler: async ({ oids, response_format, sessionId }, extra) => {
      try {
        const result = await snmpGetNext(sessionId, oids, signalFrom(extra));
        return itemsResponse(result, `SNMP GETNEXT results for ${oids.length} OID(s)\n\n`, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_snmp_walk',
    description: 'Performs an SNMP WALK operation to retrieve a subtree of OIDs.',
    inputSchema: SessionOidInputShape,
    annotations: SnmpReadAnnotations,
    handler: async ({ oid, response_format, sessionId }, extra) => {
      try {
        const result = await snmpWalk(sessionId, oid, signalFrom(extra));
        return itemsResponse(result, `SNMP WALK results for OID ${oid}\n\n`, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_snmp_table',
    description: 'Retrieves an SNMP table.',
    inputSchema: SessionOidInputShape,
    annotations: SnmpReadAnnotations,
    handler: async ({ oid, response_format, sessionId }, extra) => {
      try {
        const result = await snmpTable(sessionId, oid, signalFrom(extra));
        return rowsResponse(result, ['table'], `SNMP TABLE results for OID ${oid}`, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_snmp_discover',
    description: 'Discovers SNMP-enabled devices in the specified network range.',
    inputSchema: DiscoverInputShape,
    annotations: SnmpReadAnnotations,
    handler: async ({ community, port, response_format, targetRange, timeout, version }, extra) => {
      try {
        const result = await snmpDiscover(targetRange, { community, port, timeout, version }, signalFrom(extra));
        return rowsResponse(result, [], `SNMP Discovery results for ${targetRange}`, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_snmp_device_inventory',
    description: 'Performs a comprehensive device inventory via SNMP.',
    inputSchema: HostInputShape,
    annotations: SnmpReadAnnotations,
    handler: async ({ community, host, response_format, version }, extra) => {
      try {
        const result = await snmpDeviceInventory(host, { community, version }, signalFrom(extra));
        return rowsResponse(result, ['interfaces'], `Device inventory for ${host}`, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_snmp_interface_discovery',
    description: 'Discovers and details all network interfaces on a device via SNMP.',
    inputSchema: HostInputShape,
    annotations: SnmpReadAnnotations,
    handler: async ({ community, host, response_format, version }, extra) => {
      try {
        const result = await snmpInterfaceDiscovery(host, { community, version }, signalFrom(extra));
        return rowsResponse(result, ['interfaces'], `Interface discovery for ${host}`, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_snmp_system_health',
    description: 'Checks system health metrics via SNMP.',
    inputSchema: HostInputShape,
    annotations: SnmpReadAnnotations,
    handler: async ({ community, host, response_format, version }, extra) => {
      try {
        const result = await snmpSystemHealthCheck(host, { community, version }, signalFrom(extra));
        return rowsResponse(result, ['interfaces', 'list'], `System health for ${host}`, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_snmp_service_discovery',
    // The description is part of the wire contract, so it has to match what the walk actually does.
    // It previously promised "listening ports"; the implementation walks hrSWRunTable only and never
    // requests TCP-MIB/UDP-MIB, so promising ports moved the same false claim from the data layer to
    // the schema layer. The result reports those fields under `notCollected`.
    description:
      'Lists running software/processes on a host via SNMP (hrSWRunTable). Does NOT enumerate listening TCP/UDP ports - those are reported as not collected.',
    inputSchema: HostInputShape,
    annotations: SnmpReadAnnotations,
    handler: async ({ community, host, response_format, version }, extra) => {
      try {
        const result = await snmpServiceDiscovery(host, { community, version }, signalFrom(extra));
        return rowsResponse(result, ['services'], `Service discovery for ${host}`, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_snmp_network_topology',
    // Same reason as service_discovery above: no CDP/LLDP/bridge walk is attempted anywhere in this
    // plugin, so advertising neighbour discovery made the tool lie in its own schema.
    description:
      'Inventories SNMP-reachable devices and their interfaces across a network range. Does NOT discover adjacencies (no CDP/LLDP) - links are reported as not collected.',
    inputSchema: TopologyInputShape,
    annotations: SnmpReadAnnotations,
    handler: async ({ community, networkRange, response_format, version }, extra) => {
      try {
        const result = await snmpNetworkTopologyMapper(networkRange, { community, version }, signalFrom(extra));
        return rowsResponse(result, ['nodes'], `Network topology for ${networkRange}`, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
];

/** The sessions hold community strings and keys, which must not outlast the plugin. */
export function deactivatePlugin(): void {
  clearSnmpSessions();
}

/** Tools that ask a device something. The setting is checked first, so a wrong one costs no request. */
function withResultLimit(handler: ToolRegistration['handler']): ToolRegistration['handler'] {
  return async (...args) => {
    try {
      maxResultBytes();
    } catch (error) {
      return buildErrorResponse(error);
    }
    return handler(...args);
  };
}

const SESSION_TOOLS = new Set(['mcp_od_snmp_create_session', 'mcp_od_snmp_close_session']);

export async function createPlugin(server: McpServer): Promise<void> {
  clearSnmpSessions();
  for (const tool of toolDefinitions) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      },
      (SESSION_TOOLS.has(tool.name) ? tool.handler : withResultLimit(tool.handler)) as unknown as Parameters<
        typeof server.registerTool
      >[2],
    );
  }
}
