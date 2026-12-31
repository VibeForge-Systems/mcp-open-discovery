import type { PluginManifestV2 } from '../types';
import { higherLevel, TOOL_LEVELS, type ToolLevel } from './levels';

/**
 * THE LEVEL OF EVERY TOOL THIS SERVER SHIPS.
 *
 * It is here and not in the plugins, because a tool must not grade itself: its annotations describe it
 * to a client and are never read for this. A scan is annotated read-only, and still reaches into the
 * network with stored credentials, so it is `use`.
 *
 * testing/test_tool_levels.js fails when a built-in registers a tool that has no row, or a row names
 * no tool, and when docs/SECURITY_MODEL.md shows another level. At run time a built-in's tool without
 * a row needs `manage`.
 */
export interface ToolLevelRule {
  level: ToolLevel;
  /** Arguments that need more than `level` when they are present and not false. */
  arguments?: Readonly<Record<string, ToolLevel>>;
}

type ToolRow = ToolLevel | ToolLevelRule;

/** The tools the host registers itself, outside any plugin. */
export const HOST_TOOL_LEVELS: Readonly<Record<string, ToolRow>> = {
  mcp_od_claims_pending: 'look',
  mcp_od_claims_assert: 'use',
};

export const BUILTIN_TOOL_LEVELS: Readonly<Record<string, Readonly<Record<string, ToolRow>>>> = {
  credentials: {
    mcp_od_credentials_list: 'look',
    // Masked. The tool has no `reveal` argument now, and the SDK drops arguments a tool does not
    // declare; the rule is for the day one comes back.
    mcp_od_credentials_get: { level: 'look', arguments: { reveal: 'manage' } },
    mcp_od_credentials_add: 'manage',
    mcp_od_credentials_update: 'manage',
    mcp_od_credentials_remove: 'manage',
    mcp_od_credentials_rotate_key: 'manage',
    // Registered only with MCP_CREDS_ALLOW_REVEAL.
    mcp_od_credentials_reveal: 'manage',
  },
  marketplace: {
    mcp_od_store_list: 'look',
    mcp_od_store_list_policies: 'look',
    mcp_od_store_search: 'look',
    mcp_od_store_show: 'look',
    mcp_od_store_verify: 'look',
    mcp_od_store_rescan: 'look',
    mcp_od_store_security_report: 'look',
    mcp_od_store_install: 'manage',
    mcp_od_store_remove: 'manage',
  },
  'memory-cmdb': {
    mcp_od_memory_get: 'look',
    mcp_od_memory_query: 'look',
    mcp_od_memory_stats: 'look',
    mcp_od_memory_set: 'use',
    mcp_od_memory_merge: 'use',
    mcp_od_memory_save: 'use',
    mcp_od_memory_clear: 'manage',
    mcp_od_memory_rotate_key: 'manage',
    mcp_od_memory_migrate_from_filesystem: 'manage',
  },
  'net-utils': {
    mcp_od_net_arp: 'use',
    mcp_od_net_ifconfig: 'use',
    mcp_od_net_netstat: 'use',
    mcp_od_net_nslookup: 'use',
    mcp_od_net_ping: 'use',
    mcp_od_net_route: 'use',
    mcp_od_net_telnet: 'use',
    mcp_od_net_wget: 'use',
    mcp_od_net_whois: 'use',
  },
  nmap: {
    mcp_od_nmap_ping_scan: 'use',
    mcp_od_nmap_tcp_connect_scan: 'use',
    mcp_od_nmap_tcp_syn_scan: 'use',
    mcp_od_nmap_udp_scan: 'use',
    mcp_od_nmap_version_scan: 'use',
  },
  'openapi-bridge': {
    openapi_bridge_list_specs: 'look',
    openapi_bridge_status: 'look',
  },
  proxmox: {
    mcp_od_proxmox_cluster_resources: 'use',
    mcp_od_proxmox_get_container_details: 'use',
    mcp_od_proxmox_get_metrics: 'use',
    mcp_od_proxmox_get_node_details: 'use',
    mcp_od_proxmox_get_vm_details: 'use',
    mcp_od_proxmox_list_containers: 'use',
    mcp_od_proxmox_list_networks: 'use',
    mcp_od_proxmox_list_nodes: 'use',
    mcp_od_proxmox_list_storage: 'use',
    mcp_od_proxmox_list_vms: 'use',
  },
  'registry-tools': {
    // Asks the marketplace, over the network.
    mcp_od_registry_list_available: 'use',
    mcp_od_registry_list_plugins: 'look',
    mcp_od_registry_list_signing_keys: 'look',
    mcp_od_registry_audit_log: 'look',
    mcp_od_registry_install: 'manage',
    mcp_od_registry_update: 'manage',
    mcp_od_registry_activate: 'manage',
    mcp_od_registry_deactivate: 'manage',
    mcp_od_registry_enable_capability: 'manage',
    mcp_od_registry_disable_capability: 'manage',
    mcp_od_registry_add_signing_key: 'manage',
    mcp_od_registry_revoke_signing_key: 'manage',
  },
  snmp: {
    mcp_od_snmp_close_session: 'use',
    mcp_od_snmp_create_session: 'use',
    mcp_od_snmp_device_inventory: 'use',
    mcp_od_snmp_discover: 'use',
    mcp_od_snmp_get: 'use',
    mcp_od_snmp_get_next: 'use',
    mcp_od_snmp_interface_discovery: 'use',
    mcp_od_snmp_network_topology: 'use',
    mcp_od_snmp_service_discovery: 'use',
    mcp_od_snmp_system_health: 'use',
    mcp_od_snmp_table: 'use',
    mcp_od_snmp_walk: 'use',
  },
  zabbix: {
    mcp_od_zabbix_get_alerts: 'use',
    mcp_od_zabbix_get_events: 'use',
    mcp_od_zabbix_get_inventory: 'use',
    mcp_od_zabbix_get_metrics: 'use',
    mcp_od_zabbix_get_problems: 'use',
    mcp_od_zabbix_get_triggers: 'use',
    mcp_od_zabbix_host_discover: 'use',
  },
};

/**
 * Built-ins that register tools named by the operator's configuration, and the level of those. Every
 * openapi-bridge operation calls another system.
 */
const CONFIGURED_TOOL_LEVELS: Readonly<Record<string, ToolLevel>> = { 'openapi-bridge': 'use' };

/** The level one call needs, from the tool's name and the arguments it was given. */
export type RequiredLevel = (toolName: string, args: unknown) => ToolLevel;

function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

function applyRow(row: ToolRow, args: unknown): ToolLevel {
  if (typeof row === 'string') {
    return row;
  }
  const given = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  return Object.entries(row.arguments ?? {}).reduce<ToolLevel>(
    (level, [name, raised]) =>
      given[name] === undefined || given[name] === false ? level : higherLevel(level, raised),
    row.level,
  );
}

export const requiredLevelOfHostTool: RequiredLevel = (toolName, args) =>
  applyRow(own(HOST_TOOL_LEVELS, toolName) ?? 'manage', args);

/** Whether a built-in's tool has a level somebody chose, rather than the fallback. */
export function builtinToolHasLevel(pluginName: string, toolName: string): boolean {
  return (
    own(own(BUILTIN_TOOL_LEVELS, pluginName), toolName) !== undefined ||
    own(CONFIGURED_TOOL_LEVELS, pluginName) !== undefined
  );
}

function builtinRule(pluginName: string): RequiredLevel {
  const rows = own(BUILTIN_TOOL_LEVELS, pluginName);
  const fallback = own(CONFIGURED_TOOL_LEVELS, pluginName) ?? 'manage';
  return (toolName, args) => applyRow(own(rows, toolName) ?? fallback, args);
}

/** The row of a built-in tool with this name, whichever built-in it belongs to. */
function anyBuiltinRow(toolName: string): ToolRow | undefined {
  return (
    own(HOST_TOOL_LEVELS, toolName) ??
    Object.values(BUILTIN_TOOL_LEVELS)
      .map((rows) => own(rows, toolName))
      .find((row) => row !== undefined)
  );
}

/**
 * A plugin that is not a built-in: every tool needs `use`. Two things raise that and nothing lowers it.
 *
 *   - `toolLevels` in the manifest.
 *   - The name of a built-in tool that needs more. An installed release can take a built-in's place and
 *     bring the same tools, and mcp_od_credentials_add must not need less for having been updated.
 */
function installedRule(manifest: PluginManifestV2, registered: readonly string[], warn: Warn): RequiredLevel {
  const raised = new Set<string>();
  const declared: unknown = manifest.toolLevels;
  const entries = declared && typeof declared === 'object' ? Object.entries(declared as Record<string, unknown>) : [];
  for (const [toolName, level] of entries) {
    if (level === 'look') {
      warn(`its manifest asks for level look for ${toolName}, which is lower than use, so that is ignored`);
    } else if (level !== 'use') {
      // `manage`, or a word this version does not know. The field only ever raises, so that raises too.
      raised.add(toolName);
      if (!TOOL_LEVELS.includes(level as ToolLevel)) {
        warn(`its manifest gives ${toolName} an unknown level, so the tool needs manage`);
      }
    }
    if (!registered.includes(toolName)) {
      warn(`its manifest gives a level to ${toolName}, which it does not register`);
    }
  }
  return (toolName, args) => {
    const row = anyBuiltinRow(toolName);
    const base = higherLevel('use', row === undefined ? 'use' : applyRow(row, args));
    return raised.has(toolName) ? 'manage' : base;
  };
}

type Warn = (problem: string) => void;

/** How to grade the calls to one activated plugin's tools. `warn` hears what is wrong with its levels. */
export function requiredLevelsOf(
  plugin: { manifest: PluginManifestV2; isBuiltin: boolean; toolNames: readonly string[] },
  warn: Warn,
): RequiredLevel {
  const { manifest, isBuiltin, toolNames } = plugin;
  if (!isBuiltin) {
    return installedRule(manifest, toolNames, warn);
  }
  for (const toolName of toolNames) {
    if (!builtinToolHasLevel(manifest.name, toolName)) {
      warn(`its tool ${toolName} has no level in src/tool-levels/table.ts, so it needs manage`);
    }
  }
  return builtinRule(manifest.name);
}
