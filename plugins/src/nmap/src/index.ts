import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShape } from 'zod';

import { signalFrom } from './command';
import { fitResponse, maxResultBytes } from './result-limit';
import { buildErrorResponse, buildTextResponse, type ToolResponse } from './shared';
import {
  PingScanInputShape,
  ScanAnnotations,
  TcpConnectScanInputShape,
  TcpSynScanInputShape,
  UdpScanInputShape,
  VersionScanInputShape,
  type CommandExecutionResult,
  type ResponseFormat,
} from './types';
import { runPingScan, runTcpConnectScan, runTcpSynScan, runUdpScan, runVersionScan } from './tools';

type ToolRegistration = {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  handler: (...args: any[]) => Promise<ToolResponse>;
  annotations: Record<string, unknown>;
};

const CUT_NOTE = '[Cut off at the largest result this server returns. Scan fewer targets or ports, or set open_only.]';

function scanResponse(result: CommandExecutionResult, format: ResponseFormat): ToolResponse {
  return fitResponse(result.output.length, (count): ToolResponse => {
    if (count === result.output.length) {
      return buildTextResponse(result, result.output, format);
    }
    const output = `${result.output.slice(0, count)}\n\n${CUT_NOTE}`;
    return buildTextResponse({ ...result, output, truncated: true }, output, format);
  });
}

type ScanArgs<T> = T & { response_format: ResponseFormat };

function scanHandler<T>(
  run: (args: T, signal?: AbortSignal) => Promise<CommandExecutionResult>,
  failure: string,
): (args: ScanArgs<T>, extra?: unknown) => Promise<ToolResponse> {
  return async ({ response_format, ...args }, extra) => {
    try {
      // A setting that is wrong is an error now, not after a scan of ten minutes.
      maxResultBytes();
      return scanResponse(await run(args as T, signalFrom(extra)), response_format);
    } catch (error) {
      return buildErrorResponse(error, failure);
    }
  };
}

const toolDefinitions: ToolRegistration[] = [
  {
    name: 'mcp_od_nmap_ping_scan',
    description:
      'Nmap Ping Scan (-sn): Discovers online hosts without port scanning. Unprivileged, it probes TCP ' +
      '80 and 443 only, so hosts that firewall both are reported down; set privileged to discover by ARP ' +
      'on the local segment.',
    inputSchema: PingScanInputShape,
    annotations: ScanAnnotations,
    handler: scanHandler(runPingScan, 'Nmap ping scan failed'),
  },
  {
    name: 'mcp_od_nmap_tcp_syn_scan',
    description: 'Nmap TCP SYN Scan (-sS): Stealthy scan for open TCP ports. Requires root/administrator privileges.',
    inputSchema: TcpSynScanInputShape,
    annotations: ScanAnnotations,
    handler: scanHandler(runTcpSynScan, 'Nmap TCP SYN scan failed'),
  },
  {
    name: 'mcp_od_nmap_tcp_connect_scan',
    description: 'Nmap TCP Connect Scan (-sT): Scans for open TCP ports using the connect() system call.',
    inputSchema: TcpConnectScanInputShape,
    annotations: ScanAnnotations,
    handler: scanHandler(runTcpConnectScan, 'Nmap TCP connect scan failed'),
  },
  {
    name: 'mcp_od_nmap_udp_scan',
    description: 'Nmap UDP Scan (-sU): Scans for open UDP ports. Requires root/administrator privileges.',
    inputSchema: UdpScanInputShape,
    annotations: ScanAnnotations,
    handler: scanHandler(runUdpScan, 'Nmap UDP scan failed'),
  },
  {
    name: 'mcp_od_nmap_version_scan',
    description: 'Nmap Version Detection (-sV): Probes open ports to determine service/version info.',
    inputSchema: VersionScanInputShape,
    annotations: ScanAnnotations,
    handler: scanHandler(runVersionScan, 'Nmap version scan failed'),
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
