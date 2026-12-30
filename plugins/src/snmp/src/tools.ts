import crypto from 'node:crypto';
import fs from 'node:fs';

import { CommandDeadlineError, mapPool, runCommand, stderrOf } from './command';
import { unbracketHost, requireHost, hostKind } from './net-target';
import { describePermissionDenial, getErrorMessage } from './shared';
import type {
  CommandExecutionResult,
  InterfaceDetails,
  SecurityLevel,
  SnmpItems,
  SnmpResponseItem,
  SnmpSessionOptions,
  SnmpSessionRecord,
} from './types';
import { numericOid, parseVarbinds, presentOnly, requireOid, textOf } from './varbinds';

const snmpSessions = new Map<string, SnmpSessionRecord>();

/** Sessions hold secrets in memory, so the table is bounded and an unused session does not stay. */
const MAX_SESSIONS = 256;
const SESSION_IDLE_MS = 10 * 60 * 1000;

/** Net-SNMP programs one discovery or topology call runs at the same moment. */
const POOL_SIZE = 16;
/** Addresses one discovery or topology call covers: a /24, unless the operator allows more. */
const DEFAULT_MAX_DISCOVERY_ADDRESSES = 256;
/**
 * The most the operator can allow: what one nmap scan covers by default. At the default timeout the
 * probes of a larger range would not fit in SWEEP_DEADLINE_MS.
 */
const HIGHEST_MAX_DISCOVERY_ADDRESSES = 4096;
/** Interfaces or processes reported for one device. */
const MAX_ROWS = 2000;
/** For the rows of a tool that joins several answers into one result. */
const MAX_RESULT_BYTES = 1024 * 1024;
const MAX_TEXT_LENGTH = 1024;

/** Added to the time Net-SNMP itself needs before it gives up. */
const DEADLINE_MARGIN_MS = 2000;
const WALK_DEADLINE_MS = 60_000;
const MAX_DEADLINE_MS = 120_000;
/** For a whole discovery or topology call. */
const SWEEP_DEADLINE_MS = 600_000;
const PROBE_DEADLINE_MS = 5000;
/** How long the answer to "where do the programs run" holds. */
const PLACEMENT_TTL_MS = 60_000;

/** MIB settings an operator can use for names and tables. */
const SNMP_ENV = ['MIBS', 'MIBDIRS'] as const;
/** How the docker client finds its daemon. */
const DOCKER_ENV = [
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
  'DOCKER_API_VERSION',
  'XDG_RUNTIME_DIR',
  'SSH_AUTH_SOCK',
] as const;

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

async function commandExists(command: string): Promise<boolean> {
  const locator = process.platform === 'win32' ? 'where' : 'which';
  try {
    return (await runCommand(locator, [command], { deadlineMs: PROBE_DEADLINE_MS })).exitCode === 0;
  } catch {
    return false;
  }
}

async function resolveDockerContainerName(): Promise<string | null> {
  for (const envKey of SNMP_DOCKER_CONTAINER_ENV_KEYS) {
    const explicit = process.env[envKey]?.trim();
    if (explicit) {
      return explicit;
    }
  }

  try {
    const result = await runCommand(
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
      { deadlineMs: PROBE_DEADLINE_MS, env: DOCKER_ENV },
    );
    if (result.exitCode !== 0) {
      return null;
    }
    return (
      result.stdout
        .split(/\r?\n/)
        .map((value) => value.trim())
        .find(Boolean) ?? null
    );
  } catch {
    return null;
  }
}

interface Placement {
  containerName: string | null;
  onHost: boolean;
}

const placements = new Map<string, { expires: number; placement: Promise<Placement> }>();

/**
 * Where a program runs when the server is on a host: in a container, or beside the server.
 *
 * Asked once a minute per program and never on the event loop, and shared by the calls that ask
 * meanwhile. It is not asked once for good, because a container can start after the server does.
 */
function placementOf(command: string): Promise<Placement> {
  const known = placements.get(command);
  if (known && known.expires > Date.now()) {
    return known.placement;
  }
  const placement = Promise.all([resolveDockerContainerName(), commandExists(command)]).then(
    ([containerName, onHost]) => ({ containerName, onHost }),
  );
  const entry = { expires: Date.now() + PLACEMENT_TTL_MS, placement };
  placements.set(command, entry);
  void placement.then(({ containerName, onHost }) => {
    // Nowhere to run it may be a lookup that failed, so ask again soon.
    if (!containerName && !onHost) entry.expires = Date.now() + PROBE_DEADLINE_MS;
  });
  return placement;
}

function intToIp(value: number): string {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join('.');
}

function requireInteger(name: string, value: number, low: number, high: number): void {
  if (!Number.isInteger(value) || value < low || value > high) {
    throw new Error(`${name} must be a whole number from ${low} to ${high}`);
  }
}

/** Refuses a set of options that would run with less protection than it reads as having. */
function checkSessionOptions(options: SnmpSessionOptions): void {
  if (unbracketHost(options.host) === null) {
    requireHost(options.host);
  }
  requireInteger('port', options.port, 1, 65535);
  requireInteger('timeout', options.timeout, 1000, 60_000);
  requireInteger('retries', options.retries, 0, 5);

  const { user, authProtocol, authKey, privProtocol, privKey, securityLevel } = options;
  if (options.version !== '3') {
    if (user || authProtocol || authKey || privProtocol || privKey || securityLevel) {
      throw new Error(`user, keys and securityLevel need version 3, and this session is version ${options.version}`);
    }
    return;
  }
  if (!user) {
    throw new Error('SNMPv3 needs a user');
  }
  if (Boolean(authProtocol) !== Boolean(authKey)) {
    throw new Error('SNMPv3 authentication needs both authProtocol and authKey');
  }
  if (Boolean(privProtocol) !== Boolean(privKey)) {
    throw new Error('SNMPv3 privacy needs both privProtocol and privKey');
  }
  if (privKey && !authKey) {
    throw new Error('SNMPv3 privacy needs authentication too: give authProtocol and authKey');
  }
  if (securityLevel && securityLevel !== 'noAuthNoPriv' && !authKey) {
    throw new Error(`securityLevel ${securityLevel} needs authProtocol and authKey`);
  }
  if (securityLevel === 'authPriv' && !privKey) {
    throw new Error('securityLevel authPriv needs privProtocol and privKey');
  }
}

function securityLevelOf(options: SnmpSessionOptions): SecurityLevel {
  return options.securityLevel ?? (options.privKey ? 'authPriv' : options.authKey ? 'authNoPriv' : 'noAuthNoPriv');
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
  if (options.securityLevel) {
    sessionOptions.securityLevel = options.securityLevel;
  }

  checkSessionOptions(sessionOptions);
  return sessionOptions;
}

/** The device did not answer, or refused. Any other failure is this server's own. */
class DeviceError extends Error {}

/**
 * Runs in the container ahead of the program. It reports its process id, which the program keeps,
 * and drops the container's environment except for what Net-SNMP needs.
 */
const CONTAINER_START =
  'echo "$$" >&2; exec env -i PATH="$PATH" ${HOME+"HOME=$HOME"} ${MIBS+"MIBS=$MIBS"} ${MIBDIRS+"MIBDIRS=$MIBDIRS"} "$@"';
/** How `timeout` ends: 124 from coreutils, or the program's own end by SIGTERM or SIGKILL. */
const TIMEOUT_EXIT_CODES = new Set([124, 137, 143]);
/** docker's own failures, as opposed to the program's. */
const DOCKER_FAILURE =
  /^(?:Error response from daemon|Error: No such container|Cannot connect to the Docker daemon|OCI runtime)/m;

/** Stopping the docker client leaves the program running in the container, so it is ended there. */
async function stopInContainer(containerName: string, stderr: string): Promise<void> {
  const pid = /^(\d+)\r?\n/.exec(stderr)?.[1];
  if (pid) {
    await runCommand('docker', ['exec', containerName, 'kill', pid], {
      deadlineMs: PROBE_DEADLINE_MS,
      env: DOCKER_ENV,
    }).catch(() => undefined);
  }
}

async function executeSnmpCommand(
  command: string,
  args: string[],
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<CommandExecutionResult> {
  let program = command;
  let programArgs = args;
  let limit = deadlineMs;
  let env: readonly string[] = SNMP_ENV;
  let container: string | null = null;

  if (!EXEC_DIRECTLY) {
    const { containerName, onHost } = await placementOf(command);
    if (containerName) {
      // A timer in the container ends the program even when this server is gone. The client gets a
      // little longer, to report that.
      container = containerName;
      const seconds = String(Math.ceil(deadlineMs / 1000));
      program = 'docker';
      programArgs = ['exec', containerName, 'sh', '-c', CONTAINER_START, 'sh'];
      programArgs.push('timeout', '-k', '2', seconds, command, ...args);
      limit = deadlineMs + 5000;
      env = DOCKER_ENV;
    } else if (!onHost) {
      throw new Error(
        withDetectionContext(
          `Unable to execute ${command}. Install Net-SNMP host binaries or start the Docker mcp-server container for project ${resolveComposeProjectName()}, or set MCP_OD_SNMP_DOCKER_CONTAINER explicitly.`,
        ),
      );
    }
  }

  let result;
  try {
    result = await runCommand(program, programArgs, { deadlineMs: limit, signal, env });
  } catch (error) {
    if (container) {
      await stopInContainer(container, stderrOf(error));
    }
    if (error instanceof CommandDeadlineError) {
      throw new DeviceError(error.message, { cause: error });
    }
    if ((error as NodeJS.ErrnoException).syscall) {
      throw new Error(withDetectionContext(`Process error: ${getErrorMessage(error)}`), { cause: error });
    }
    throw error;
  }
  if (container && result.truncated) {
    await stopInContainer(container, result.stderr);
  }
  if (result.exitCode !== 0 && !result.truncated) {
    const code = result.exitCode ?? 0;
    if (container && TIMEOUT_EXIT_CODES.has(code)) {
      throw new DeviceError(`${command} did not finish within ${Math.ceil(deadlineMs / 1000)} seconds`);
    }
    const stderr = container ? result.stderr.replace(/^\d+\r?\n/, '') : result.stderr;
    const message = `Command failed with code ${result.exitCode ?? 'unknown'}: ${stderr || result.stdout}`;
    if (container && (code >= 125 || DOCKER_FAILURE.test(stderr))) {
      throw new Error(withDetectionContext(message));
    }
    throw new DeviceError(message);
  }
  return { output: result.stdout.trim(), truncated: result.truncated };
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
 * 2. It would also mislabel genuinely UP ports wherever a MIB is loaded: with IF-MIB
 *    net-snmp prints `INTEGER: up(1)` and the parser hands us the string 'up(1)' — which is not '1', so a healthy interface was reported down.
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
  if (!session || Date.now() - session.lastUsed > SESSION_IDLE_MS) {
    snmpSessions.delete(sessionId);
    throw new Error(`SNMP session ${sessionId} not found`);
  }
  session.lastUsed = Date.now();
  return session;
}

/**
 * The transport is named, because Net-SNMP reads `tcp:161` as a transport and a port, and so would
 * read a host called `tcp`.
 */
function agentAddress(options: SnmpSessionOptions): string {
  const host = unbracketHost(options.host) ?? requireHost(options.host);
  return hostKind(host) === 'ipv6' ? `udp6:[${host}]:${options.port}` : `udp:${host}:${options.port}`;
}

/** Options, the end-of-options marker, the agent and the OIDs. `mibs` keeps the operator's MIB files. */
export function buildSnmpArgs(session: SnmpSessionRecord, oids: string[], mibs = false): string[] {
  const { options } = session;
  checkSessionOptions(options);
  const args = ['-v', options.version];

  if (options.version === '3') {
    const level = securityLevelOf(options);
    // Named every time: without it Net-SNMP takes the level from snmp.conf, or else sends the
    // request with neither authentication nor privacy, whatever keys it was given.
    args.push('-l', level, '-u', options.user ?? '');
    if (level !== 'noAuthNoPriv') {
      args.push('-a', (options.authProtocol ?? '').toUpperCase(), '-A', options.authKey ?? '');
    }
    if (level === 'authPriv') {
      args.push('-x', (options.privProtocol ?? '').toUpperCase(), '-X', options.privKey ?? '');
    }
  } else {
    args.push('-c', options.community);
  }

  args.push('-t', String(Math.floor(options.timeout / 1000)), '-r', String(options.retries));
  if (!mibs) {
    args.push('-m', '', '-On');
  }
  args.push('--', agentAddress(options), ...oids.map(requireOid));
  return args;
}

/**
 * Longest a request can take before Net-SNMP gives up on it, with a ceiling no caller can raise.
 * Version 3 first asks the agent for its engine id, and may have to match its clock.
 */
function requestDeadline(options: SnmpSessionOptions): number {
  const exchanges = options.version === '3' ? 3 : 1;
  return Math.min(exchanges * options.timeout * (options.retries + 1) + DEADLINE_MARGIN_MS, MAX_DEADLINE_MS);
}

/** A walk is many requests, so it gets a minute even when each of them is quick to time out. */
function walkDeadline(options: SnmpSessionOptions): number {
  return Math.max(requestDeadline(options), WALK_DEADLINE_MS);
}

/** Names become numeric OIDs through the MIB files of the machine that has the Net-SNMP programs. */
async function toNumericOids(oids: string[], signal?: AbortSignal): Promise<string[]> {
  const resolved = oids.map((oid) => numericOid(requireOid(oid)));
  const names = oids.filter((_, index) => resolved[index] === null);
  if (names.length === 0) {
    return resolved.filter((oid) => oid !== null);
  }
  const { output } = await executeSnmpCommand('snmptranslate', ['-On', '-IR', '--', ...names], 10_000, signal);
  const translated = output.split(/\r?\n/).filter((line) => line.trim());
  if (translated.length !== names.length || translated.some((line) => numericOid(line) === null)) {
    throw new Error(`Could not turn ${names.join(', ')} into numeric OIDs. Use numeric OIDs.`);
  }
  return resolved.map((oid) => oid ?? translated.shift() ?? '');
}

export function createSnmpSession(host: string, options: Partial<SnmpSessionOptions> = {}): { sessionId: string } {
  const session = openSession(host, options);
  dropIdleSessions();
  if (snmpSessions.size >= MAX_SESSIONS) {
    throw new Error(`${MAX_SESSIONS} SNMP sessions are open. Close one with mcp_od_snmp_close_session first.`);
  }
  const sessionId = crypto.randomUUID();
  snmpSessions.set(sessionId, session);
  return { sessionId };
}

/** A checked session that is not in the table, for one tool call. */
function openSession(host: string, options: Partial<SnmpSessionOptions>): SnmpSessionRecord {
  return { options: toSessionOptions({ ...options, host }), lastUsed: Date.now(), dropped: 0 };
}

export function closeSnmpSession(sessionId: string): boolean {
  return snmpSessions.delete(sessionId);
}

/**
 * Forgets every session, and the secrets in it. Runs when the plugin is deactivated, and when it is
 * activated, for a server that has no deactivation hook.
 */
export function clearSnmpSessions(): void {
  snmpSessions.clear();
}

function readAnswer(
  session: SnmpSessionRecord,
  output: string,
  within: string[] | null,
  truncated: boolean,
): SnmpItems {
  const { items, dropped } = parseVarbinds(output, within, truncated);
  session.dropped += dropped;
  return { items, truncated, dropped };
}

/** For the tools that join several answers: how many values the device sent that nobody had asked for. */
function droppedNote(session: SnmpSessionRecord): { droppedVarbinds?: number } {
  return session.dropped > 0 ? { droppedVarbinds: session.dropped } : {};
}

async function getValues(session: SnmpSessionRecord, oids: string[], signal?: AbortSignal): Promise<SnmpItems> {
  const numeric = await toNumericOids(oids, signal);
  const deadline = requestDeadline(session.options);
  const { output, truncated } = await executeSnmpCommand('snmpget', buildSnmpArgs(session, numeric), deadline, signal);
  return readAnswer(session, output, numeric, truncated);
}

async function walkValues(session: SnmpSessionRecord, oid: string, signal?: AbortSignal): Promise<SnmpItems> {
  const numeric = await toNumericOids([oid], signal);
  const deadline = walkDeadline(session.options);
  const { output, truncated } = await executeSnmpCommand('snmpwalk', buildSnmpArgs(session, numeric), deadline, signal);
  return readAnswer(session, output, numeric, truncated);
}

/** A walk without the line Net-SNMP prints for a table the device does not have. */
async function walkPresent(session: SnmpSessionRecord, oid: string, signal?: AbortSignal): Promise<SnmpItems> {
  const walk = await walkValues(session, oid, signal);
  return { ...walk, items: presentOnly(walk.items) };
}

export async function snmpGet(sessionId: string, oids: string[], signal?: AbortSignal): Promise<SnmpItems> {
  return getValues(getSession(sessionId), oids, signal);
}

export async function snmpGetNext(sessionId: string, oids: string[], signal?: AbortSignal): Promise<SnmpItems> {
  const session = getSession(sessionId);
  const numeric = await toNumericOids(oids, signal);
  const deadline = requestDeadline(session.options);
  const { output, truncated } = await executeSnmpCommand(
    'snmpgetnext',
    buildSnmpArgs(session, numeric),
    deadline,
    signal,
  );
  return readAnswer(session, output, null, truncated);
}

export async function snmpWalk(sessionId: string, oid: string, signal?: AbortSignal): Promise<SnmpItems> {
  return walkValues(getSession(sessionId), oid, signal);
}

export async function snmpTable(
  sessionId: string,
  oid: string,
  signal?: AbortSignal,
): Promise<{ table: string[]; truncated?: true }> {
  const session = getSession(sessionId);
  // snmptable lays the columns out from the MIB, so this one command keeps the MIB files.
  const { output, truncated } = await executeSnmpCommand(
    'snmptable',
    buildSnmpArgs(session, [oid], true),
    walkDeadline(session.options),
    signal,
  );
  const table = output.split('\n').filter((value) => value.trim());
  return truncated ? { table, truncated } : { table };
}

function maxDiscoveryAddresses(): number {
  const raw = process.env.MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES?.trim();
  if (!raw) {
    return DEFAULT_MAX_DISCOVERY_ADDRESSES;
  }
  const value = /^\d{1,9}$/.test(raw) ? Number(raw) : 0;
  if (value < 1 || value > HIGHEST_MAX_DISCOVERY_ADDRESSES) {
    throw new Error(
      `MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES must be a whole number from 1 to ${HIGHEST_MAX_DISCOVERY_ADDRESSES}`,
    );
  }
  return value;
}

/** The addresses to probe in an IPv4 CIDR range: network and broadcast are left out, except in /31 and /32. */
export function discoveryAddresses(targetRange: string): string[] {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(targetRange);
  const prefix = Number(match?.[2]);
  if (!match?.[1] || hostKind(match[1]) !== 'ipv4' || prefix > 32) {
    throw new Error('Invalid target range. Expected an IPv4 network such as 192.168.1.0/24');
  }
  const addressCount = 2 ** (32 - prefix);
  const limit = maxDiscoveryAddresses();
  if (addressCount > limit) {
    throw new Error(
      `${targetRange} has ${addressCount} addresses and one call covers at most ${limit}. Split it into smaller ` +
        `ranges, or raise MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES on the server (${HIGHEST_MAX_DISCOVERY_ADDRESSES} at most).`,
    );
  }
  const hostCount = prefix >= 31 ? addressCount : addressCount - 2;
  const base = match[1].split('.').reduce((total, octet) => total * 256 + Number(octet), 0);
  const network = base - (base % 2 ** (32 - prefix));
  const first = prefix >= 31 ? network : network + 1;
  return Array.from({ length: hostCount }, (_, index) => intToIp(first + index));
}

/** A failure that belongs to the whole call, as opposed to one device that did not answer. */
function rethrowWhenStopped(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new Error('The sweep was cancelled or passed its 10 minute limit, so it was stopped');
  }
}

function sweepSignal(signal: AbortSignal | undefined): AbortSignal {
  const deadline = AbortSignal.timeout(SWEEP_DEADLINE_MS);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export interface DiscoveredDevice {
  ip: string;
  sysName: string;
  sysDesc: string;
  droppedVarbinds?: number;
}

export async function snmpDiscover(
  targetRange: string,
  options: Partial<SnmpSessionOptions> = {},
  callSignal?: AbortSignal,
): Promise<DiscoveredDevice[]> {
  const signal = sweepSignal(callSignal);
  const addresses = discoveryAddresses(targetRange);
  const probeOptions: Partial<SnmpSessionOptions> = {
    ...options,
    timeout: Math.max(1000, Math.floor((options.timeout ?? 5000) / 3)),
    retries: 0,
  };
  // Once, before anything is sent: a mistake in the options is an error, not a range with no devices.
  toSessionOptions({ ...probeOptions, host: addresses[0] ?? '' });

  const found = await mapPool(addresses, POOL_SIZE, async (ip) => {
    try {
      const session = openSession(ip, probeOptions);
      const { items } = await getValues(session, ['1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.5.0'], signal);
      return {
        ip,
        sysName: valueAt(items, '.1.3.6.1.2.1.1.5.0') ?? 'Unknown',
        sysDesc: valueAt(items, '.1.3.6.1.2.1.1.1.0') ?? 'Unknown',
        ...droppedNote(session),
      };
    } catch (error) {
      rethrowWhenStopped(signal);
      // Only silence from the device means that no device is there.
      if (!(error instanceof DeviceError)) throw error;
      return null;
    }
  });
  return found.filter((device) => device !== null);
}

/** One text value, or undefined when the device has none. Longer than any real one, it is cut off. */
function valueAt(items: SnmpResponseItem[], oid: string): string | undefined {
  const item = presentOnly(items).find((candidate) => candidate.oid === oid);
  return item && textOf(item).slice(0, MAX_TEXT_LENGTH);
}

/** Counts out the size of a result, so many large answers cannot add up to one without limit. */
class ResultBudget {
  private left = MAX_RESULT_BYTES;

  take(value: unknown): boolean {
    const size = Buffer.byteLength(JSON.stringify(value));
    if (size > this.left) {
      this.left = 0;
      return false;
    }
    this.left -= size;
    return true;
  }
}

/** The rows that fit in one result. */
function fittingRows<T>(rows: T[], budget = new ResultBudget()): { rows: T[]; truncated: boolean } {
  const cut = rows.slice(0, MAX_ROWS).findIndex((row) => !budget.take(row));
  const kept = rows.slice(0, cut === -1 ? MAX_ROWS : cut);
  return { rows: kept, truncated: kept.length < rows.length };
}

const IF_TABLE = '1.3.6.1.2.1.2.2.1';

/**
 * Chosen columns of ifTable, one walk each, keyed by interface index.
 *
 * One walk per column and not one request per interface: the device says how many interfaces it has,
 * and must not thereby decide how many programs this server starts.
 */
async function readInterfaceColumns(
  session: SnmpSessionRecord,
  columns: readonly number[],
  signal?: AbortSignal,
): Promise<{
  indexes: string[];
  columns: Map<number, Map<string, SnmpResponseItem[]>>;
  columnErrors: Record<string, string>;
  truncated: boolean;
}> {
  const indexWalk = await walkPresent(session, `${IF_TABLE}.1`, signal);
  const indexes = indexWalk.items.map((item) => item.value).filter((value) => /^\d{1,10}$/.test(value));
  const columnErrors: Record<string, string> = {};
  let columnsTruncated = false;
  const read = await mapPool(columns, POOL_SIZE, async (column) => {
    const byIndex = new Map<string, SnmpResponseItem[]>();
    try {
      const walk = await walkPresent(session, `${IF_TABLE}.${column}`, signal);
      columnsTruncated ||= walk.truncated;
      for (const item of walk.items) {
        byIndex.set(item.oid.slice(item.oid.lastIndexOf('.') + 1), [item]);
      }
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      columnErrors[`${IF_TABLE}.${column}`] = getErrorMessage(error);
    }
    return [column, byIndex] as const;
  });
  return {
    indexes: indexes.slice(0, MAX_ROWS),
    columns: new Map(read),
    columnErrors,
    truncated: indexWalk.truncated || columnsTruncated || indexes.length > MAX_ROWS,
  };
}

function firstText(items: SnmpResponseItem[] | undefined): string | undefined {
  return items?.[0] && textOf(items[0]);
}

/** One field of the system group, as text or as the device wrote it. Longer than any real one, it is cut off. */
function systemText(items: SnmpResponseItem[] | undefined): string | undefined {
  return firstText(items)?.slice(0, MAX_TEXT_LENGTH);
}

function systemValue(items: SnmpResponseItem[] | undefined): string | undefined {
  return items?.[0]?.value.slice(0, MAX_TEXT_LENGTH);
}

/** One request for one or more OIDs, for the tools that read fixed numeric OIDs. */
async function readOne(session: SnmpSessionRecord, oids: string[], signal?: AbortSignal): Promise<SnmpResponseItem[]> {
  return presentOnly((await getValues(session, oids, signal)).items);
}

/** What a reader has to know about a table that is not complete. */
function sweepNotes(table: { columnErrors: Record<string, string>; truncated: boolean }): Record<string, unknown> {
  return {
    ...(Object.keys(table.columnErrors).length > 0 ? { columnErrors: table.columnErrors } : {}),
    ...(table.truncated ? { truncated: true } : {}),
  };
}

export async function snmpDeviceInventory(
  host: string,
  options: Partial<SnmpSessionOptions> = {},
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const session = openSession(host, options);

  try {
    const systemInfo = await Promise.all([
      readOne(session, ['1.3.6.1.2.1.1.1.0'], signal),
      readOne(session, ['1.3.6.1.2.1.1.2.0'], signal),
      readOne(session, ['1.3.6.1.2.1.1.3.0'], signal),
      readOne(session, ['1.3.6.1.2.1.1.4.0'], signal),
      readOne(session, ['1.3.6.1.2.1.1.5.0'], signal),
      readOne(session, ['1.3.6.1.2.1.1.6.0'], signal),
    ]);

    const inventory: Record<string, unknown> = {
      ip: host,
      system: {
        description: systemText(systemInfo[0]),
        objectID: systemValue(systemInfo[1]),
        uptime: systemValue(systemInfo[2]),
        contact: systemText(systemInfo[3]),
        name: systemText(systemInfo[4]),
        location: systemText(systemInfo[5]),
      },
      interfaces: {},
    };

    try {
      const walk = await walkPresent(session, IF_TABLE, signal);
      const interfaceMap: Record<string, InterfaceDetails> = {};
      let truncated = walk.truncated;
      for (const item of walk.items) {
        const parts = item.oid.split('.');
        const interfaceIndex = parts[parts.length - 1];
        const interfaceMetric = parts[parts.length - 2];
        if (!interfaceIndex || !interfaceMetric) {
          continue;
        }

        if (!interfaceMap[interfaceIndex] && Object.keys(interfaceMap).length >= MAX_ROWS) {
          truncated = true;
          continue;
        }

        const details = interfaceMap[interfaceIndex] ?? {};
        if (interfaceMetric === '2') {
          details.description = textOf(item);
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
      if (truncated) {
        inventory.truncated = true;
      }
    } catch (error) {
      inventory.interfaces = { error: error instanceof Error ? error.message : 'Failed to query interfaces' };
    }

    return { ...inventory, ...droppedNote(session) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Failed to inventory device' };
  }
}

export async function snmpInterfaceDiscovery(
  host: string,
  options: Partial<SnmpSessionOptions> = {},
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const session = openSession(host, options);

  try {
    const table = await readInterfaceColumns(session, [2, 3, 5, 6, 7, 8], signal);
    const interfaces: Array<Record<string, unknown>> = [];

    for (const index of table.indexes) {
      const [description = [], type = [], speed = [], mac = [], admin = [], oper = []] = [2, 3, 5, 6, 7, 8].map(
        (column) => table.columns.get(column)?.get(index) ?? [],
      );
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
        name: firstText(description),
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
    }

    const { rows, truncated } = fittingRows(interfaces);
    return {
      ip: host,
      interfaces: rows,
      ...sweepNotes({ ...table, truncated: table.truncated || truncated }),
      ...droppedNote(session),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Failed to discover interfaces' };
  }
}

export async function snmpSystemHealthCheck(
  host: string,
  options: Partial<SnmpSessionOptions> = {},
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const session = openSession(host, options);

  try {
    const healthData: Record<string, unknown> = {
      ip: host,
      system: {},
      interfaces: {},
    };

    try {
      const systemInfo = await Promise.all([
        readOne(session, ['1.3.6.1.2.1.1.1.0'], signal),
        readOne(session, ['1.3.6.1.2.1.1.3.0'], signal),
        readOne(session, ['1.3.6.1.2.1.1.5.0'], signal),
      ]);
      healthData.system = {
        description: systemText(systemInfo[0]),
        uptime: systemValue(systemInfo[1]),
        name: systemText(systemInfo[2]),
      };
    } catch (error) {
      healthData.system = { error: error instanceof Error ? error.message : 'Failed to query system health' };
    }

    try {
      const table = await readInterfaceColumns(session, [2, 8, 10, 16], signal);
      const interfaceList: Array<Record<string, unknown>> = [];
      for (const index of table.indexes) {
        const [name = [], status = [], inbound = [], outbound = []] = [2, 8, 10, 16].map(
          (column) => table.columns.get(column)?.get(index) ?? [],
        );

        // Same absence-becomes-'down' defect as snmpInterfaceDiscovery above, same OID
        // (ifOperStatus), same fix. Fixing only the discovery tool would leave the health tool
        // manufacturing a down interface out of a missing varbind one function away.
        const operStatus = decodeIfMibStatus(status, IF_OPER_STATUS_BY_CODE);
        const healthRecord: Record<string, unknown> = {
          index,
          name: firstText(name),
          status: operStatus ?? null,
          inOctets: inbound[0]?.value,
          outOctets: outbound[0]?.value,
        };
        if (operStatus === undefined) {
          healthRecord.statusUnavailable = ['status'];
        }
        interfaceList.push(healthRecord);
      }
      const { rows, truncated } = fittingRows(interfaceList);
      healthData.interfaces = { list: rows, ...sweepNotes({ ...table, truncated: table.truncated || truncated }) };
    } catch (error) {
      healthData.interfaces = { error: error instanceof Error ? error.message : 'Failed to query interface health' };
    }

    return { ...healthData, ...droppedNote(session) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Failed to query system health' };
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
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const session = openSession(host, options);

  try {
    const servicesData: Record<string, unknown> = {
      ip: host,
      services: [],
      notCollected: { ...SERVICE_DISCOVERY_NOT_COLLECTED },
    };

    try {
      const { items: processes, truncated } = await walkPresent(session, '1.3.6.1.2.1.25.4.2.1', signal);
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
          processEntry.name = textOf(entry);
        } else if (type === '4') {
          processEntry.path = textOf(entry);
        } else if (type === '5') {
          processEntry.parameters = textOf(entry);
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

      const named = Object.values(processEntries).filter((entry) => entry.name);
      const fitting = fittingRows(named);
      if (truncated || fitting.truncated) {
        servicesData.truncated = true;
      }
      servicesData.services = fitting.rows.map((entry) => ({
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

    return { ...servicesData, ...droppedNote(session) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : 'Failed to discover services' };
  }
}

export async function snmpNetworkTopologyMapper(
  networkRange: string,
  options: Partial<SnmpSessionOptions> = {},
  callSignal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const signal = sweepSignal(callSignal);
  const devices = await snmpDiscover(networkRange, options, signal);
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
  const budget = new ResultBudget();
  topology.nodes = await mapPool(devices, POOL_SIZE, async ({ ip = '', sysName }) => {
    try {
      const session = openSession(ip, options);
      const { items: system } = await getValues(
        session,
        ['1.3.6.1.2.1.1.5.0', '1.3.6.1.2.1.1.1.0', '1.3.6.1.2.1.1.6.0'],
        signal,
      );
      const { items: interfaceTable, truncated } = await walkPresent(session, IF_TABLE, signal);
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
          details.name = textOf(entry);
        }
        if (interfaceProperty === '6') {
          details.mac = entry.value;
        }
        interfaces[interfaceIndex] = details;
      }

      const { rows, truncated: cut } = fittingRows(
        Object.values(interfaces).filter((entry) => entry.name),
        budget,
      );
      return {
        ip,
        name: valueAt(system, '.1.3.6.1.2.1.1.5.0'),
        description: valueAt(system, '.1.3.6.1.2.1.1.1.0'),
        location: valueAt(system, '.1.3.6.1.2.1.1.6.0'),
        interfaces: rows,
        ...(truncated || cut ? { truncated: true } : {}),
        ...droppedNote(session),
      };
    } catch (error) {
      rethrowWhenStopped(signal);
      if (!(error instanceof DeviceError)) throw error;
      // It answered a moment ago, so it is there; what is missing is said and not left out.
      return {
        ip,
        name: sysName,
        notCollected: { interfaces: `not retrieved: ${error.message.slice(0, MAX_TEXT_LENGTH)}` },
      };
    }
  });

  return topology;
}

function dropIdleSessions(): void {
  const now = Date.now();
  for (const [sessionId, session] of snmpSessions.entries()) {
    if (now - session.lastUsed > SESSION_IDLE_MS) {
      snmpSessions.delete(sessionId);
    }
  }
}

const sessionCleanupTimer = setInterval(dropIdleSessions, 60 * 1000);

sessionCleanupTimer.unref();
