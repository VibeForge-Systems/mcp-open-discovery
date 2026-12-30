import { z } from 'zod';

import { ResponseFormatSchema, type ResponseFormat, type ToolResponse } from './shared';
import { MAX_TARGET_TEXT, parseTargets } from './targets';

export { ResponseFormatSchema };
export type { ResponseFormat, ToolResponse };

export interface ToolAnnotationHints {
  [key: string]: unknown;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export const ScanAnnotations: ToolAnnotationHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const TargetSchema = z
  .string()
  .min(1)
  .max(MAX_TARGET_TEXT)
  .superRefine((value, context) => {
    try {
      parseTargets(value);
    } catch (error) {
      context.addIssue({ code: 'custom', message: (error as Error).message });
    }
  })
  .describe(
    'What to scan: an IP address, a CIDR block (192.168.1.0/24), an IPv4 range (192.168.1.10-20) or a ' +
      'hostname. Up to 32 of them, separated by commas or spaces. The server limits how many addresses ' +
      'one scan covers (4096 by default).',
  );

const PortsSchema = z
  .string()
  .max(1024)
  .regex(/^\d{1,5}(?:-\d{1,5})?(?:,\d{1,5}(?:-\d{1,5})?)*$/, "Use numbers and ranges, such as '80,443' or '1-1024'")
  .optional()
  .describe("Ports to scan, from 1 to 65535 (e.g., '80,443', '1-1024')");

const TimingSchema = z
  .number()
  .int()
  .min(0)
  .max(5)
  .optional()
  .describe('Timing template (-T<0-5>). 5 is refused unless the server allows it.');

export const PingScanInputShape = {
  target: TargetSchema,
  privileged: z
    .boolean()
    .optional()
    .describe(
      'Run with --privileged: on the local segment, discover hosts by ARP, which finds hosts that firewall ' +
        'ports 80 and 443. Needs raw sockets (root or CAP_NET_RAW); without them the scan fails.',
    ),
  timing_template: TimingSchema,
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const TcpSynScanInputShape = {
  target: TargetSchema,
  ports: PortsSchema,
  fast_scan: z.boolean().optional().describe('Fast mode (-F): Scan fewer ports'),
  timing_template: TimingSchema,
  reason: z.boolean().optional().describe('Display the reason a port is in a particular state'),
  open_only: z.boolean().optional().describe('Only show open ports'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const TcpConnectScanInputShape = {
  target: TargetSchema,
  ports: PortsSchema,
  timing_template: TimingSchema,
  reason: z.boolean().optional().describe('Display the reason a port is in a particular state'),
  open_only: z.boolean().optional().describe('Only show open ports'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const UdpScanInputShape = {
  target: TargetSchema,
  ports: PortsSchema,
  top_ports: z.number().int().min(1).max(1000).optional().describe('Scan the <number> most common UDP ports (1-1000)'),
  timing_template: TimingSchema,
  reason: z.boolean().optional().describe('Display the reason a port is in a particular state'),
  open_only: z.boolean().optional().describe('Only show open ports'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export const VersionScanInputShape = {
  target: TargetSchema,
  ports: PortsSchema,
  intensity: z.number().int().min(0).max(9).optional().describe('Version scan intensity (0-9)'),
  light_mode: z.boolean().optional().describe('Enable light mode (--version-light)'),
  all_ports: z.boolean().optional().describe('Try all probes (--version-all)'),
  timing_template: TimingSchema,
  reason: z.boolean().optional().describe('Display the reason a port is in a particular state'),
  open_only: z.boolean().optional().describe('Only show open ports'),
  response_format: ResponseFormatSchema,
} satisfies z.ZodRawShape;

export interface CommandExecutionResult {
  command: string[];
  output: string;
  /** What nmap wrote to stderr although it succeeded, such as a name it could not resolve. */
  warnings?: string;
  /** Present when the output passed the cap and the scan was stopped there. */
  truncated?: true;
}
