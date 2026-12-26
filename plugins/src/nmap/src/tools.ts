import { runCommand } from './command';
import { parseEnvFlag } from './env-flag';
import { parseScanTarget } from './net-target';
import type { CommandExecutionResult } from './types';

const SCAN_DEADLINE_MS = 600_000;
/** Scans at the same moment. A scan can hold its place for the whole deadline, so more are refused. */
const MAX_RUNNING_SCANS = 8;
const MAX_TARGETS = 32;
const DEFAULT_MAX_SCAN_ADDRESSES = 4096;

let runningScans = 0;

function maxScanAddresses(): number {
  const raw = process.env.MCP_OD_MAX_SCAN_ADDRESSES?.trim();
  if (!raw) {
    return DEFAULT_MAX_SCAN_ADDRESSES;
  }
  const value = /^\d{1,9}$/.test(raw) ? Number(raw) : 0;
  if (value < 1) {
    throw new Error('MCP_OD_MAX_SCAN_ADDRESSES must be a whole number from 1 to 999999999');
  }
  return value;
}

/**
 * The end of every argument list: `-6` for IPv6, the end-of-options marker, and the targets.
 *
 * The marker is a second layer. The first is that no accepted target can start with a hyphen.
 */
function targetArguments(target: string): string[] {
  const texts = target.split(/[\s,]+/).filter(Boolean);
  if (texts.length === 0 || texts.length > MAX_TARGETS) {
    throw new Error(`Give 1 to ${MAX_TARGETS} targets, separated by commas or spaces`);
  }
  let addresses = 0;
  const families = new Set<number>();
  for (const text of texts) {
    const parsed = parseScanTarget(text);
    if (!parsed) {
      throw new Error(
        `Invalid target ${JSON.stringify(text.slice(0, 80))}: use an IP address, a CIDR block, ` +
          'an IPv4 range such as 192.168.1.10-20, or a hostname',
      );
    }
    addresses += parsed.addresses;
    if (parsed.family) families.add(parsed.family);
  }
  if (families.size > 1) {
    throw new Error('One scan takes IPv4 or IPv6 targets, not both');
  }
  const limit = maxScanAddresses();
  if (addresses > limit) {
    throw new Error(
      `The targets cover ${addresses} addresses and one scan may cover ${limit}. ` +
        'Scan a smaller range, or raise MCP_OD_MAX_SCAN_ADDRESSES on the server.',
    );
  }
  return [...(families.has(6) ? ['-6'] : []), '--', ...texts];
}

/** `80,443` or `1-1024`: ports from 1 to 65535, ranges in rising order. */
export function isPortList(ports: string): boolean {
  return (
    ports.length <= 1024 &&
    ports.split(',').every((part) => {
      const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(part);
      if (!match) return false;
      const low = Number(match[1]);
      const high = match[2] === undefined ? low : Number(match[2]);
      return low >= 1 && low <= high && high <= 65535;
    })
  );
}

function pushPorts(command: string[], ports: string): void {
  if (!isPortList(ports)) {
    throw new Error("Invalid ports: use numbers and ranges from 1 to 65535, such as '80,443' or '1-1024'");
  }
  command.push('-p', ports);
}

function pushTiming(command: string[], timing: number | undefined): void {
  if (timing === undefined) {
    return;
  }
  if (!Number.isInteger(timing) || timing < 0 || timing > 5) {
    throw new Error('timing_template must be a whole number from 0 to 5');
  }
  if (timing === 5 && !parseEnvFlag('MCP_OD_NMAP_ALLOW_T5', process.env.MCP_OD_NMAP_ALLOW_T5, false)) {
    throw new Error(
      'timing_template 5 can flood a network and miss hosts, so this server refuses it. Use 4, or set ' +
        'MCP_OD_NMAP_ALLOW_T5 on the server.',
    );
  }
  command.push(`-T${timing}`);
}

async function executeCommand(commandArray: string[], signal?: AbortSignal): Promise<CommandExecutionResult> {
  const [command = 'nmap', ...args] = commandArray;
  if (runningScans >= MAX_RUNNING_SCANS) {
    throw new Error(`${MAX_RUNNING_SCANS} scans are already running. Try again when one has finished.`);
  }
  runningScans += 1;
  try {
    const result = await runCommand(command, args, { deadlineMs: SCAN_DEADLINE_MS, signal });
    if (result.truncated) {
      return {
        command: commandArray,
        output: `${result.stdout}\n\n[Output cut off at 1 MiB and the scan stopped. Scan fewer targets or ports, or set open_only.]`,
        truncated: true,
      };
    }
    if (result.exitCode !== 0) {
      throw new Error(`Nmap scan failed with code ${result.exitCode}${result.stderr ? `: ${result.stderr}` : ''}`);
    }
    const output = result.stdout || 'Nmap scan completed (no output)';
    // Nmap exits with 0 when it skips a target, for one because the name does not resolve.
    const warnings = result.stderr.trim();
    return warnings
      ? { command: commandArray, output: `${output}\n\nWarnings from nmap:\n${warnings}`, warnings }
      : { command: commandArray, output };
  } finally {
    runningScans -= 1;
  }
}

export interface PingScanArgs {
  target: string;
  privileged?: boolean;
  timing_template?: number;
}

/**
 * Unprivileged, `nmap -sn` discovers hosts with TCP connect probes to ports 80 and 443 and
 * nothing else, so a host whose firewall drops both reads as down. Privileged on the local
 * segment, it asks by ARP, which a host firewall does not filter.
 *
 * Measured against a /24 home LAN through this tool: the unprivileged sweep missed three hosts
 * that firewall 80 and 443, and a privileged sweep of the same /24 found them (30 hosts up in
 * 18.15 s). `--privileged` is opt-in because it needs raw sockets (root or CAP_NET_RAW); where
 * the runtime lacks them nmap refuses and the call fails, rather than silently degrading.
 */
export function buildPingScanCommand(args: PingScanArgs): string[] {
  const command = ['nmap', '-sn'];
  if (args.privileged) command.push('--privileged');
  pushTiming(command, args.timing_template);
  command.push(...targetArguments(args.target));
  return command;
}

export async function runPingScan(args: PingScanArgs, signal?: AbortSignal): Promise<CommandExecutionResult> {
  return executeCommand(buildPingScanCommand(args), signal);
}

export async function runTcpSynScan(
  args: {
    target: string;
    ports?: string;
    fast_scan?: boolean;
    timing_template?: number;
    reason?: boolean;
    open_only?: boolean;
  },
  signal?: AbortSignal,
): Promise<CommandExecutionResult> {
  const command = ['nmap', '-sS', '--privileged'];
  if (args.ports !== undefined) pushPorts(command, args.ports);
  if (args.fast_scan) command.push('-F');
  pushTiming(command, args.timing_template);
  if (args.reason) command.push('--reason');
  if (args.open_only) command.push('--open');
  command.push(...targetArguments(args.target));
  return executeCommand(command, signal);
}

export async function runTcpConnectScan(
  args: {
    target: string;
    ports?: string;
    timing_template?: number;
    reason?: boolean;
    open_only?: boolean;
  },
  signal?: AbortSignal,
): Promise<CommandExecutionResult> {
  const command = ['nmap', '-sT'];
  if (args.ports !== undefined) pushPorts(command, args.ports);
  pushTiming(command, args.timing_template);
  if (args.reason) command.push('--reason');
  if (args.open_only) command.push('--open');
  command.push(...targetArguments(args.target));
  return executeCommand(command, signal);
}

export async function runUdpScan(
  args: {
    target: string;
    ports?: string;
    top_ports?: number;
    timing_template?: number;
    reason?: boolean;
    open_only?: boolean;
  },
  signal?: AbortSignal,
): Promise<CommandExecutionResult> {
  const command = ['nmap', '-sU', '--privileged'];
  if (args.ports !== undefined) pushPorts(command, args.ports);
  else if (args.top_ports) command.push('--top-ports', String(args.top_ports));
  pushTiming(command, args.timing_template);
  if (args.reason) command.push('--reason');
  if (args.open_only) command.push('--open');
  command.push(...targetArguments(args.target));
  return executeCommand(command, signal);
}

export async function runVersionScan(
  args: {
    target: string;
    ports?: string;
    intensity?: number;
    light_mode?: boolean;
    all_ports?: boolean;
    timing_template?: number;
    reason?: boolean;
    open_only?: boolean;
  },
  signal?: AbortSignal,
): Promise<CommandExecutionResult> {
  const command = ['nmap', '-sV'];
  if (args.ports !== undefined) pushPorts(command, args.ports);
  if (args.light_mode) command.push('--version-light');
  else if (args.all_ports) command.push('--version-all');
  else if (args.intensity !== undefined) command.push('--version-intensity', String(args.intensity));
  pushTiming(command, args.timing_template);
  if (args.reason) command.push('--reason');
  if (args.open_only) command.push('--open');
  command.push(...targetArguments(args.target));
  return executeCommand(command, signal);
}
