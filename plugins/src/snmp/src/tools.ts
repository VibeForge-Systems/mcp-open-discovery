import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

import { describePermissionDenial, getErrorMessage } from './shared';
import type {
  CommandExecutionResult,
  InterfaceDetails,
  SnmpResponseItem,
  SnmpSessionOptions,
  SnmpSessionRecord,
} from './types';

const snmpSessions = new Map<string, SnmpSessionRecord>();

const SNMP_DOCKER_CONTAINER_ENV_KEYS = ['MCP_OD_SNMP_DOCKER_CONTAINER', 'SNMP_DOCKER_CONTAINER'] as const;
const SNMP_DOCKER_SERVICE = process.env.MCP_OD_SNMP_DOCKER_SERVICE?.trim() || 'mcp-server';

const DOCKERENV_PATH = '/.dockerenv';
const INIT_CGROUP_PATH = '/proc/1/cgroup';

/**
 * Operator escape hatch, and the only way to make this decision deterministic under a sandbox that
 * refuses both probes. Named in the warning below so the operator finds it at the moment it helps.
 */
const CONTAINER_OVERRIDE_ENV_KEY = 'MCP_OD_SNMP_IN_CONTAINER';

/** Where the snmp binaries get run: this process's own namespace, or `docker exec` into another. */
export type SnmpExecMode = 'direct' | 'docker-exec';

/**
 * THREE states, because "we checked and we are not in a container" and "we could not check" are
 * different facts and only one of them is evidence.
 */
export type ContainerVerdict = 'container' | 'host' | 'indeterminate';

export interface ContainerDetection {
  readonly verdict: ContainerVerdict;
  readonly execMode: SnmpExecMode;
  /** One line an operator can act on: what was probed, what answered, what refused. */
  readonly reason: string;
  /** Probes that returned no answer, each naming the path and the code that refused it. */
  readonly unreadable: readonly string[];
}

/** Everything detection touches outside itself, so a test can hand it a filesystem that refuses. */
export interface ContainerProbes {
  readonly existsSync: (path: string) => boolean;
  readonly readFileSync: (path: string, encoding: 'utf8') => string;
  readonly env: NodeJS.ProcessEnv;
  readonly warn: (message: string) => void;
}

type ProbeResult =
  { readonly answer: 'yes' } | { readonly answer: 'no' } | { readonly answer: 'unknown'; readonly why: string };

function defaultProbes(): ContainerProbes {
  return {
    existsSync: (path) => fs.existsSync(path),
    readFileSync: (path, encoding) => fs.readFileSync(path, encoding),
    env: process.env,
    // stderr, never stdout: on the stdio transport stdout carries the MCP framing and a stray line
    // there corrupts the session.
    warn: (message) => console.warn(message),
  };
}

function describeThrow(error: unknown): string {
  const denial = describePermissionDenial(error);
  if (denial) {
    return denial.permission ? `${denial.code} (needs ${denial.permission})` : denial.code;
  }
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : getErrorMessage(error);
}

/**
 * `fs.existsSync` is contracted to RETURN a boolean, so a throw means we learned nothing at all —
 * not that the file is absent. Under `node --permission` an ungranted path makes it throw
 * ERR_ACCESS_DENIED instead of returning false, which is precisely the case the old bare
 * `catch { return false }` converted into the confident claim "no /.dockerenv here".
 */
function probeDockerEnvFile(probes: ContainerProbes): ProbeResult {
  try {
    return probes.existsSync(DOCKERENV_PATH) ? { answer: 'yes' } : { answer: 'no' };
  } catch (error) {
    return { answer: 'unknown', why: `${DOCKERENV_PATH}: ${describeThrow(error)}` };
  }
}

/**
 * Reads /proc/1/cgroup directly rather than existsSync-then-read: the old pair asked the sandbox
 * for the same path twice, doubling the chance of a refusal for no extra information, and the
 * read's own ENOENT already answers "not there".
 *
 * ONLY ENOENT/ENOTDIR count as evidence of absence — /proc does not exist on macOS or Windows, and
 * that genuinely means "not a Linux container". Every other failure (refused, EACCES, EIO) leaves
 * the question open and must say so.
 *
 * The `includes('docker')` match is deliberately left exactly as it was. Broadening it to
 * containerd/kubepods/podman would be a real improvement and is a separate change; widening
 * positive detection while fixing the negative/unknown conflation would make it impossible to tell
 * which edit moved a production verdict.
 */
function probeInitCgroup(probes: ContainerProbes): ProbeResult {
  let contents: string;
  try {
    contents = probes.readFileSync(INIT_CGROUP_PATH, 'utf8');
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { answer: 'no' };
    }
    return { answer: 'unknown', why: `${INIT_CGROUP_PATH}: ${describeThrow(error)}` };
  }
  return contents.includes('docker') ? { answer: 'yes' } : { answer: 'no' };
}

const OVERRIDE_TRUE = new Set(['1', 'true', 'yes', 'on']);
const OVERRIDE_FALSE = new Set(['0', 'false', 'no', 'off']);

function readOverride(probes: ContainerProbes): ContainerDetection | null {
  const raw = probes.env[CONTAINER_OVERRIDE_ENV_KEY]?.trim();
  if (!raw) {
    return null;
  }
  const value = raw.toLowerCase();
  if (OVERRIDE_TRUE.has(value)) {
    return { verdict: 'container', execMode: 'direct', reason: `${CONTAINER_OVERRIDE_ENV_KEY}=${raw}`, unreadable: [] };
  }
  if (OVERRIDE_FALSE.has(value)) {
    return { verdict: 'host', execMode: 'docker-exec', reason: `${CONTAINER_OVERRIDE_ENV_KEY}=${raw}`, unreadable: [] };
  }
  // An unparseable override is an operator who believes they have pinned this and has not. Falling
  // through silently would leave them debugging the probes they thought they had switched off.
  probes.warn(
    `[snmp] ignoring ${CONTAINER_OVERRIDE_ENV_KEY}=${raw}: expected one of ${[...OVERRIDE_TRUE, ...OVERRIDE_FALSE].join(', ')}. Falling back to filesystem probes.`,
  );
  return null;
}

/**
 * Decide, once, how SNMP binaries will be invoked — and never let "could not check" masquerade as
 * "checked, and no".
 *
 * WHY THE UNKNOWN BRANCH RUNS DIRECTLY. The two guesses are not symmetric:
 *   - Guess "host" while actually containerised: before every command the plugin now runs `which`
 *     and `docker ps`, and dispatches `docker exec <name> snmpget ...` the moment a container name
 *     resolves — which is exactly what MCP_OD_SNMP_DOCKER_CONTAINER exists to supply. Inside a
 *     container there is no docker CLI and no socket, so the tool fails wearing an SNMP-shaped
 *     error. Worse under a sandbox: those two probes are themselves child_process spawns, and the
 *     policy that refused the filesystem read will refuse them too, so the wrong guess converts a
 *     working plugin into a wall of refusals attributed to SNMP.
 *   - Guess "container" while actually on a host: the plugin runs `snmpget` from PATH. On any host
 *     with net-snmp installed that is simply correct; without it, spawn fails ENOENT immediately
 *     and withDetectionContext puts the verdict in the message.
 * Wrong in the first direction is silent and total; wrong in the second is loud and recoverable.
 * So uncertainty resolves toward direct execution — but it is announced, not assumed quietly,
 * because a plugin that picks a branch on no evidence and says nothing is how this became a bug
 * that looked like an SNMP problem for as long as it did.
 */
export function detectContainerEnvironment(overrides: Partial<ContainerProbes> = {}): ContainerDetection {
  const probes: ContainerProbes = { ...defaultProbes(), ...overrides };

  const override = readOverride(probes);
  if (override) {
    return override;
  }

  const unreadable: string[] = [];

  const dockerEnv = probeDockerEnvFile(probes);
  if (dockerEnv.answer === 'yes') {
    return { verdict: 'container', execMode: 'direct', reason: `${DOCKERENV_PATH} exists`, unreadable };
  }
  if (dockerEnv.answer === 'unknown') {
    unreadable.push(dockerEnv.why);
  }

  const cgroup = probeInitCgroup(probes);
  if (cgroup.answer === 'yes') {
    // Positive evidence settles it even if the other probe was refused: one confirmed container
    // marker is a fact, and a denial elsewhere cannot subtract from it.
    return {
      verdict: 'container',
      execMode: 'direct',
      reason: `${INIT_CGROUP_PATH} names a docker cgroup`,
      unreadable,
    };
  }
  if (cgroup.answer === 'unknown') {
    unreadable.push(cgroup.why);
  }

  if (unreadable.length === 0) {
    return {
      verdict: 'host',
      execMode: 'docker-exec',
      reason: `both ${DOCKERENV_PATH} and ${INIT_CGROUP_PATH} answered, neither indicates a container`,
      unreadable,
    };
  }

  const reason = `could not read ${unreadable.join('; ')}`;
  probes.warn(
    `[snmp] container detection INDETERMINATE: ${reason}. A refused read is NOT evidence of absence, so this plugin is not concluding "host": it will run snmp binaries directly, which is correct inside a container and works on any host with net-snmp installed. Set ${CONTAINER_OVERRIDE_ENV_KEY}=true|false to decide this explicitly, or grant read access to ${DOCKERENV_PATH}.`,
  );
  return { verdict: 'indeterminate', execMode: 'direct', reason, unreadable };
}

export const CONTAINER_DETECTION: ContainerDetection = detectContainerEnvironment();

/**
 * Replaces the old `IN_CONTAINER` boolean, which had to mean both "we know we are in a container"
 * and "run the binary directly" — the conflation that let a failed probe pick an execution mode.
 * The verdict and the mode are now separate values, and only this one drives dispatch.
 */
const EXEC_DIRECTLY = CONTAINER_DETECTION.execMode === 'direct';

/**
 * Every failure out of executeSnmpCommand carries the verdict that chose the execution mode.
 * Without it "spawn snmpget ENOENT" reads as a broken SNMP install, and the operator debugs SNMP
 * instead of the sandbox policy that actually caused it.
 */
function withDetectionContext(message: string): string {
  return `${message} [snmp container detection: ${CONTAINER_DETECTION.verdict} — ${CONTAINER_DETECTION.reason}]`;
}

function resolveComposeProjectName(): string {
  const explicit = process.env.COMPOSE_PROJECT_NAME?.trim();
  if (explicit) {
    return explicit.toLowerCase();
  }

  // Kept as a single detectable statement: the cwd-reads inventory suite scans line-by-line,
  // and a prettier-wrapped chain would hide this anchor from it.
  const cwd = process.cwd();
  const cwdParts = cwd.split(/[\\/]+/).filter(Boolean);
  const cwdName = cwdParts.at(-1) ?? 'mcp_open_discovery_3_0';
  return cwdName.toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

function commandExists(command: string): boolean {
  const locator = process.platform === 'win32' ? 'where' : 'which';
  const result = spawnSync(locator, [command], {
    stdio: 'ignore',
  });

  return result.status === 0;
}

function resolveDockerContainerName(): string | null {
  for (const envKey of SNMP_DOCKER_CONTAINER_ENV_KEYS) {
    const explicit = process.env[envKey]?.trim();
    if (explicit) {
      return explicit;
    }
  }

  const result = spawnSync(
    'docker',
    [
      'ps',
      '--filter',
      `label=com.docker.compose.project=${resolveComposeProjectName()}`,
      '--filter',
      `label=com.docker.compose.service=${SNMP_DOCKER_SERVICE}`,
      '--format',
      '{{.Names}}',
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );

  if (result.status !== 0 || !result.stdout) {
    return null;
  }

  return (
    result.stdout
      .split(/\r?\n/)
      .map((value) => value.trim())
      .find(Boolean) ?? null
  );
}

function intToIp(value: number): string {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join('.');
}

function toSessionOptions(options: Partial<SnmpSessionOptions>): SnmpSessionOptions {
  const sessionOptions: SnmpSessionOptions = {
    host: options.host ?? '',
    community: options.community ?? 'public',
    version: options.version ?? '2c',
    port: options.port ?? 161,
    timeout: options.timeout ?? 5000,
    retries: options.retries ?? 1,
  };

  if (options.user) {
    sessionOptions.user = options.user;
  }
  if (options.authProtocol) {
    sessionOptions.authProtocol = options.authProtocol;
  }
  if (options.authKey) {
    sessionOptions.authKey = options.authKey;
  }
  if (options.privProtocol) {
    sessionOptions.privProtocol = options.privProtocol;
  }
  if (options.privKey) {
    sessionOptions.privKey = options.privKey;
  }

  return sessionOptions;
}

async function executeSnmpCommand(command: string, args: string[], timeout = 5000): Promise<CommandExecutionResult> {
  return new Promise((resolve, reject) => {
    const containerName = EXEC_DIRECTLY ? null : resolveDockerContainerName();
    const canUseHostCommand = !EXEC_DIRECTLY && commandExists(command);
    const processCommand = EXEC_DIRECTLY || (canUseHostCommand && !containerName) ? command : 'docker';
    const processArgs =
      EXEC_DIRECTLY || (canUseHostCommand && !containerName) ? args : ['exec', containerName ?? '', command, ...args];

    if (!EXEC_DIRECTLY && !containerName && !canUseHostCommand) {
      reject(
        new Error(
          withDetectionContext(
            `Unable to execute ${command}. Install Net-SNMP host binaries or start the Docker mcp-server container for project ${resolveComposeProjectName()}, or set MCP_OD_SNMP_DOCKER_CONTAINER explicitly.`,
          ),
        ),
      );
      return;
    }

    const child = spawn(processCommand, processArgs, {
      stdio: 'pipe',
      timeout,
    }) as ChildProcessWithoutNullStreams;

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('close', (code: number | null) => {
      if (code === 0) {
        resolve({ output: stdout.trim() });
        return;
      }

      reject(new Error(`Command failed with code ${code ?? 'unknown'}: ${stderr || stdout}`));
    });
    child.on('error', (error: Error) => {
      reject(new Error(withDetectionContext(`Process error: ${error.message}`)));
    });
  });
}

function parseSnmpResponse(output: string): SnmpResponseItem[] {
  const results: SnmpResponseItem[] = [];
  for (const line of output.split('\n').filter((value) => value.trim())) {
    const match = line.match(/^(.+?)\s*=\s*(.+?):\s*(.+)$/);
    if (match) {
      results.push({
        oid: match[1]?.trim() ?? '',
        type: match[2]?.trim() ?? 'STRING',
        value: match[3]?.trim() ?? '',
      });
      continue;
    }

    if (line.includes('=')) {
      const [oid, rest] = line.split('=', 2);
      if (!oid) {
        continue;
      }
      results.push({
        oid: oid.trim(),
        type: 'STRING',
        value: rest?.trim() ?? '',
      });
    }
  }
  return results;
}

/**
 * IF-MIB (RFC 2863) status enumerations. ifAdminStatus is INTEGER 1..3, ifOperStatus is 1..7.
 *
 * WHY these tables exist instead of `value === '1' ? 'up' : 'down'`:
 *
 * 1. That test collapses EVERY non-1 code onto the positive claim "down". dormant(5),
 *    notPresent(6), lowerLayerDown(7) and unknown(4) are not "down" — a port with no transceiver
 *    fitted (notPresent) and a port an operator shut (down) are different facts, and this server
 *    feeds a CMDB that cannot recover the difference once we have flattened it.
 * 2. It also mislabels genuinely UP ports. buildSnmpArgs passes no -On/-Oe, so on any host with
 *    IF-MIB loaded net-snmp prints `INTEGER: up(1)` and parseSnmpResponse hands us the string
 *    'up(1)' — which is not '1', so a healthy interface was reported down.
 */
const IF_ADMIN_STATUS_BY_CODE: Readonly<Record<string, string>> = {
  '1': 'up',
  '2': 'down',
  '3': 'testing',
};

const IF_OPER_STATUS_BY_CODE: Readonly<Record<string, string>> = {
  '1': 'up',
  '2': 'down',
  '3': 'testing',
  '4': 'unknown',
  '5': 'dormant',
  '6': 'notPresent',
  '7': 'lowerLayerDown',
};

/**
 * Decode ONE IF-MIB status varbind, or return undefined when the device never gave us one.
 *
 * ABSENCE IS NOT A NEGATIVE. Returning undefined — rather than falling through to 'down' — is the
 * whole point of this function. snmpget exits 0, and therefore nothing throws, in at least three
 * situations where no status was retrieved:
 *   - stdout is empty or unparseable, so parseSnmpResponse returns [] and there is no varbind;
 *   - the agent answers noSuchInstance/noSuchObject, which net-snmp prints as the prose
 *     `... = No Such Instance currently exists at this OID`; parseSnmpResponse's fallback branch
 *     stores that sentence as the value;
 *   - the agent simply omits ifAdminStatus/ifOperStatus for an index its ifIndex walk returned.
 * If this returned 'down' in any of those cases, the tool would publish a CLAIM ABOUT THE DEVICE
 * ("this port is down") manufactured out of our own missing data, indistinguishable downstream
 * from a real reading. The caller must be able to tell "we do not know" from "the device said
 * down", so unknowable stays unknowable and the caller decides.
 *
 * An in-range code maps to its enumeration label. A numeric code OUTSIDE the enumeration is still
 * something the device actually said, so it is surfaced verbatim rather than silently relabelled.
 */
function decodeIfMibStatus(varbinds: SnmpResponseItem[], byCode: Readonly<Record<string, string>>): string | undefined {
  const raw = varbinds[0]?.value?.trim();
  if (!raw) {
    return undefined;
  }

  // net-snmp prints either the bare integer (numeric OIDs, no MIBs loaded) or `label(N)` when the
  // IF-MIB textual convention resolves. Accept both; anything else is prose, i.e. not a reading.
  const code = /^(\d+)$/.exec(raw)?.[1] ?? /\((\d+)\)$/.exec(raw)?.[1];
  if (code === undefined) {
    return undefined;
  }

  return byCode[code] ?? `unrecognized(${code})`;
}

function getSession(sessionId: string): SnmpSessionRecord {
  const session = snmpSessions.get(sessionId);
  if (!session) {
    throw new Error(`SNMP session ${sessionId} not found`);
  }
  session.lastUsed = Date.now();
  return session;
}

function buildSnmpArgs(session: SnmpSessionRecord): string[] {
  const args = [
    '-v',
    session.options.version,
    '-c',
    session.options.community,
    '-t',
    Math.floor(session.options.timeout / 1000).toString(),
    '-r',
    session.options.retries.toString(),
  ];

  if (session.options.version === '3') {
    if (session.options.user) {
      args.push('-u', session.options.user);
    }
    if (session.options.authProtocol) {
      args.push('-a', session.options.authProtocol.toUpperCase());
    }
    if (session.options.authKey) {
      args.push('-A', session.options.authKey);
    }
    if (session.options.privProtocol) {
      args.push('-x', session.options.privProtocol.toUpperCase());
    }
    if (session.options.privKey) {
      args.push('-X', session.options.privKey);
    }
  }

  args.push(`${session.options.host}:${session.options.port}`);
  return args;
}

export function createSnmpSession(host: string, options: Partial<SnmpSessionOptions> = {}): { sessionId: string } {
  const sessionId = crypto.randomUUID();
  const sessionOptions = toSessionOptions(options);
  sessionOptions.host = host;
  snmpSessions.set(sessionId, {
    options: sessionOptions,
    lastUsed: Date.now(),
  });
  return { sessionId };
}

export function closeSnmpSession(sessionId: string): boolean {
  return snmpSessions.delete(sessionId);
}

export async function snmpGet(sessionId: string, oids: string[]): Promise<SnmpResponseItem[]> {
  const session = getSession(sessionId);
  const output = await executeSnmpCommand(
    'snmpget',
    [...buildSnmpArgs(session), ...oids],
    session.options.timeout + 1000,
  );
  return parseSnmpResponse(output.output);
}

export async function snmpGetNext(sessionId: string, oids: string[]): Promise<SnmpResponseItem[]> {
  const session = getSession(sessionId);
  const output = await executeSnmpCommand(
    'snmpgetnext',
    [...buildSnmpArgs(session), ...oids],
    session.options.timeout + 1000,
  );
  return parseSnmpResponse(output.output);
}

export async function snmpWalk(sessionId: string, oid: string): Promise<SnmpResponseItem[]> {
  const session = getSession(sessionId);
  const output = await executeSnmpCommand('snmpwalk', [...buildSnmpArgs(session), oid], session.options.timeout + 1000);
  return parseSnmpResponse(output.output);
}

export async function snmpTable(sessionId: string, oid: string): Promise<{ table: string[] }> {
  const session = getSession(sessionId);
  const output = await executeSnmpCommand(
    'snmptable',
    [...buildSnmpArgs(session), oid],
    session.options.timeout + 1000,
  );
  return { table: output.output.split('\n').filter((value) => value.trim()) };
}

export async function snmpDiscover(
  targetRange: string,
  options: Partial<SnmpSessionOptions> = {},
): Promise<Array<Record<string, string>>> {
  const [baseIp, cidrValue] = targetRange.split('/');
  if (!baseIp || !cidrValue) {
    throw new Error('Invalid target range format. Expected: x.x.x.x/y');
  }

  const cidr = Number.parseInt(cidrValue, 10);
  if (Number.isNaN(cidr) || cidr < 0 || cidr > 32) {
    throw new Error('Invalid CIDR value');
  }

  const octets = baseIp.split('.').map((part) => Number.parseInt(part, 10));
  if (octets.length !== 4 || octets.some((part) => Number.isNaN(part) || part < 0 || part > 255)) {
    throw new Error('Invalid target range IP address');
  }

  const baseAddress =
    (((octets[0] ?? 0) << 24) | ((octets[1] ?? 0) << 16) | ((octets[2] ?? 0) << 8) | (octets[3] ?? 0)) >>> 0;
  const mask = cidr === 0 ? 0 : (0xffffffff << (32 - cidr)) >>> 0;
  const networkAddress = baseAddress & mask;
  const hostCount = cidr >= 31 ? 0 : 2 ** (32 - cidr) - 2;
  const maxHosts = Math.min(hostCount, 254);
  const results: Array<Record<string, string>> = [];

  const tasks = Array.from({ length: maxHosts }, async (_, index) => {
    const ip = intToIp((networkAddress + index + 1) >>> 0);
    const { sessionId } = createSnmpSession(ip, {
      community: options.community ?? 'public',
      version: options.version ?? '2c',
      port: options.port ?? 161,
      timeout: Math.floor((options.timeout ?? 5000) / 3),
      retries: 0,
    });

    try {
      const result = await snmpGet(sessionId, ['1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.5.0']);
      results.push({
        ip,
        sysName: result[1]?.value ?? 'Unknown',
        sysDesc: result[0]?.value ?? 'Unknown',
      });
    } catch {
    } finally {
      closeSnmpSession(sessionId);
    }
  });

  await Promise.all(tasks);
  return results;
}

export async function snmpDeviceInventory(
  host: string,
  options: Partial<SnmpSessionOptions> = {},
): Promise<Record<string, unknown>> {
  const { sessionId } = createSnmpSession(host, options);

  try {
    const systemInfo = await Promise.all([
      snmpGet(sessionId, ['1.3.6.1.2.1.1.1.0']),
      snmpGet(sessionId, ['1.3.6.1.2.1.1.2.0']),
      snmpGet(sessionId, ['1.3.6.1.2.1.1.3.0']),
      snmpGet(sessionId, ['1.3.6.1.2.1.1.4.0']),
      snmpGet(sessionId, ['1.3.6.1.2.1.1.5.0']),
      snmpGet(sessionId, ['1.3.6.1.2.1.1.6.0']),
    ]);

    const inventory: Record<string, unknown> = {
      ip: host,
      system: {
        description: systemInfo[0]?.[0]?.value,
        objectID: systemInfo[1]?.[0]?.value,
        uptime: systemInfo[2]?.[0]?.value,
        contact: systemInfo[3]?.[0]?.value,
        name: systemInfo[4]?.[0]?.value,
        location: systemInfo[5]?.[0]?.value,
      },
      interfaces: {},
    };

    try {
      const interfaces = await snmpWalk(sessionId, '1.3.6.1.2.1.2.2.1');
      const interfaceMap: Record<string, InterfaceDetails> = {};
      for (const item of interfaces) {
        const parts = item.oid.split('.');
        const interfaceIndex = parts[parts.length - 1];
        const interfaceMetric = parts[parts.length - 2];
        if (!interfaceIndex || !interfaceMetric) {
          continue;
        }

        const details = interfaceMap[interfaceIndex] ?? {};
        if (interfaceMetric === '2') {
          details.description = item.value;
        } else if (interfaceMetric === '3') {
          details.type = item.value;
        } else if (interfaceMetric === '5') {
          details.speed = item.value;
        } else if (interfaceMetric === '6') {
          details.physAddress = item.value;
        } else if (interfaceMetric === '7') {
          details.adminStatus = item.value;
        } else if (interfaceMetric === '8') {
          details.operStatus = item.value;
        }
        interfaceMap[interfaceIndex] = details;
      }
      inventory.interfaces = interfaceMap;
    } catch (error) {
      inventory.interfaces = { error: error instanceof Error ? error.message : 'Failed to query interfaces' };
    }

    return inventory;
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Failed to inventory device' };
  } finally {
    closeSnmpSession(sessionId);
  }
}

export async function snmpInterfaceDiscovery(
  host: string,
  options: Partial<SnmpSessionOptions> = {},
): Promise<Record<string, unknown>> {
  const { sessionId } = createSnmpSession(host, options);

  try {
    const interfaceIndexes = await snmpWalk(sessionId, '1.3.6.1.2.1.2.2.1.1');
    const interfaces: Array<Record<string, unknown>> = [];

    for (const interfaceIndex of interfaceIndexes) {
      const index = interfaceIndex.value;
      try {
        const [description, type, speed, mac, admin, oper] = await Promise.all([
          snmpGet(sessionId, [`1.3.6.1.2.1.2.2.1.2.${index}`]),
          snmpGet(sessionId, [`1.3.6.1.2.1.2.2.1.3.${index}`]),
          snmpGet(sessionId, [`1.3.6.1.2.1.2.2.1.5.${index}`]),
          snmpGet(sessionId, [`1.3.6.1.2.1.2.2.1.6.${index}`]),
          snmpGet(sessionId, [`1.3.6.1.2.1.2.2.1.7.${index}`]),
          snmpGet(sessionId, [`1.3.6.1.2.1.2.2.1.8.${index}`]),
        ]);
        const adminStatus = decodeIfMibStatus(admin, IF_ADMIN_STATUS_BY_CODE);
        const operStatus = decodeIfMibStatus(oper, IF_OPER_STATUS_BY_CODE);
        // null, not 'down', and not a missing key. null says "we asked and got nothing back",
        // which is distinct from the device's own unknown(4) and distinct from a field this tool
        // does not emit. statusUnavailable then NAMES the fields we failed to read, so a CMDB
        // ingest can refuse or quarantine the record instead of quietly treating absent as down —
        // the silent-omission variant of this bug is only marginally better than the false one.
        const statusUnavailable: string[] = [];
        if (adminStatus === undefined) {
          statusUnavailable.push('adminStatus');
        }
        if (operStatus === undefined) {
          statusUnavailable.push('operStatus');
        }

        const record: Record<string, unknown> = {
          index,
          name: description[0]?.value,
          type: type[0]?.value,
          speed: speed[0]?.value,
          mac: mac[0]?.value,
          adminStatus: adminStatus ?? null,
          operStatus: operStatus ?? null,
        };
        if (statusUnavailable.length > 0) {
          record.statusUnavailable = statusUnavailable;
        }
        interfaces.push(record);
      } catch {}
    }

    return { ip: host, interfaces };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Failed to discover interfaces' };
  } finally {
    closeSnmpSession(sessionId);
  }
}

export async function snmpSystemHealthCheck(
  host: string,
  options: Partial<SnmpSessionOptions> = {},
): Promise<Record<string, unknown>> {
  const { sessionId } = createSnmpSession(host, options);

  try {
    const healthData: Record<string, unknown> = {
      ip: host,
      system: {},
      interfaces: {},
    };

    try {
      const systemInfo = await Promise.all([
        snmpGet(sessionId, ['1.3.6.1.2.1.1.1.0']),
        snmpGet(sessionId, ['1.3.6.1.2.1.1.3.0']),
        snmpGet(sessionId, ['1.3.6.1.2.1.1.5.0']),
      ]);
      healthData.system = {
        description: systemInfo[0]?.[0]?.value,
        uptime: systemInfo[1]?.[0]?.value,
        name: systemInfo[2]?.[0]?.value,
      };
    } catch (error) {
      healthData.system = { error: error instanceof Error ? error.message : 'Failed to query system health' };
    }

    try {
      const interfaceIndexes = await snmpWalk(sessionId, '1.3.6.1.2.1.2.2.1.1');
      const interfaceList: Array<Record<string, unknown>> = [];
      for (const interfaceIndex of interfaceIndexes) {
        const index = interfaceIndex.value;
        try {
          const [name, status, inbound, outbound] = await Promise.all([
            snmpGet(sessionId, [`1.3.6.1.2.1.2.2.1.2.${index}`]),
            snmpGet(sessionId, [`1.3.6.1.2.1.2.2.1.8.${index}`]),
            snmpGet(sessionId, [`1.3.6.1.2.1.2.2.1.10.${index}`]),
            snmpGet(sessionId, [`1.3.6.1.2.1.2.2.1.16.${index}`]),
          ]);

          // Same absence-becomes-'down' defect as snmpInterfaceDiscovery above, same OID
          // (ifOperStatus), same fix. Fixing only the discovery tool would leave the health tool
          // manufacturing a down interface out of a missing varbind one function away.
          const operStatus = decodeIfMibStatus(status, IF_OPER_STATUS_BY_CODE);
          const healthRecord: Record<string, unknown> = {
            index,
            name: name[0]?.value,
            status: operStatus ?? null,
            inOctets: inbound[0]?.value,
            outOctets: outbound[0]?.value,
          };
          if (operStatus === undefined) {
            healthRecord.statusUnavailable = ['status'];
          }
          interfaceList.push(healthRecord);
        } catch {}
      }
      healthData.interfaces = { list: interfaceList };
    } catch (error) {
      healthData.interfaces = { error: error instanceof Error ? error.message : 'Failed to query interface health' };
    }

    return healthData;
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Failed to query system health' };
  } finally {
    closeSnmpSession(sessionId);
  }
}

// Fields this tool never asks the device for. They are reported as EXPLICITLY NOT COLLECTED
// instead of as empty arrays.
//
// WHY: `tcpPorts: []` is a positive claim — "the listening TCP ports were enumerated and there are
// none" — manufactured out of a walk that was never issued. This function walks only hrSWRunTable
// (1.3.6.1.2.1.25.4.2.1); no TCP-MIB or UDP-MIB OID is requested anywhere in this plugin, so those
// arrays were empty on every successful call, for every host, unconditionally. This server feeds a
// CMDB, where "host has no listening ports" is indistinguishable from a real finding and therefore
// undetectable downstream — the absent-vs-negative failure, not a true/false one.
//
// WHY NOT just drop the keys: an ingest that treats a missing key as "collected and empty" tells
// the same lie by a different route. So the absence is stated out loud and names the MIB that
// would have to be walked to fill it in.
//
// WHY NOT throw: the caller asked about a host and the host part answers correctly (`services` is
// really populated). Erroring would destroy working output over a field nobody supplied.
const SERVICE_DISCOVERY_NOT_COLLECTED: Record<string, string> = {
  tcpPorts:
    'not retrieved: this tool does not walk TCP-MIB (1.3.6.1.2.1.6), so listening TCP ports are UNKNOWN, not absent',
  udpPorts:
    'not retrieved: this tool does not walk UDP-MIB (1.3.6.1.2.1.7), so listening UDP ports are UNKNOWN, not absent',
};

export async function snmpServiceDiscovery(
  host: string,
  options: Partial<SnmpSessionOptions> = {},
): Promise<Record<string, unknown>> {
  const { sessionId } = createSnmpSession(host, options);

  try {
    const servicesData: Record<string, unknown> = {
      ip: host,
      services: [],
      notCollected: { ...SERVICE_DISCOVERY_NOT_COLLECTED },
    };

    try {
      const processes = await snmpWalk(sessionId, '1.3.6.1.2.1.25.4.2.1');
      const processEntries: Record<string, Record<string, string>> = {};
      for (const entry of processes) {
        const parts = entry.oid.split('.');
        const index = parts.pop();
        const type = parts.pop();
        if (!index || !type) {
          continue;
        }

        const processEntry = processEntries[index] ?? { index };
        if (type === '2') {
          processEntry.name = entry.value;
        } else if (type === '4') {
          processEntry.path = entry.value;
        } else if (type === '5') {
          processEntry.parameters = entry.value;
        } else if (type === '7') {
          processEntry.status = entry.value;
        }
        processEntries[index] = processEntry;
      }

      const statusMap: Record<string, string> = {
        '1': 'running',
        '2': 'runnable',
        '3': 'not runnable',
        '4': 'invalid',
      };

      servicesData.services = Object.values(processEntries)
        .filter((entry) => entry.name)
        .map((entry) => ({
          ...entry,
          statusText: statusMap[entry.status ?? ''] ?? 'unknown',
        }));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to discover services';
      servicesData.processError = message;
      // Same rule as above, one step further in: the hrSWRunTable walk FAILED, so the running
      // software is unknown. Leaving `services: []` beside processError would report "this host runs
      // nothing" — a definite finding built from a request that errored. A consumer reading only
      // `services` would never see processError at all.
      delete servicesData.services;
      (servicesData.notCollected as Record<string, string>).services =
        `not retrieved: the hrSWRunTable (1.3.6.1.2.1.25.4.2.1) walk failed (${message}), so running software is UNKNOWN, not absent`;
    }

    return servicesData;
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Failed to discover services' };
  } finally {
    closeSnmpSession(sessionId);
  }
}

export async function snmpNetworkTopologyMapper(
  networkRange: string,
  options: Partial<SnmpSessionOptions> = {},
): Promise<Record<string, unknown>> {
  const devices = await snmpDiscover(networkRange, options);
  if (!devices.length) {
    return { error: 'No SNMP-enabled devices found in network range' };
  }

  const topology: Record<string, unknown> = {
    networkRange,
    nodes: [],
    // Same absent-vs-negative rule as SERVICE_DISCOVERY_NOT_COLLECTED above. `links: []` asserted
    // "these devices have no adjacencies" — a strong, actionable topology finding — while this
    // function walks only the system group (1.3.6.1.2.1.1.x) and ifTable (1.3.6.1.2.1.2.2.1) per
    // device and never attempts any neighbour discovery at all. In a CMDB an empty link set reads
    // as a mapped-and-isolated network, which is exactly the wrong-but-confident answer.
    notCollected: {
      links:
        'not retrieved: this tool does not walk LLDP-MIB (1.0.8802.1.1.2), CDP (1.3.6.1.4.1.9.9.23), BRIDGE-MIB or ipNetToMediaTable, so adjacencies between these nodes are UNKNOWN, not absent',
    },
  };
  const nodes: Array<Record<string, unknown>> = [];

  for (const device of devices) {
    const deviceIp = device.ip;
    if (!deviceIp) {
      continue;
    }

    const { sessionId } = createSnmpSession(deviceIp, options);
    try {
      const [systemName, systemDescription, systemLocation] = await Promise.all([
        snmpGet(sessionId, ['1.3.6.1.2.1.1.5.0']),
        snmpGet(sessionId, ['1.3.6.1.2.1.1.1.0']),
        snmpGet(sessionId, ['1.3.6.1.2.1.1.6.0']),
      ]);
      const interfaceTable = await snmpWalk(sessionId, '1.3.6.1.2.1.2.2.1');
      const interfaces: Record<string, InterfaceDetails> = {};
      for (const entry of interfaceTable) {
        const parts = entry.oid.split('.');
        const interfaceIndex = parts[parts.length - 1];
        const interfaceProperty = parts[parts.length - 2];
        if (!interfaceIndex || !interfaceProperty) {
          continue;
        }

        const details = interfaces[interfaceIndex] ?? { index: interfaceIndex };
        if (interfaceProperty === '2') {
          details.name = entry.value;
        }
        if (interfaceProperty === '6') {
          details.mac = entry.value;
        }
        interfaces[interfaceIndex] = details;
      }

      nodes.push({
        ip: deviceIp,
        name: systemName[0]?.value,
        description: systemDescription[0]?.value,
        location: systemLocation[0]?.value,
        interfaces: Object.values(interfaces).filter((entry) => entry.name),
      });
    } catch {
    } finally {
      closeSnmpSession(sessionId);
    }
  }

  topology.nodes = nodes;
  return topology;
}

const sessionCleanupTimer = setInterval(
  () => {
    const now = Date.now();
    const expiryMs = 10 * 60 * 1000;
    for (const [sessionId, session] of snmpSessions.entries()) {
      if (now - session.lastUsed > expiryMs) {
        snmpSessions.delete(sessionId);
      }
    }
  },
  5 * 60 * 1000,
);

sessionCleanupTimer.unref();
