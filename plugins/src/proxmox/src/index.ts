import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShape } from 'zod';

import {
  checkAnswer,
  GuestConfigAnswer,
  GuestStatusAnswer,
  GuestsAnswer,
  NetworksAnswer,
  NodesAnswer,
  NodeStatusAnswer,
  ResourcesAnswer,
  StorageAnswer,
} from './answers';
import { actorFrom, type CallerExtra } from './caller';
import { proxmoxApiRequest } from './client';
import { apiPath, guestApiPath, nodeApiPath } from './paths';
import { buildErrorResponse, buildTextResponse, type ToolResponse } from './shared';
import {
  renderClusterResources,
  renderGuestConfig,
  renderGuestList,
  renderMetrics,
  renderNetworks,
  renderNodeStatus,
  renderNodes,
  renderStorage,
} from './render';
import {
  ClusterResourcesInputShape,
  ListNodesInputShape,
  MetricsInputShape,
  NodeInputShape,
  ProxmoxListAnnotations,
  ProxmoxReadAnnotations,
  VmInputShape,
} from './types';
import { credsKeyFromEnvironment } from './creds-crypto';

type ToolRegistration = {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations: Record<string, unknown>;
  handler: (...args: any[]) => Promise<ToolResponse>;
};

const toolDefinitions: ToolRegistration[] = [
  {
    name: 'mcp_od_proxmox_list_nodes',
    description: 'Returns all nodes in the Proxmox cluster.',
    inputSchema: ListNodesInputShape,
    annotations: ProxmoxReadAnnotations,
    handler: async ({ creds_id, response_format }, extra?: CallerExtra) => {
      try {
        const result = checkAnswer(NodesAnswer, await proxmoxApiRequest(apiPath('nodes'), creds_id, actorFrom(extra)));
        return buildTextResponse(result, renderNodes(result), response_format);
      } catch (error) {
        return buildErrorResponse(error, 'Failed to list Proxmox nodes');
      }
    },
  },
  {
    name: 'mcp_od_proxmox_get_node_details',
    description: 'Returns details for a given Proxmox node.',
    inputSchema: NodeInputShape,
    annotations: ProxmoxReadAnnotations,
    handler: async ({ creds_id, node, response_format }, extra?: CallerExtra) => {
      try {
        const result = checkAnswer(
          NodeStatusAnswer,
          await proxmoxApiRequest(nodeApiPath(node, 'status'), creds_id, actorFrom(extra)),
        );
        return buildTextResponse(result, renderNodeStatus(result, node), response_format);
      } catch (error) {
        return buildErrorResponse(error, `Failed to get node details for ${node}`);
      }
    },
  },
  {
    name: 'mcp_od_proxmox_list_vms',
    description: 'Returns all VMs for a Proxmox node.',
    inputSchema: NodeInputShape,
    annotations: ProxmoxListAnnotations,
    handler: async ({ creds_id, node, response_format }, extra?: CallerExtra) => {
      try {
        const result = checkAnswer(
          GuestsAnswer,
          await proxmoxApiRequest(nodeApiPath(node, 'qemu'), creds_id, actorFrom(extra)),
        );
        return buildTextResponse(result, renderGuestList(result, node, 'VM'), response_format);
      } catch (error) {
        return buildErrorResponse(error, `Failed to list VMs for ${node}`);
      }
    },
  },
  {
    name: 'mcp_od_proxmox_get_vm_details',
    description: 'Returns config/details for a given VM.',
    inputSchema: VmInputShape,
    annotations: ProxmoxReadAnnotations,
    handler: async ({ creds_id, node, response_format, vmid }, extra?: CallerExtra) => {
      try {
        const result = checkAnswer(
          GuestConfigAnswer,
          await proxmoxApiRequest(guestApiPath(node, 'qemu', vmid, 'config'), creds_id, actorFrom(extra)),
        );
        return buildTextResponse(result, renderGuestConfig(result, node, vmid, 'VM'), response_format);
      } catch (error) {
        return buildErrorResponse(error, `Failed to get VM ${vmid} details`);
      }
    },
  },
  {
    name: 'mcp_od_proxmox_list_containers',
    description: 'Returns all LXC containers for a Proxmox node.',
    inputSchema: NodeInputShape,
    annotations: ProxmoxListAnnotations,
    handler: async ({ creds_id, node, response_format }, extra?: CallerExtra) => {
      try {
        const result = checkAnswer(
          GuestsAnswer,
          await proxmoxApiRequest(nodeApiPath(node, 'lxc'), creds_id, actorFrom(extra)),
        );
        return buildTextResponse(result, renderGuestList(result, node, 'Container'), response_format);
      } catch (error) {
        return buildErrorResponse(error, `Failed to list containers for ${node}`);
      }
    },
  },
  {
    name: 'mcp_od_proxmox_get_container_details',
    description: 'Returns config/details for a given container.',
    inputSchema: VmInputShape,
    annotations: ProxmoxReadAnnotations,
    handler: async ({ creds_id, node, response_format, vmid }, extra?: CallerExtra) => {
      try {
        const result = checkAnswer(
          GuestConfigAnswer,
          await proxmoxApiRequest(guestApiPath(node, 'lxc', vmid, 'config'), creds_id, actorFrom(extra)),
        );
        return buildTextResponse(result, renderGuestConfig(result, node, vmid, 'Container'), response_format);
      } catch (error) {
        return buildErrorResponse(error, `Failed to get container ${vmid} details`);
      }
    },
  },
  {
    name: 'mcp_od_proxmox_list_storage',
    description: 'Returns storage resources for a Proxmox node.',
    inputSchema: NodeInputShape,
    annotations: ProxmoxReadAnnotations,
    handler: async ({ creds_id, node, response_format }, extra?: CallerExtra) => {
      try {
        const result = checkAnswer(
          StorageAnswer,
          await proxmoxApiRequest(nodeApiPath(node, 'storage'), creds_id, actorFrom(extra)),
        );
        return buildTextResponse(result, renderStorage(result, node), response_format);
      } catch (error) {
        return buildErrorResponse(error, `Failed to list storage for ${node}`);
      }
    },
  },
  {
    name: 'mcp_od_proxmox_list_networks',
    description: 'Returns network config for a Proxmox node.',
    inputSchema: NodeInputShape,
    annotations: ProxmoxReadAnnotations,
    handler: async ({ creds_id, node, response_format }, extra?: CallerExtra) => {
      try {
        const result = checkAnswer(
          NetworksAnswer,
          await proxmoxApiRequest(nodeApiPath(node, 'network'), creds_id, actorFrom(extra)),
        );
        return buildTextResponse(result, renderNetworks(result, node), response_format);
      } catch (error) {
        return buildErrorResponse(error, `Failed to list networks for ${node}`);
      }
    },
  },
  {
    name: 'mcp_od_proxmox_cluster_resources',
    description: 'Returns a summary of all cluster resources.',
    inputSchema: ClusterResourcesInputShape,
    annotations: ProxmoxListAnnotations,
    handler: async ({ creds_id, response_format }, extra?: CallerExtra) => {
      try {
        const result = checkAnswer(
          ResourcesAnswer,
          await proxmoxApiRequest(apiPath('cluster', 'resources'), creds_id, actorFrom(extra)),
        );
        return buildTextResponse(result, renderClusterResources(result), response_format);
      } catch (error) {
        return buildErrorResponse(error, 'Failed to get cluster resources');
      }
    },
  },
  {
    name: 'mcp_od_proxmox_get_metrics',
    description: 'Returns metrics for a node or VM if vmid is provided.',
    inputSchema: MetricsInputShape,
    annotations: ProxmoxListAnnotations,
    handler: async ({ creds_id, node, response_format, vmid }, extra?: CallerExtra) => {
      try {
        // No vmid means node metrics. A vmid that is given, even an empty one, must be a valid VMID.
        const endpoint =
          vmid === undefined ? nodeApiPath(node, 'status') : guestApiPath(node, 'qemu', vmid, 'status', 'current');
        const result = checkAnswer(
          vmid === undefined ? NodeStatusAnswer : GuestStatusAnswer,
          await proxmoxApiRequest(endpoint, creds_id, actorFrom(extra)),
        );
        return buildTextResponse(result, renderMetrics(result, node, vmid), response_format);
      } catch (error) {
        return buildErrorResponse(error, `Failed to get metrics for ${node}`);
      }
    },
  },
];

export async function createPlugin(server: McpServer): Promise<void> {
  credsKeyFromEnvironment();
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
