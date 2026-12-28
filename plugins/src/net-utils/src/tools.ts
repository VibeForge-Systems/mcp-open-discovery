import dns from 'node:dns/promises';
import net from 'node:net';

import { runCommand, signalFrom } from './command';
import { parseEnvFlag } from './env-flag';
import { fetchUrl } from './http-fetch';
import { hostKind, isInterfaceName, parseScanTarget, requireHost } from './net-target';
import { buildErrorResponse, buildTextResponse, type ToolResponse } from './shared';
import type {
  ArpInput,
  CommandExecutionResult,
  IfconfigInput,
  NetstatInput,
  NslookupInput,
  PingInput,
  ResponseFormat,
  RouteInput,
  TcpConnectInput,
  TcpConnectResult,
  WhoisInput,
  WgetInput,
  WgetResult,
} from './types';

const COMMAND_DEADLINE_MS = 300_000;
const RDAP_DEADLINE_MS = 30_000;

/** The end-of-options marker, for the POSIX programs that take it. A second layer behind the validators. */
const END_OF_OPTIONS = process.platform === 'win32' ? [] : ['--'];

/** A DNS server: an IP address, with an optional port as `192.0.2.1:53` or `[2001:db8::1]:53`. */
function requireDnsServer(server: string): string {
  const withPort = /^(?:\[([0-9A-Fa-f:.]+)\]|([0-9.]+))(?::(\d{1,5}))?$/.exec(server);
  const address = withPort ? (withPort[1] ?? withPort[2] ?? '') : server;
  const port = withPort?.[3] === undefined ? 53 : Number(withPort[3]);
  if (net.isIP(address) === 0 || port < 1 || port > 65535) {
    throw new Error(
      `Invalid DNS server ${JSON.stringify(server.slice(0, 80))}: use an IP address, with an optional port`,
    );
  }
  return server;
}

/** A WHOIS query: a domain, an IP address or block, an AS number or a registry handle. */
function requireWhoisQuery(query: string): string {
  const isOther = /^\d{1,10}$/.test(query) || (query.includes('/') && parseScanTarget(query) !== null);
  return isOther ? query : requireHost(query, 'query');
}

async function executeCommand(command: string, args: string[], signal?: AbortSignal): Promise<CommandExecutionResult> {
  try {
    const result = await runCommand(command, args, { deadlineMs: COMMAND_DEADLINE_MS, signal });
    return {
      stdout: result.truncated ? `${result.stdout}\n[Output cut off at 1 MiB]` : result.stdout,
      stderr: result.stderr,
      exitCode: result.truncated ? 0 : (result.exitCode ?? 1),
    };
  } catch (error) {
    return { stdout: '', stderr: error instanceof Error ? error.message : String(error), exitCode: 1 };
  }
}

function buildPingCommand(input: PingInput): { command: string; args: string[] } {
  const host = requireHost(input.host);
  if (process.platform === 'win32') {
    const args = ['-n', String(input.count), '-w', String(input.timeout * 1000)];
    if (input.size) {
      args.push('-l', String(input.size));
    }
    args.push(host);
    return { command: 'ping', args };
  }

  const args = ['-c', String(input.count), '-W', String(input.timeout)];
  if (input.size) {
    args.push('-s', String(input.size));
  }
  args.push(...END_OF_OPTIONS, host);
  return { command: 'ping', args };
}

function buildNetstatCommand(input: NetstatInput): { command: string; args: string[] } {
  if (process.platform === 'win32') {
    const args = ['-a'];
    if (input.numeric) args.push('-n');
    if (input.protocol === 'tcp') args.push('-p', 'tcp');
    if (input.protocol === 'udp') args.push('-p', 'udp');
    return { command: 'netstat', args };
  }

  const args: string[] = [];
  if (input.listening) args.push('-l');
  else args.push('-a');
  if (input.numeric) args.push('-n');
  if (input.programs) args.push('-p');
  if (input.protocol === 'tcp') args.push('-t');
  if (input.protocol === 'udp') args.push('-u');
  return { command: 'netstat', args };
}

async function buildRouteCommand(input: RouteInput): Promise<{ command: string; args: string[] }> {
  if (process.platform === 'win32') {
    if (input.destination) {
      return { command: 'tracert', args: ['-d', requireHost(input.destination, 'destination')] };
    }
    return { command: 'route', args: ['PRINT'] };
  }

  if (input.destination) {
    const destination = requireHost(input.destination, 'destination');
    if (process.platform !== 'linux') {
      return { command: 'route', args: ['get', destination] };
    }
    // The Linux route program lists the table only. ip answers for one address, and takes no names.
    const [host = '', zone] = destination.split('%');
    const address = net.isIP(host) ? host : (await dns.lookup(host)).address;
    return { command: 'ip', args: ['route', 'get', address, ...(zone ? ['oif', zone] : [])] };
  }

  return { command: 'route', args: input.numeric ? ['-n'] : [] };
}

function buildIfconfigCommand(input: IfconfigInput): { command: string; args: string[] } {
  if (process.platform === 'win32') {
    return { command: 'ipconfig', args: input.all ? ['/all'] : [] };
  }

  if (input.interface !== undefined) {
    if (!isInterfaceName(input.interface)) {
      throw new Error(`Invalid interface name ${JSON.stringify(input.interface.slice(0, 80))}`);
    }
    return { command: 'ifconfig', args: [input.interface] };
  }

  return { command: 'ifconfig', args: input.all ? ['-a'] : [] };
}

function buildArpCommand(input: ArpInput): { command: string; args: string[] } {
  const args: string[] = [];
  if (input.numeric && process.platform !== 'win32') {
    args.push('-n');
  }
  if (input.host) {
    args.push('-a', ...END_OF_OPTIONS, requireHost(input.host));
  } else {
    args.push('-a');
  }
  return { command: 'arp', args };
}

function renderCodeBlock(title: string, output: string): string {
  return '## ' + title + '\n\n```text\n' + output + '\n```';
}

async function executePing(input: PingInput, extra?: unknown): Promise<ToolResponse> {
  const command = buildPingCommand(input);
  const result = await executeCommand(command.command, command.args, signalFrom(extra));
  const output = (result.stdout || result.stderr).trim();
  if (result.exitCode !== 0) {
    return buildErrorResponse(output || `Ping failed for ${input.host}`);
  }
  return buildTextResponse(
    { host: input.host, raw_output: output },
    renderCodeBlock(`Ping: ${input.host}`, output),
    input.response_format,
  );
}

/** Read at each call. The boot has already refused a value that is neither on nor off. */
function publicOnly(): boolean {
  return parseEnvFlag('MCP_OD_FETCH_PUBLIC_ONLY', process.env.MCP_OD_FETCH_PUBLIC_ONLY, false);
}

async function executeWget(input: WgetInput, extra?: unknown): Promise<ToolResponse> {
  const result = await fetchUrl(input.url, {
    maxRedirects: input.max_redirect,
    deadlineMs: input.timeout * 1000,
    userAgent: input.user_agent,
    signal: signalFrom(extra),
    publicOnly: publicOnly(),
  });
  const data: WgetResult = {
    url: input.url,
    final_url: result.url,
    redirects: result.redirects,
    status: result.status,
    ok: result.status >= 200 && result.status < 300,
    headers: result.headers,
    body: result.body,
    ...(result.truncated ? { truncated: true } : {}),
  };

  const location = result.headers.location;
  const notes = [
    ...(result.status >= 300 && result.status < 400 && location ? [`\n\nRedirect not followed: ${location}`] : []),
    ...(result.truncated ? ['\n\nThe body was cut off at 2 MiB.'] : []),
  ];
  return buildTextResponse(
    data,
    renderCodeBlock(`HTTP Fetch: ${input.url}`, result.body) + notes.join(''),
    input.response_format,
  );
}

async function executeNslookup(input: NslookupInput): Promise<ToolResponse> {
  const host = requireHost(input.host);
  const resolver = input.server ? new dns.Resolver() : null;
  if (resolver && input.server) {
    resolver.setServers([requireDnsServer(input.server)]);
  }

  let answers: string[];
  switch (input.type) {
    case 'AAAA':
      answers = (resolver ? await resolver.resolve6(host) : await dns.resolve6(host)).map(String);
      break;
    case 'MX':
      answers = (resolver ? await resolver.resolveMx(host) : await dns.resolveMx(host)).map(
        (entry) => `${entry.exchange} ${entry.priority}`,
      );
      break;
    case 'NS':
      answers = (resolver ? await resolver.resolveNs(host) : await dns.resolveNs(host)).map(String);
      break;
    case 'TXT':
      answers = (resolver ? await resolver.resolveTxt(host) : await dns.resolveTxt(host)).map((entry) =>
        entry.join(''),
      );
      break;
    case 'CNAME':
      answers = (resolver ? await resolver.resolveCname(host) : await dns.resolveCname(host)).map(String);
      break;
    case 'PTR':
      answers = (resolver ? await resolver.reverse(host) : await dns.reverse(host)).map(String);
      break;
    case 'SOA': {
      const soa = resolver ? await resolver.resolveSoa(host) : await dns.resolveSoa(host);
      answers = [JSON.stringify(soa, null, 2)];
      break;
    }
    case 'A':
    default:
      answers = (resolver ? await resolver.resolve4(host) : await dns.resolve4(host)).map(String);
      break;
  }

  const data = { host, type: input.type, answers, server: input.server };
  return buildTextResponse(
    data,
    `## DNS Lookup: ${host} (${input.type})\n${answers.map((answer) => `- ${answer}`).join('\n')}`,
    input.response_format,
  );
}

async function executeTcpConnect(input: TcpConnectInput): Promise<ToolResponse> {
  const host = requireHost(input.host);
  const result = await new Promise<TcpConnectResult>((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (reachable: boolean, message: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ host, port: input.port, timeout: input.timeout, reachable, message });
    };

    socket.setTimeout(input.timeout * 1000);
    socket.once('connect', () => finish(true, 'Connection established'));
    socket.once('timeout', () => finish(false, 'Connection timed out'));
    socket.once('error', (error) => finish(false, error.message));
    socket.connect(input.port, host);
  });

  return buildTextResponse(
    result,
    `## TCP Test: ${host}:${input.port}\n- Reachable: ${result.reachable}\n- Message: ${result.message}`,
    input.response_format,
  );
}

async function executeCommandTool(
  title: string,
  format: ResponseFormat,
  command: string,
  args: string[],
  structuredData: Record<string, unknown>,
  extra?: unknown,
): Promise<ToolResponse> {
  const result = await executeCommand(command, args, signalFrom(extra));
  const output = (result.stdout || result.stderr).trim();
  if (result.exitCode !== 0) {
    return buildErrorResponse(output || `${title} failed`);
  }
  return buildTextResponse({ ...structuredData, raw_output: output }, renderCodeBlock(title, output), format);
}

async function executeWhois(input: WhoisInput, extra?: unknown): Promise<ToolResponse> {
  const query = requireWhoisQuery(input.query);
  if (input.server) {
    return executeCommandTool(
      'WHOIS Lookup',
      input.response_format,
      'whois',
      ['-h', requireHost(input.server, 'server'), ...END_OF_OPTIONS, query],
      { query },
      extra,
    );
  }

  if (process.platform !== 'win32') {
    return executeCommandTool(
      'WHOIS Lookup',
      input.response_format,
      'whois',
      [...END_OF_OPTIONS, query],
      { query },
      extra,
    );
  }

  const isIp = query.includes('/') || hostKind(query) !== 'name';
  const rdapUrl = isIp ? `https://rdap.org/ip/${query}` : `https://rdap.org/domain/${query}`;
  const { body } = await fetchUrl(rdapUrl, {
    maxRedirects: 5,
    deadlineMs: RDAP_DEADLINE_MS,
    signal: signalFrom(extra),
    publicOnly: true,
  });
  return buildTextResponse(
    { query, raw_output: body },
    renderCodeBlock(`WHOIS: ${query}`, body),
    input.response_format,
  );
}

export const toolExecutors = {
  ping: executePing,
  wget: executeWget,
  nslookup: executeNslookup,
  netstat: (input: NetstatInput, extra?: unknown) => {
    const command = buildNetstatCommand(input);
    return executeCommandTool(
      'Network Connections',
      input.response_format,
      command.command,
      command.args,
      {
        protocol: input.protocol,
      },
      extra,
    );
  },
  tcp_connect: executeTcpConnect,
  route: async (input: RouteInput, extra?: unknown) => {
    const command = await buildRouteCommand(input);
    return executeCommandTool(
      'Routing Table',
      input.response_format,
      command.command,
      command.args,
      {
        destination: input.destination,
      },
      extra,
    );
  },
  ifconfig: (input: IfconfigInput, extra?: unknown) => {
    const command = buildIfconfigCommand(input);
    return executeCommandTool(
      'Network Interfaces',
      input.response_format,
      command.command,
      command.args,
      {
        interface: input.interface,
      },
      extra,
    );
  },
  arp: (input: ArpInput, extra?: unknown) => {
    const command = buildArpCommand(input);
    return executeCommandTool(
      'ARP Table',
      input.response_format,
      command.command,
      command.args,
      { host: input.host },
      extra,
    );
  },
  whois: executeWhois,
};
