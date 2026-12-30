/**
 * THE HOST SIDE OF THE SANDBOX: spawn, proxy, and the crash contract.
 *
 * docs/PLUGIN_SANDBOX_DESIGN.md §4 and §5. This module owns the child process, holds the MCP client
 * connected to it, and turns what the child ADVERTISES into what the host can REPLAY.
 *
 * WHAT §5 CLAIMS, AND WHAT THIS FILE HAD TO DO ABOUT IT. Today a plugin is captured once and
 * replayed onto every session's `McpServer`, because the SDK refuses to bind one server to many
 * transports. §5's load-bearing claim is that this survives a process boundary untouched: the host
 * stores `{name, config}` as plain data and SYNTHESIZES the handler, so `CapturedRegistrations`
 * keeps its shape and `applyCapturedRegistrations` does not change. Built and measured, the claim
 * holds — `sandboxCaptured()` below returns exactly the structure the in-process loader returns, the
 * host loader applies it with no sandbox-specific branch, and testing/test_sandbox_supervisor.js
 * drives a real client through it. Two things about the shape of a handler had to be discovered
 * rather than assumed, and both are recorded at the closures below: the SDK calls a handler with
 * `(args, extra)` or `(extra)` depending on whether an input schema is registered, and a proxied
 * handler must read the connection from the supervisor at CALL time rather than closing over it, or
 * a restart would leave every replayed session pointed at a dead pipe.
 *
 * WHAT IT DELIBERATELY DOES NOT DO:
 *
 *   NO RE-CLASSIFICATION (§3.4). The child converts a runtime refusal into a structured `denied`
 *     result while `err.code` is still a live property. What arrives here is an ordinary MCP result.
 *     The host does not classify again — but note that `applyCapturedRegistrations` still wraps
 *     these handlers, and that is correct: the wrapper's OTHER half logs failed calls, and the child
 *     cannot write to the host's log.
 *   NO CHILD-SIDE GATE (§6). Per-capability disable and deactivate are the HOST's. The primary
 *     control is still `plugin-manager` disabling the registration on every live session server;
 *     what this file adds is the backstop on the proxy path, so a capability the operator withheld
 *     is never forwarded even when some server could not disable its own registration. The child is
 *     never told, goes on holding the plugin, and would go on serving the call — that asymmetry is
 *     the point, because a gate the child enforced would be enforced by the thing being contained.
 *   NO RETRY, AND NO AUTOMATIC RESPAWN (§3.5). Both are the same decision seen twice: a tool that
 *     had already executed a side effect before the crash would execute it twice, and the host
 *     cannot know whether it had. A restart is something a caller asks for, and it is never
 *     something that happens quietly underneath a call that is still in flight.
 */

import type { Stream } from 'stream';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ErrorCode,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { DEACTIVATION_HOOK_TIMEOUT_MS } from '../plugins/deactivation-hook';
import type { CapturedRegistrations } from '../plugins/plugin-loader';
import { logText } from '../utils/log-text';
import { createLogger, type Logger } from '../utils/logger';
import {
  SandboxAdvertisementError,
  assertAdvertisementAllowed,
  type SandboxCapabilityPolicy,
} from './advertisement-policy';
import { computeSharedTierGrants, selectChildEnv, type SandboxGrantSet } from './grants';
import {
  SANDBOX_HANDSHAKE_TIMEOUT_MS,
  SANDBOX_MAX_MESSAGE_BYTES,
  SANDBOX_MAX_RESULT_BYTES,
  jsonExceeds,
} from './limits';
import { registerSandboxChild } from './loopback-guard';
import {
  SANDBOX_ACTIVATE_METHOD,
  SANDBOX_CAPABILITY_WITHHELD_CODE,
  SANDBOX_CHILD_FIELD,
  SANDBOX_DEACTIVATE_METHOD,
  SANDBOX_MESSAGE_TOO_LARGE_CODE,
  SANDBOX_OUTCOME_UNKNOWN_CODE,
  SANDBOX_RESULT_TOO_LARGE_CODE,
  SandboxActivateResultSchema,
  SandboxDeactivateResultSchema,
  buildSandboxCapabilityWithheldResult,
  buildSandboxOutcomeUnknownResult,
  buildSandboxResultTooLargeResult,
  sandboxCapabilityWithheldMessage,
  sandboxResultTooLargeMessage,
  type SandboxActivateResult,
  type SandboxCapabilityAdvertisement,
  type SandboxCapabilityKind,
  type SandboxDeactivateResult,
  type SandboxHostStop,
  type SandboxWithholdReason,
} from './protocol';
import { jsonSchemaToZodShape } from './schema-bridge';
import { StderrRelay } from './stderr-relay';

const DEFAULT_SANDBOX_NAME = 'shared';
const DEFAULT_REQUEST_TIMEOUT_MS = 60000;

/**
 * The non-tool form of the crash contract.
 *
 * A tool call reports an interrupted outcome as a RESULT, because MCP tool errors are results — see
 * `buildSandboxOutcomeUnknownResult`, which is in the shared contract precisely so the host cannot
 * invent a second shape. `resources/read` and `prompts/get` have no such channel: their only way to
 * fail is to throw. This carries the SAME machine-readable code so the two paths stay tellable
 * apart from a denial and from an ordinary failure by the same test.
 */
export class SandboxOutcomeUnknownError extends Error {
  readonly code = SANDBOX_OUTCOME_UNKNOWN_CODE;
  readonly outcome = 'unknown' as const;

  constructor(
    readonly sandbox: string,
    readonly operation: string,
  ) {
    super(
      `Sandbox '${sandbox}' exited while '${operation}' was in flight. ` +
        `The outcome of this call is UNKNOWN: it may have completed, and it has NOT been retried.`,
    );
    this.name = 'SandboxOutcomeUnknownError';
  }
}

/**
 * The non-tool form of a HOST-SIDE refusal (§6).
 *
 * Same argument as `SandboxOutcomeUnknownError`: `resources/read` and `prompts/get` have no result
 * channel to report a failure through, so the refusal has to throw. It carries the same code the
 * tool-shaped result carries, so one test can tell a withheld capability from a denial, from a
 * crash, and from an ordinary failure on all three paths.
 */
export class SandboxCapabilityWithheldError extends Error {
  readonly code = SANDBOX_CAPABILITY_WITHHELD_CODE;
  readonly outcome = 'refused' as const;

  constructor(
    readonly sandbox: string,
    readonly pluginId: string,
    readonly kind: SandboxCapabilityKind,
    readonly name: string,
    readonly reason: SandboxWithholdReason,
  ) {
    super(sandboxCapabilityWithheldMessage({ sandbox, pluginId, kind, name, reason }));
    this.name = 'SandboxCapabilityWithheldError';
  }
}

/** The host killed the child, and this says why. Raised for an activation that was waiting on it. */
export class SandboxStoppedByHostError extends Error {
  readonly code: string;

  constructor(
    readonly sandbox: string,
    cause: SandboxHostStop,
  ) {
    super(`The host stopped sandbox '${sandbox}': ${cause.message}`);
    this.code = cause.code;
    this.name = 'SandboxStoppedByHostError';
  }
}

/** The non-tool form of `buildSandboxResultTooLargeResult`: resources and prompts can only throw. */
export class SandboxResultTooLargeError extends Error {
  readonly code = SANDBOX_RESULT_TOO_LARGE_CODE;
  readonly outcome = 'completed' as const;

  constructor(sandbox: string, operation: string) {
    super(sandboxResultTooLargeMessage(sandbox, operation, SANDBOX_MAX_RESULT_BYTES));
    this.name = 'SandboxResultTooLargeError';
  }
}

/**
 * The child answered an administrative request with an error, whose text is the child's own.
 *
 * It ends up in the log, on the plugin's row and in the audit trail, so it says where it came from:
 * the host did not check it, and must not appear to have written it.
 */
export class SandboxChildReportedError extends Error {
  readonly code = 'ERR_SANDBOX_CHILD_REPORTED';

  constructor(reported: unknown) {
    super(`Reported by the sandbox child: ${logText(reported instanceof Error ? reported.message : reported)}`);
    this.name = 'SandboxChildReportedError';
  }
}

/** How many schema-conversion notes one activation logs before the rest are only counted. */
const SCHEMA_NOTES_LOGGED = 20;
/** How many of the child's removal failures one deactivation logs. */
const REMOVAL_FAILURES_LOGGED = 20;

/** How long a failed spawn waits for the child's stderr to drain before composing its message. */
const STARTUP_STDERR_SETTLE_MS = 200;

/**
 * How long `stop()` will hold the host's event loop open while it waits for the child to go.
 *
 * The SDK's own close ladder is up to four seconds (stdin.end → race 2 s → SIGTERM → race 2 s →
 * SIGKILL), so this is that plus a margin. See the comment in `stop()` for why it exists at all.
 */
const SANDBOX_CLOSE_KEEPALIVE_MS = 5000;

/** The child ends its wait for a deactivation hook itself, and gets a second more to report it. */
const HOOK_ANSWER_TIMEOUT_MS = DEACTIVATION_HOOK_TIMEOUT_MS + 1000;

/**
 * THE CHILD COULD NOT START, AND THIS SAYS WHY IN THE HOST'S OWN WORDS.
 *
 * WHAT USED TO HAPPEN, MEASURED. `forwardChildStderr` was attached AFTER `client.connect()`
 * resolved, so a child that died during the handshake had its stderr — the only diagnostic that
 * exists for it — piped into a stream nobody was reading. What reached the operator was the SDK's
 * own `McpError: MCP error -32000: Connection closed` and an SDK-internal stack, naming neither the
 * sandbox, nor `MCPOD_SANDBOX_TIER`, nor the file that was missing. Two ordinary triggers were
 * reproduced against the real binary: a partial build with `dist-ts/src/sandbox/child-host.js`
 * absent, and a `node_modules` reached through a symlink chain. In both the child had already
 * printed the real cause — `Cannot find module …/child-host.js`, or `Error: Access to this API has
 * been restricted. Use --allow-fs-read to manage permissions.` — and in both it was discarded.
 *
 * Now that the shipped default ROUTES, an unstartable child is not a degraded server: it is a
 * server that exits 1. So this carries the child's own last words, names the sandbox and the entry
 * it tried, and tells the operator the one environment variable that turns routing off. That escape
 * hatch is named DELIBERATELY, even though it disables a security boundary: an operator who cannot
 * boot will find a way to boot, and the supported way is better than the ways they would otherwise
 * find.
 */
export class SandboxStartupError extends Error {
  readonly code = 'ERR_SANDBOX_STARTUP_FAILED';

  constructor(
    readonly sandbox: string,
    readonly childEntry: string,
    readonly childStderr: readonly string[],
    readonly cause: unknown,
  ) {
    const underlying = cause instanceof Error ? cause.message : String(cause);
    const tail =
      childStderr.length > 0
        ? childStderr.map((line) => `    ${line}`).join('\n')
        : '    (the child wrote nothing to stderr before it went away)';
    super(
      [
        `The '${sandbox}' plugin sandbox child could not start, so the plugins it runs are not served.`,
        `  child entry: ${childEntry}`,
        `  underlying:  ${underlying}`,
        '  the child said:',
        tail,
        '  Set MCPOD_SANDBOX_TIER=off to run every plugin in the host process as before; that',
        '  disables the sandbox boundary, so treat it as a way to get booted, not a fix.',
      ].join('\n'),
    );
    this.name = 'SandboxStartupError';
  }
}

export interface SandboxSupervisorOptions {
  /** Which sandbox this is, for an operator staring at more than one. */
  name?: string;
  /**
   * Deployment root. Grants and the child entry point resolve against it.
   *
   * Required for the reason `ComputeGrantsOptions.repoRoot` is: the sandbox must be granted the same
   * tree the plugin loader is resolving bundle roots in, and two independent working-directory reads
   * agree only by coincidence.
   */
  repoRoot: string;
  /** The compiled child. Defaults to the sandbox host in this build. */
  childEntry?: string;
  /**
   * How the grant set is computed, called again on every staleness check.
   *
   * A FUNCTION, not a value, because §4.2's restart trigger is "recompute and compare": a fixed
   * grant set could not notice that OPENAPI_BRIDGE_CONFIG had moved.
   */
  computeGrants?: () => SandboxGrantSet;
  /**
   * Called when a running child exits that nobody stopped. `idle` says that no request was waiting for
   * it and that this host did not end it for breaking a limit.
   */
  onUnexpectedExit?: (exit: { idle: boolean }) => void;
  /**
   * The environment the child's is FILTERED FROM. A source, NOT the child's environment.
   *
   * NAMED `envSource` AND NOT `env`, WHICH IS THE POINT OF THE NAME. It was `env` and it meant what
   * every other spawn API in Node means by that word: this object, verbatim, is what the child
   * gets. It no longer does. What the child gets is
   * `selectChildEnv(envSource, grants.envAllowlist)` — the names grants.ts decided on and nothing
   * else — so a caller passing `{ X: 'v' }` under the old name would have silently got a child with
   * no `X` at all, hours from anything that reported it. The rename makes that a compile error at
   * the call site instead. A caller that needs a name of its OWN to cross adds it to `envAllowlist`
   * below; the two together are the only way through.
   *
   * Defaults to the host's. See `SANDBOX_ENV_ALLOWLIST` and `SHARED_TIER_PLUGIN_ENV_READS` for
   * where the names come from, and for the six the SDK transport puts in underneath whatever
   * anyone here decides.
   *
   * THIS USED TO BE THE CHILD'S ENVIRONMENT VERBATIM, and that was the widest grant in the sandbox.
   * `--permission` constrains the filesystem and says nothing about `process.env`, so the host's
   * WHOLE environment reached a routed cell — every name the server process carried, and
   * `MCP_CREDS_KEY`, the credential master key, among them. How many names that is depends on the
   * host, so it is re-measured by testing/test_sandbox_child_env.js rather than quoted here as
   * though it were a property of the design. The shared tier is one heap with no co-tenant
   * isolation, so that was every routed plugin able to decrypt every stored credential with no
   * filesystem access at all.
   */
  envSource?: NodeJS.ProcessEnv;
  /**
   * Extra environment variable names, allowed on top of the computed set.
   *
   * The environment's answer to `extraNodeArgs`, and named separately for the same reason: a test
   * whose fixture is handed a path through the environment needs that name to cross, and a widening
   * that arrives through the same field as the computed allowlist could never be told apart from
   * it. testing/test_sandbox_escape_containment.js is the caller — its decoy and co-tenant fixtures
   * are pointed at their targets this way. Production passes nothing.
   */
  envAllowlist?: readonly string[];
  requestTimeoutMs?: number;
  logger?: Logger;
  /** The node binary. */
  execPath?: string;
  /**
   * Extra flags, appended after the computed grant set.
   *
   * For tests that need the child to be able to do something production never grants it. Kept as an
   * explicit, named option so such a grant can never be mistaken for part of the computed set.
   */
  extraNodeArgs?: readonly string[];
}

interface ActivePlugin {
  rootDir: string;
  /** Kept so that a restart holds the plugin to what it was admitted under. */
  policy: SandboxCapabilityPolicy | undefined;
  capabilities: SandboxCapabilityAdvertisement;
  /** The child says the plugin has a deactivation hook. */
  deactivationHook: boolean;
}

export interface SandboxRestartResult {
  restarted: boolean;
  previousFingerprint: string | null;
  fingerprint: string;
  reactivated: string[];
  failed: Array<{ pluginId: string; reason: string }>;
  /** Plugins whose advertised capability names differ from before the restart. */
  capabilitiesChanged: string[];
}

/**
 * How many raw `list_changed` notifications the child has sent, per kind, since this host started.
 *
 * A COUNTER OF THINGS DELIBERATELY NOT FORWARDED. It exists so "the host never relays the child's
 * capability announcements" is a property a test can watch move rather than an absence it can only
 * fail to observe. Monotonic across restarts: the sinks are reinstalled on every spawn but the
 * tally belongs to the supervisor, so a restart that re-activated everything shows up as a jump
 * rather than as a reset to zero.
 */
export interface SandboxChildListChangedCounts {
  tools: number;
  resources: number;
  prompts: number;
}

function namesOf(capabilities: SandboxCapabilityAdvertisement): string {
  return JSON.stringify({
    tools: capabilities.tools.map((tool) => tool.name).sort(),
    resources: capabilities.resources.map((resource) => resource.name).sort(),
    prompts: capabilities.prompts.map((prompt) => prompt.name).sort(),
  });
}

/**
 * The gate's key.
 *
 * NUL-joined rather than colon-joined because a plugin id and a capability name are both operator
 * text: `a:b` + `c` and `a` + `b:c` are different capabilities that a colon would collapse into one
 * key, and the collapse would show up as the wrong tool being disabled.
 */
function gateKey(pluginId: string, kind: SandboxCapabilityKind, name: string): string {
  return `${pluginId}\u0000${kind}\u0000${name}`;
}

/** The abort signal in the request context the SDK gives a handler. */
function signalOf(extra: unknown): AbortSignal | undefined {
  const signal = (extra as { signal?: unknown } | undefined)?.signal;
  return signal instanceof AbortSignal ? signal : undefined;
}

/** The SDK client's own time-out, as opposed to an error the child sent. */
function isRequestTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === (ErrorCode.RequestTimeout as number) &&
    /^(MCP error -?\d+: )?Request timed out$/.test(error.message)
  );
}

function isConnectionClosed(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === (ErrorCode.ConnectionClosed as number)
  );
}

export class SandboxSupervisor {
  readonly name: string;

  private readonly childEntry: string;
  private readonly execPath: string;
  private readonly envSource: NodeJS.ProcessEnv;
  private readonly extraEnvAllowlist: readonly string[];
  /**
   * The names this host PUT in the child's environment on the last spawn.
   *
   * The cheap half of the narrowing: a string-level answer to "what did we hand it", which is what
   * says WHICH name leaked when the in-cell probe in testing/test_sandbox_child_env.js goes red. It
   * is not the whole answer and must not be read as one — the SDK transport adds six names of its
   * own underneath, so a name absent here can still be present in the child, and only a probe
   * inside the cell can tell you what is really there.
   */
  private childEnvNames: string[] = [];
  private readonly requestTimeoutMs: number;
  private readonly logger: Logger;
  private readonly extraNodeArgs: readonly string[];
  private readonly computeGrants: () => SandboxGrantSet;

  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  /**
   * The transport of a spawn that has not finished connecting yet.
   *
   * Exists so the child is not invisible during the one window where it is most likely to die:
   * `transport` is assigned only after `connect()` resolves, and a start that fails never assigns
   * it at all — which is why `get stderr()` used to return null for exactly the failure it was
   * there to diagnose.
   */
  private startingTransport: StdioClientTransport | null = null;
  /** Holds the last few lines the child wrote, so a failed start can quote them. */
  private stderrRelay: StderrRelay | null = null;
  /** Why the host killed the current child, if it did. Cleared by the next spawn. */
  private hostStop: SandboxHostStop | null = null;
  /** Whether the child's stderr has already ended. See settleStartupStderr for why this exists. */
  private stderrEnded = false;
  private grantSet: SandboxGrantSet | null = null;
  private active = new Map<string, ActivePlugin>();
  /**
   * The capabilities the operator has switched OFF, as `pluginId\0kind\0name`.
   *
   * NOT CLEARED BY A RESTART OR BY DEACTIVATE, and that is the whole of §6's replay problem seen a
   * second time. A restart re-issues `sandbox/activate` and the child comes back serving everything
   * it served before; a gate that lived on the child, or that was rebuilt from the child's
   * advertisement, would silently re-enable a tool an operator had turned off. This set is the
   * host's own memory, so the sandbox cannot be the reason a disabled capability comes back.
   *
   * The database remains the authority when the plugin manager is wired to this (§6): the manager
   * re-asserts every gate at activation, and this set is the fail-closed copy the proxy consults on
   * the call path, where reading the database per call is not an option.
   */
  private readonly disabled = new Set<string>();
  /**
   * The child's own `list_changed` notifications, counted and dropped. See §3.6 and
   * `installChildNotificationSinks`.
   */
  private readonly childListChangedDropped: SandboxChildListChangedCounts = { tools: 0, resources: 0, prompts: 0 };
  private alive = false;
  /** Requests to the child whose callers are still waiting. */
  private pendingRequests = 0;
  private readonly onUnexpectedExit: SandboxSupervisorOptions['onUnexpectedExit'];
  /**
   * Whether the child's handles were successfully unreffed. See detachChildFromEventLoop.
   *
   * Recorded rather than assumed because the mechanism reaches through the SDK transport for
   * handles it does not expose. If the SDK's shape moves, this reads false and the warning says so.
   */
  private detached = false;
  /**
   * Bumped on every spawn.
   *
   * A call that started before a restart and lands after it must not be mistaken for a call on the
   * current child. Comparing generations is how a proxy closure knows the connection it issued
   * against is not the connection that answered.
   */
  private generation = 0;

  constructor(options: SandboxSupervisorOptions) {
    const repoRoot = options.repoRoot;
    this.name = options.name ?? DEFAULT_SANDBOX_NAME;
    this.childEntry = options.childEntry ?? `${repoRoot}/dist-ts/src/sandbox/child-host.js`;
    this.execPath = options.execPath ?? process.execPath;
    this.envSource = options.envSource ?? process.env;
    this.extraEnvAllowlist = options.envAllowlist ?? [];
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.logger = options.logger ?? createLogger('SANDBOX');
    this.extraNodeArgs = options.extraNodeArgs ?? [];
    this.onUnexpectedExit = options.onUnexpectedExit;
    this.computeGrants = options.computeGrants ?? (() => computeSharedTierGrants({ repoRoot }));
  }

  get running(): boolean {
    return this.alive;
  }

  get pid(): number | null {
    return this.transport?.pid ?? null;
  }

  /** Whether this child's handles are unreffed, i.e. cannot hold the host's event loop open. */
  get detachedFromEventLoop(): boolean {
    return this.detached;
  }

  /** The grant set this child was spawned with — not a fresh computation. */
  get grants(): SandboxGrantSet | null {
    return this.grantSet;
  }

  /** The environment names this host handed the last child. See the field for what it omits. */
  get childEnvironmentNames(): readonly string[] {
    return this.childEnvNames;
  }

  /** The child's stderr, which is where plugin output goes (see child-host's isolateProtocolChannel). */
  get stderr(): Stream | null {
    return this.transport?.stderr ?? this.startingTransport?.stderr ?? null;
  }

  /** The last lines the child wrote to stderr, newest last. Survives a start that failed. */
  get recentStderr(): readonly string[] {
    return this.stderrRelay?.tail ?? [];
  }

  get activePluginIds(): string[] {
    return [...this.active.keys()];
  }

  /**
   * Spawn the child under `--permission` with the union grant, computed FIRST.
   *
   * The order is the whole of §4.2: Node cannot widen a running process's permissions, so every
   * path the sandbox will ever read has to be decided before this line.
   */
  async start(): Promise<void> {
    if (this.alive) {
      return;
    }
    const grants = this.computeGrants();
    if (grants.missingPlugins.length > 0) {
      // Not fatal — a deployment may legitimately ship a subset — but the tier is then smaller than
      // the design was sized on, and nobody finds that out unless something says it.
      this.logger.warn('Shared-tier plugins have no bundle on disk and were left out of the grant set', {
        missing: grants.missingPlugins,
      });
    }

    // COMPUTED HERE AND NOT IN THE CONSTRUCTOR, for the reason the grant set is: the allowlist is
    // part of what `computeGrants()` returns, so a restart provoked by a changed bridge config
    // picks up the environment names that config now points at. A value captured once at
    // construction would leave the new child on the old allowlist.
    const childEnv = selectChildEnv(this.envSource, [...grants.envAllowlist, ...this.extraEnvAllowlist]);
    this.childEnvNames = Object.keys(childEnv).sort();

    const transport = new StdioClientTransport({
      command: this.execPath,
      args: [...grants.nodeArgs, ...this.extraNodeArgs, this.childEntry],
      // NOT `process.env`, and NOT `this.envSource` either — see SandboxSupervisorOptions.envSource
      // for what that used to cost. The transport spreads its six-name default UNDERNEATH this, so
      // what the child receives is this object plus HOME/LOGNAME/PATH/SHELL/TERM/USER whatever is
      // decided here; grants.ts records that floor rather than pretending it is not there.
      env: childEnv as Record<string, string>,
      // The child takes stdout away from plugins and gives it to the transport, so everything a
      // plugin prints arrives here. Piped rather than inherited so the host can label it.
      stderr: 'pipe',
      maxBufferSize: SANDBOX_MAX_MESSAGE_BYTES,
    });
    const client = new Client({ name: `mcp-open-discovery-host/${this.name}`, version: '1' }, { capabilities: {} });

    this.generation += 1;
    const generation = this.generation;
    this.hostStop = null;
    client.onerror = (error) => {
      // The only error the transport itself acts on: it stops reading and starts to close. Closing is
      // polite and takes seconds, so the child is killed here instead.
      if (generation === this.generation && error.message.startsWith('ReadBuffer exceeded maximum size')) {
        this.killChild(transport, {
          code: SANDBOX_MESSAGE_TOO_LARGE_CODE,
          message: `it sent a message larger than ${SANDBOX_MAX_MESSAGE_BYTES} bytes.`,
        });
      }
    };
    client.onclose = () => {
      // Called by the SDK BEFORE it rejects the pending response handlers, which is what lets a
      // proxy closure tell "the child died under me" from "the tool returned an error".
      if (generation === this.generation) {
        this.alive = false;
        this.logger.error('Sandbox child exited; in-flight calls report an UNKNOWN outcome and are NOT retried', {
          sandbox: this.name,
          activePlugins: this.activePluginIds,
        });
        // Only for a child that had started and that nobody asked to stop: `stop()` drops the client
        // before it closes it, and a start that fails has not set it yet.
        if (this.client === client) {
          this.onUnexpectedExit?.({ idle: this.pendingRequests === 0 && !this.hostStop });
        }
      }
    };

    // STDERR IS ATTACHED BEFORE `connect`, AND THE ORDERING IS THE WHOLE POINT — see
    // SandboxStartupError for what the old ordering cost. This is safe because
    // `StdioClientTransport` (SDK 1.30) constructs its PassThrough in its CONSTRUCTOR when
    // `stderr: 'pipe'` is asked for, and its own doc says so: "a PassThrough stream is returned
    // _immediately_, allowing callers to attach listeners before the start method is invoked. This
    // prevents loss of any early error output emitted by the child process." If a future SDK
    // withdraws that, `transport.stderr` is null here, nothing is attached, and the
    // post-connect attach below is still there to pick it up — the diagnosis degrades, the boot
    // does not.
    this.startingTransport = transport;
    this.stderrRelay = null;
    this.stderrEnded = false;
    const attachedEarly = this.forwardChildStderr(transport);

    try {
      await client.connect(transport, { timeout: Math.min(SANDBOX_HANDSHAKE_TIMEOUT_MS, this.requestTimeoutMs) });
    } catch (error) {
      // The child's stderr and the SDK's rejection race: the rejection comes from the process
      // 'close' event, and Node emits 'close' after the stdio streams have closed, so the lines are
      // normally already here. Normally is not always, and a bounded wait costs nothing on a path
      // that is about to abort the boot anyway.
      await this.settleStartupStderr();
      this.startingTransport = null;
      throw new SandboxStartupError(this.name, this.childEntry, this.recentStderr, error);
    }
    this.startingTransport = null;
    // Before `alive`, and therefore before anything can ask the child to load a plugin — which is
    // the only thing that makes it emit these. See installChildNotificationSinks.
    this.installChildNotificationSinks(client);
    this.client = client;
    this.transport = transport;
    this.grantSet = grants;
    this.alive = true;
    // Before the first activation, which is what runs plugin code in this child.
    if (transport.pid !== null) {
      registerSandboxChild(transport.pid);
    }

    this.detachChildFromEventLoop(transport);
    if (!attachedEarly) {
      this.forwardChildStderr(transport);
    }
    this.logger.info('Sandbox started', {
      sandbox: this.name,
      pid: transport.pid,
      grants: grants.readPaths.length,
      fingerprint: grants.fingerprint.slice(0, 12),
    });
  }

  /** End a child that broke a limit, and remember why for the calls that were waiting on it. */
  private killChild(transport: StdioClientTransport, reason: SandboxHostStop): void {
    this.hostStop = reason;
    this.alive = false;
    const pid = transport.pid;
    this.logger.error(`Killing the sandbox child: ${reason.message}`, { sandbox: this.name, pid, code: reason.code });
    if (pid !== null) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It left on its own in between.
      }
    }
  }

  /**
   * COUNT THE CHILD'S `list_changed` NOTIFICATIONS, AND FORWARD NONE OF THEM (§3.6).
   *
   * WHY THIS IS A SECURITY BOUNDARY AND NOT PLUMBING. What a host advertises is the host's own
   * business. The child re-announces its capability lists as a matter of course — `child-host.ts`
   * registers each capability on its own `McpServer`, and the SDK emits one notification per
   * `registerTool`/`registerResource`/`registerPrompt`, so a twenty-tool plugin sends twenty during
   * a single `sandbox/activate`. Relaying any of them would hand the CONTAINED process a channel
   * for telling every connected client that a capability list has changed — including a list the
   * operator's gate has deliberately narrowed. The host reconciles instead: it decides what the set
   * now is, applies its own gate, and emits its OWN notification. See
   * `plugin-manager.reconcileAfterSandboxRestart`.
   *
   * WHY EXPLICIT HANDLERS RATHER THAN LETTING THEM FALL ON THE FLOOR. Without a handler the SDK
   * drops an unknown notification silently, which looks identical to this — until somebody wires
   * progress. `Protocol` routes to `fallbackNotificationHandler` FIRST for any method with no
   * specific handler, so a single line added elsewhere for `notifications/progress` would silently
   * opt this connection into receiving list-changed as well, and whoever wrote it would have no
   * reason to think they had touched §3.6 at all. Three explicit handlers make the drop a decision
   * that is written down, and make the count something a suite can watch move while no session
   * sees anything.
   *
   * NEVER SET `fallbackNotificationHandler` ON THIS CLIENT. Progress plumbing (§3.6's second half)
   * is a NAMED NON-GOAL, and when it is built the only admissible mechanism is a
   * `notifications/progress`-specific `setNotificationHandler`. Reaching for the fallback is exactly
   * how the paragraph above comes true.
   */
  private installChildNotificationSinks(client: Client): void {
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      this.childListChangedDropped.tools += 1;
    });
    client.setNotificationHandler(ResourceListChangedNotificationSchema, () => {
      this.childListChangedDropped.resources += 1;
    });
    client.setNotificationHandler(PromptListChangedNotificationSchema, () => {
      this.childListChangedDropped.prompts += 1;
    });
  }

  /**
   * How many child `list_changed` notifications have been counted and dropped, per kind.
   *
   * A snapshot, so a caller cannot hold a live reference to the supervisor's own tally.
   */
  get childListChangedCounts(): SandboxChildListChangedCounts {
    return { ...this.childListChangedDropped };
  }

  /**
   * THE CONTAINED CHILD MUST NOT BE ABLE TO HOLD ITS HOST ALIVE.
   *
   * MEASURED, and this is the whole reason the method exists. A spawned child contributes four
   * ref'd libuv handles to the host — the ChildProcess plus its three stdio sockets — and a ref'd
   * handle keeps the event loop running. So a host that has finished all of its own work does not
   * exit: `node -e "spawn the sandbox and return"` sits forever, and so does any embedder that
   * forgot to call the shutdown path. That turns a clean `exit 0` into a hang, and `main.ts`'s
   * `process.exitCode = 1` into a hang as well. Unreffing all four drops the host's active handle
   * count to zero and it exits normally.
   *
   * THIS IS A CONTAINMENT PROPERTY, not a convenience. Everything else in this file is about the
   * host not trusting the child: no retry, no automatic respawn, no child-side gate. "The child
   * cannot decide how long the host lives" belongs on that list. Reaping is still the shutdown
   * path's job — this only removes the child's veto over an exit the host has already decided on.
   *
   * IT DOES NOT MAKE A CALL IN FLIGHT UNSAFE, and that was the hazard worth measuring. An MCP
   * request holds a ref'd `setTimeout` of its own for the request timeout, so the loop stays alive
   * for exactly as long as the host is waiting on the child. Measured with all four handles
   * unreffed and NOTHING else on the loop: `sandbox/activate`, `tools/list` and a real proxied tool
   * call all completed, and the host exited 0 afterwards. What the host no longer waits for is an
   * UNSOLICITED message — which is consistent with §3.6, where every notification the child sends
   * is counted and dropped.
   *
   * AND IT LEAVES NO ORPHAN. The host exiting closes the pipe; the child's own transport sees EOF
   * and `child-host.ts` exits 0 on `transport.onclose`. Measured: killing a host with a live child
   * left no `child-host` process behind.
   *
   * REACHING THROUGH THE TRANSPORT. `StdioClientTransport` exposes `pid` and `stderr` but not the
   * ChildProcess, and `pid` alone cannot unref anything. So this reads the SDK's private field —
   * narrowly, defensively, and ONCE. If the SDK's shape moves, `detached` stays false and the
   * warning below names what to fix, rather than the hang coming back with no explanation.
   */
  private detachChildFromEventLoop(transport: StdioClientTransport): void {
    const child = (
      transport as unknown as { _process?: { unref?: () => void; stdin?: unknown; stdout?: unknown; stderr?: unknown } }
    )._process;
    if (!child || typeof child.unref !== 'function') {
      this.logger.warn('Could not unref the sandbox child; a host with no other work will not exit while it lives', {
        sandbox: this.name,
        reason: 'StdioClientTransport no longer exposes the child process as _process',
      });
      this.detached = false;
      return;
    }
    child.unref();
    // The three stdio sockets are separately ref'd handles; unreffing the process alone is not
    // enough, and stopping at it is how this silently half-works.
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      const candidate = stream as { unref?: () => void } | null | undefined;
      if (candidate && typeof candidate.unref === 'function') {
        candidate.unref();
      }
    }
    this.detached = true;
  }

  /**
   * Plugin output, relabelled onto the host's log.
   *
   * §3.4's other half: the child cannot write to the host's log, and a plugin that printed a
   * diagnostic in-process would otherwise print it into a pipe nobody reads. StderrRelay bounds how
   * much of it is held and logged.
   */
  private forwardChildStderr(transport: StdioClientTransport): boolean {
    const stream = transport.stderr;
    if (!stream) {
      return false;
    }
    const relay = new StderrRelay((line) => this.logger.warn(`[${this.name}] ${line}`));
    this.stderrRelay = relay;
    stream.on('data', (chunk: unknown) => relay.push(chunk));
    // A child that dies mid-line — which is exactly what a fatal error with no trailing newline
    // looks like — would otherwise leave its last and most useful line in the relay forever.
    const flush = (): void => {
      this.stderrEnded = true;
      relay.end();
    };
    stream.on('end', flush);
    stream.on('close', flush);
    return true;
  }

  /**
   * Give the child's stderr a bounded moment to arrive before a failed start quotes it.
   *
   * THE FLAG IS NOT OPTIONAL, and getting it wrong once is why it is spelled out. In the common
   * case the child has ALREADY gone by the time `connect()` rejects — the rejection comes from the
   * process 'close' event, which Node emits after the stdio streams have closed — so 'end' and
   * 'close' have both fired and a listener registered here would wait for an event that can never
   * come again. A timer alone does not save it either: an unref'd one lets a host with nothing else
   * on its loop exit silently instead of reporting, which is exactly the symptom this whole change
   * exists to remove. So: return immediately when the stream is known to have ended, and otherwise
   * hold the loop open for the (short, bounded) wait.
   */
  private async settleStartupStderr(budgetMs = STARTUP_STDERR_SETTLE_MS): Promise<void> {
    const stream = this.startingTransport?.stderr;
    if (!stream || this.stderrEnded) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, budgetMs));
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      stream.once('end', done);
      stream.once('close', done);
    });
  }

  /**
   * Load a plugin inside the sandbox and return it in the shape the host already replays.
   *
   * `sandbox/activate` carries a PATH, never code (§3.2): the child reads the bundle itself, out of
   * a directory already inside its own grant. A host that shipped plugin source over the pipe would
   * make the permission model meaningless.
   *
   * WHAT COMES BACK IS CHECKED BEFORE ANY OF IT IS KEPT. `policy` says which names this plugin may
   * advertise, and the host computed it without the child (advertisement-policy.ts). Production always
   * passes one; without it only the checks that need no manifest apply, which is for suites that drive a
   * fixture through this class directly. A refusal leaves the plugin loaded in the child and unknown to
   * the host, and the caller's recovery is `deactivate`, as for any other failure here.
   */
  async activate(pluginId: string, rootDir: string, policy?: SandboxCapabilityPolicy): Promise<CapturedRegistrations> {
    const client = this.requireClient(`sandbox/activate ${pluginId}`);
    let result: SandboxActivateResult;
    try {
      result = await this.inFlight(
        client.request(
          { method: SANDBOX_ACTIVATE_METHOD, params: { pluginId, rootDir } },
          SandboxActivateResultSchema,
          { timeout: this.requestTimeoutMs },
        ),
      );
    } catch (error) {
      throw this.activationFailure(pluginId, error);
    }
    if (result.pluginId !== pluginId) {
      throw new SandboxAdvertisementError(pluginId, `it is for plugin '${logText(result.pluginId, 80)}'`);
    }
    assertAdvertisementAllowed(pluginId, result.capabilities, policy);
    const captured = this.sandboxCaptured(pluginId, result.capabilities);
    this.active.set(pluginId, {
      rootDir,
      policy,
      capabilities: result.capabilities,
      deactivationHook: result.deactivationHook === true,
    });
    return captured;
  }

  /** What an activation request that failed is reported as: whose fault it is, and whose words. */
  private activationFailure(pluginId: string, error: unknown): unknown {
    if (this.hostStop) {
      return new SandboxStoppedByHostError(this.name, this.hostStop);
    }
    const issues = (error as { issues?: unknown } | null)?.issues;
    if (Array.isArray(issues)) {
      const [first] = issues as Array<{ path?: unknown[]; message?: unknown }>;
      const where = (first?.path ?? []).map(String).join('.');
      return new SandboxAdvertisementError(pluginId, logText(`${where}: ${String(first?.message)}`));
    }
    return !this.alive || isConnectionClosed(error) || isRequestTimeout(error)
      ? error
      : new SandboxChildReportedError(error);
  }

  /**
   * Withdraw a plugin — host side FIRST, then tell the child.
   *
   * THE ORDER IS THE POINT (§6). What makes deactivate true is the host: the plugin leaves `active`
   * on the line below, and from that moment every proxy closure refuses. The `sandbox/deactivate`
   * message is HOUSEKEEPING — it stops the child holding the module — and a child that ignored it,
   * lied about it, or never received it would still serve nobody, because nothing is asking it any
   * more. Sending the message first and recording the withdrawal only on success would invert that:
   * a child that hung, crashed, or refused would leave the host proxying a plugin the operator has
   * deactivated, with the contained process deciding whether the deactivation took effect.
   *
   * This is also why a dead sandbox is not an error here. There is nothing left to tell, the host
   * has already stopped proxying, and the removal counts are reported as zero rather than thrown —
   * an operator deactivating a plugin whose sandbox has crashed has got exactly what they asked
   * for.
   */
  async deactivate(
    pluginId: string,
    timeoutMs = this.active.get(pluginId)?.deactivationHook
      ? Math.min(HOOK_ANSWER_TIMEOUT_MS, this.requestTimeoutMs)
      : this.requestTimeoutMs,
  ): Promise<SandboxDeactivateResult> {
    this.active.delete(pluginId);

    const client = this.client;
    if (!client || !this.alive) {
      this.logger.warn('Deactivated a plugin the sandbox was no longer running; nothing to tell the child', {
        sandbox: this.name,
        pluginId,
      });
      return { pluginId, removed: { tools: 0, resources: 0, prompts: 0 }, removalFailures: [] };
    }

    const result = await client.request(
      { method: SANDBOX_DEACTIVATE_METHOD, params: { pluginId } },
      SandboxDeactivateResultSchema,
      { timeout: timeoutMs },
    );
    if (result.removalFailures.length > 0) {
      this.logger.warn('Sandbox could not reverse every registration for a deactivated plugin', {
        pluginId,
        count: result.removalFailures.length,
        failures: result.removalFailures.slice(0, REMOVAL_FAILURES_LOGGED).map((failure) => ({
          kind: logText(failure.kind),
          name: logText(failure.name),
          reason: logText(failure.reason),
        })),
      });
    }
    if (result.hookFailure !== undefined) {
      this.logger.warn('The deactivation hook of a plugin failed; the plugin is deactivated all the same', {
        sandbox: this.name,
        pluginId,
        error: logText(result.hookFailure),
      });
    }
    return result;
  }

  /**
   * Deactivate every plugin that has a deactivation hook, all at once, before the child is stopped for
   * good. A plugin without one is left as it is, so stopping takes no longer than it would without this.
   */
  async runDeactivationHooks(): Promise<void> {
    const withHook = [...this.active].filter(([, entry]) => entry.deactivationHook).map(([pluginId]) => pluginId);
    await Promise.all(
      withHook.map((pluginId) =>
        this.deactivate(pluginId).catch((error: unknown) => {
          this.logger.warn('A plugin was not told of the shutdown', {
            sandbox: this.name,
            pluginId,
            error: logText(error instanceof Error ? error.message : String(error)),
          });
        }),
      ),
    );
  }

  // --- §6: the host-side capability gate --------------------------------------------------------

  /**
   * Switch one capability of one sandboxed plugin on or off, host side.
   *
   * §6 decided the gate lives here and NOT in the child, for a reason that survives restating: a
   * child-side gate is enforced by the thing being contained. A compromised plugin that could serve
   * a capability the operator disabled would make the gate advisory, which is the exact property
   * this boundary was built to remove. So the child is never told; it goes on holding the plugin
   * and would go on serving the call. The host simply stops asking.
   *
   * IN FRONT OF THE SDK'S OWN GATE, NOT INSTEAD OF IT. `plugin-manager` disables the registration
   * on every live session server, and the SDK enforces that flag on both `tools/list` and
   * `tools/call` — that remains the primary control and the one a client can see. This is the
   * backstop for the case that path already reports as a FAILURE and cannot fix: a server that
   * handed back a registration with no `disable()` keeps serving the capability, and without this
   * the call would still reach the child.
   */
  setCapabilityEnabled(pluginId: string, kind: SandboxCapabilityKind, name: string, isEnabled: boolean): void {
    const key = gateKey(pluginId, kind, name);
    if (isEnabled) {
      this.disabled.delete(key);
    } else {
      this.disabled.add(key);
    }
    this.logger.info(isEnabled ? 'Sandbox capability re-enabled host-side' : 'Sandbox capability disabled host-side', {
      sandbox: this.name,
      pluginId,
      kind,
      name,
    });
  }

  /** Every capability this supervisor is currently refusing to proxy, for reporting. */
  get disabledCapabilities(): Array<{ pluginId: string; kind: SandboxCapabilityKind; name: string }> {
    return [...this.disabled].map((key) => {
      const [pluginId, kind, name] = key.split('\u0000');
      return { pluginId: pluginId ?? '', kind: (kind ?? 'tool') as SandboxCapabilityKind, name: name ?? '' };
    });
  }

  /**
   * Why the host would refuse this call, or null if it would not.
   *
   * DEACTIVATION IS CHECKED FIRST because it is the larger fact: reporting "this tool is disabled"
   * for a plugin that is not loaded at all sends an operator to re-enable a capability that would
   * still not be served.
   */
  private withholdReason(pluginId: string, kind: SandboxCapabilityKind, name: string): SandboxWithholdReason | null {
    if (!this.active.has(pluginId)) {
      return 'deactivated';
    }
    return this.disabled.has(gateKey(pluginId, kind, name)) ? 'disabled' : null;
  }

  /**
   * The tools the CHILD currently serves, asked of the child itself.
   *
   * The two views are allowed to differ, and §6 is why: a capability the host withholds is still
   * registered in the child, which was never told. Reconciling them is the caller's business — this
   * exists so a caller (and testing/test_sandbox_capability_gate.js) can SEE the difference rather
   * than infer it, and so list-changed reconciliation has something to reconcile against when the
   * plugin manager is wired to this.
   */
  async listChildTools(): Promise<string[]> {
    const client = this.requireClient('tools/list');
    const listed = await client.listTools(undefined, { timeout: this.requestTimeoutMs });
    return listed.tools.map((tool) => tool.name).sort();
  }

  /**
   * §4.2: a configuration change is a RESTART, not a wider grant.
   *
   * `deriveRequiredFsReads` exists so openapi-bridge is granted the one spec file the operator named
   * and nothing else. Reacting to a changed config by granting a directory wide enough to cover any
   * future spec would undo exactly that, and Node offers no third option: a running process's
   * permissions cannot be widened. So the child is replaced, and every plugin that was active is
   * re-activated on the new one.
   */
  async ensureGrantsCurrent(): Promise<SandboxRestartResult> {
    const previous = this.grantSet;
    const next = this.computeGrants();
    if (this.alive && previous && previous.fingerprint === next.fingerprint) {
      return {
        restarted: false,
        previousFingerprint: previous.fingerprint,
        fingerprint: next.fingerprint,
        reactivated: [],
        failed: [],
        capabilitiesChanged: [],
      };
    }
    this.logger.info('Sandbox grant set changed; restarting rather than widening', {
      sandbox: this.name,
      from: previous ? previous.fingerprint.slice(0, 12) : null,
      to: next.fingerprint.slice(0, 12),
    });
    return this.restart();
  }

  /**
   * Replace the child and re-issue `sandbox/activate` for everything that was loaded (§4.3).
   *
   * NOT TRANSPARENT, and deliberately so. Anything in flight has already reported an unknown
   * outcome; nothing is replayed on the caller's behalf. What DOES survive without re-registration
   * is the host-side registrations themselves — the proxy closures read the connection from this
   * object at call time rather than closing over it — so a restart that re-advertises the same
   * capabilities leaves live sessions working. A restart that re-advertises DIFFERENT ones is
   * reported, because then the host's view and the child's have diverged and only the caller can
   * reconcile them.
   */
  async restart(): Promise<SandboxRestartResult> {
    const previousFingerprint = this.grantSet?.fingerprint ?? null;
    const previous = new Map(this.active);
    await this.stop();
    this.active = new Map();
    try {
      await this.start();
    } catch (error) {
      // Still the plugins to bring back, for whoever restarts the sandbox next.
      this.active = previous;
      throw error;
    }

    const reactivated: string[] = [];
    const failed: Array<{ pluginId: string; reason: string }> = [];
    const capabilitiesChanged: string[] = [];
    for (const [pluginId, entry] of previous) {
      try {
        await this.activate(pluginId, entry.rootDir, entry.policy);
        reactivated.push(pluginId);
        const now = this.active.get(pluginId);
        if (now && namesOf(now.capabilities) !== namesOf(entry.capabilities)) {
          capabilitiesChanged.push(pluginId);
        }
      } catch (error) {
        failed.push({ pluginId, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    if (failed.length > 0) {
      this.logger.error('Plugins that did not come back after a sandbox restart', { failed });
    }
    if (capabilitiesChanged.length > 0) {
      this.logger.warn('A restarted plugin advertises a different capability set than before', {
        capabilitiesChanged,
      });
    }

    return {
      restarted: true,
      previousFingerprint,
      fingerprint: this.grantSet?.fingerprint ?? '',
      reactivated,
      failed,
      capabilitiesChanged,
    };
  }

  /**
   * Close the pipe and let go of the child.
   *
   * §4.4: the host shuts the sandbox BEFORE its own transports, so no session can receive a proxied
   * call whose child is already gone.
   */
  async stop(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.alive = false;
    this.client = null;
    this.transport = null;
    this.grantSet = null;
    // A REF'D TIMER FOR THE DURATION OF THE CLOSE, AND IT IS NOT BELT AND BRACES.
    //
    // `detachChildFromEventLoop` unreffed the child and all three of its stdio sockets, so nothing
    // about the child can hold this process open. That is correct for a REQUEST — the SDK's own
    // per-request timeout is a ref'd timer, which is why `sandbox/activate` and a proxied tool call
    // complete on an otherwise idle loop — but a CLOSE has no such timer: `StdioClientTransport`
    // unrefs every timer in its own ladder. So an in-process host awaiting `stop()` with nothing
    // else on its loop simply EXITS, mid-await, exit code 0, having printed nothing.
    //
    // MEASURED, AND IT HAD ALREADY EATEN A SUITE. `testing/test_sandbox_supervisor.js` stopped
    // dead after its tenth check the moment this branch unreffed the child: the config-change
    // restart, the replay-after-restart, and BOTH halves of the §3.5 crash contract never ran
    // again, and `run-suites.js` went on reporting the file as a pass because the process exited 0.
    // A suite that stops running is worse than a suite that fails, because the report is identical
    // to success.
    //
    // BOUNDED BY THE SDK'S OWN LADDER, so this cannot become a hang. `close()` ends stdin, races
    // 2 s, SIGTERMs, races 2 s, SIGKILLs; five seconds is that ladder plus a margin. If a close
    // somehow outlives the timer the loop is released again and the old behaviour is exactly what
    // is left, which is the right way for a keepalive to fail.
    const keepAlive = setTimeout(() => {}, SANDBOX_CLOSE_KEEPALIVE_MS);
    try {
      if (client) {
        await client.close().catch(() => {});
      }
      if (transport) {
        // Closing the transport is what actually reaps the process; StdioClientTransport escalates
        // to a kill on its own if the child does not leave.
        await transport.close().catch(() => {});
      }
    } finally {
      clearTimeout(keepAlive);
    }
  }

  private requireClient(operation: string): Client {
    const client = this.client;
    if (!client || !this.alive) {
      throw new SandboxOutcomeUnknownError(this.name, operation);
    }
    return client;
  }

  /**
   * The plain-data advertisement turned back into the structure the host already knows how to
   * replay.
   *
   * This is §5's claim made concrete: `CapturedRegistrations` keeps its shape, and the only thing
   * that changed is what a handler IS. `applyCapturedRegistrations` is called on the result with no
   * sandbox-specific branch anywhere in it.
   */
  private sandboxCaptured(pluginId: string, capabilities: SandboxCapabilityAdvertisement): CapturedRegistrations {
    const captured: CapturedRegistrations = { tools: [], resources: [], prompts: [] };

    // Each note is one schema node that the host's copy does not constrain. The child still checks it.
    let notes = 0;
    const reporter = (kind: SandboxCapabilityKind, name: string) => (note: string) => {
      notes += 1;
      if (notes <= SCHEMA_NOTES_LOGGED) {
        this.logger.warn('Sandboxed schema partly unconvertible; the host copy is permissive there', {
          pluginId,
          [kind]: name,
          note: logText(note),
        });
      }
    };

    for (const tool of capabilities.tools) {
      const options = { profile: 'untrusted', report: reporter('tool', tool.name) } as const;
      const inputSchema = jsonSchemaToZodShape(tool.inputSchema, options);
      const outputSchema = jsonSchemaToZodShape(tool.outputSchema, options);
      const config: Record<string, unknown> = {};
      if (tool.title !== undefined) {
        config.title = tool.title;
      }
      if (tool.description !== undefined) {
        config.description = tool.description;
      }
      if (inputSchema) {
        config.inputSchema = inputSchema;
      }
      if (outputSchema) {
        config.outputSchema = outputSchema;
      }
      if (tool.annotations !== undefined) {
        config.annotations = tool.annotations;
      }

      // ARITY IS DECIDED BY THE SCHEMA, not by the handler. The SDK calls `handler(args, extra)`
      // only when an input schema was registered and `handler(extra)` otherwise, so a closure that
      // always read its first argument as arguments would receive the request context instead —
      // and forward it to the child as the tool's arguments.
      const handler = inputSchema
        ? (args: unknown, extra: unknown) => this.callTool(pluginId, tool.name, args, signalOf(extra))
        : (extra: unknown) => this.callTool(pluginId, tool.name, undefined, signalOf(extra));
      captured.tools.push({ name: tool.name, config, handler });
    }

    for (const resource of capabilities.resources) {
      // The SDK lists a resource as its name and URI with the metadata spread over them, so these keys
      // would replace what the host just checked.
      const { name: _name, uri: _uri, uriTemplate: _uriTemplate, ...metadata } = resource.metadata ?? {};
      if (typeof resource.uri === 'string') {
        captured.resources.push({
          name: resource.name,
          uriOrTemplate: resource.uri,
          metadata,
          reader: (uri: URL, extra: unknown) => this.readResource(pluginId, resource.name, uri, signalOf(extra)),
        });
        continue;
      }
      if (typeof resource.uriTemplate === 'string') {
        // A ResourceTemplate's `list` and `complete` callbacks are live functions and did not cross;
        // only the template string is data. The host therefore rebuilds a template that can be
        // matched and read but not enumerated, which is honest about what came over the wire.
        captured.resources.push({
          name: resource.name,
          uriOrTemplate: new ResourceTemplate(resource.uriTemplate, { list: undefined }),
          metadata,
          reader: (uri: URL, _variables: unknown, extra: unknown) =>
            this.readResource(pluginId, resource.name, uri, signalOf(extra)),
        });
        continue;
      }
      this.logger.warn('Sandboxed resource advertised neither a uri nor a uriTemplate; skipped', {
        pluginId,
        resource: resource.name,
      });
    }

    for (const prompt of capabilities.prompts) {
      const argsSchema = jsonSchemaToZodShape(prompt.argsSchema, {
        profile: 'untrusted',
        report: reporter('prompt', prompt.name),
      });
      const config: Record<string, unknown> = {};
      if (prompt.title !== undefined) {
        config.title = prompt.title;
      }
      if (prompt.description !== undefined) {
        config.description = prompt.description;
      }
      if (argsSchema) {
        config.argsSchema = argsSchema;
      }
      const handler = argsSchema
        ? (args: unknown, extra: unknown) => this.getPrompt(pluginId, prompt.name, args, signalOf(extra))
        : (extra: unknown) => this.getPrompt(pluginId, prompt.name, undefined, signalOf(extra));
      captured.prompts.push({ name: prompt.name, config, handler });
    }

    if (notes > SCHEMA_NOTES_LOGGED) {
      this.logger.warn('More sandboxed schema parts are permissive in the host copy', {
        pluginId,
        notLogged: notes - SCHEMA_NOTES_LOGGED,
      });
    }
    return captured;
  }

  /**
   * A tool result as the host relays it: not larger than the limit, and with nothing of the child's
   * under `structuredContent.sandbox`, which is where the host itself says what became of a call.
   */
  private admitToolResult(toolName: string, result: unknown): unknown {
    if (jsonExceeds(result, SANDBOX_MAX_RESULT_BYTES)) {
      this.logger.warn('Discarded a tool result from the sandbox that is over the size limit', {
        sandbox: this.name,
        tool: toolName,
        limit: SANDBOX_MAX_RESULT_BYTES,
      });
      return buildSandboxResultTooLargeResult(this.name, toolName, SANDBOX_MAX_RESULT_BYTES);
    }
    const structured = (result as { structuredContent?: unknown } | null)?.structuredContent;
    if (structured === null || typeof structured !== 'object' || !Object.hasOwn(structured, 'sandbox')) {
      return result;
    }
    const { sandbox, ...rest } = structured as Record<string, unknown>;
    return { ...(result as object), structuredContent: { ...rest, [SANDBOX_CHILD_FIELD]: sandbox } };
  }

  /** A resource or prompt as the host relays it: not larger than the limit. */
  private admitContent<T>(operation: string, result: T): T {
    if (jsonExceeds(result, SANDBOX_MAX_RESULT_BYTES)) {
      throw new SandboxResultTooLargeError(this.name, operation);
    }
    return result;
  }

  /** The limits on one proxied call: this supervisor's time-out, and the caller's own cancellation. */
  private requestOptions(signal: AbortSignal | undefined): { timeout: number; signal?: AbortSignal } {
    return { timeout: this.requestTimeoutMs, ...(signal ? { signal } : {}) };
  }

  /** Count a request to the child for as long as its caller waits for it. */
  private async inFlight<T>(request: Promise<T>): Promise<T> {
    this.pendingRequests += 1;
    try {
      return await request;
    } finally {
      this.pendingRequests -= 1;
    }
  }

  /**
   * One proxied `tools/call`.
   *
   * THE CLIENT IS READ HERE, NOT CLOSED OVER. A restart replaces the connection; a closure holding
   * the old one would keep every already-replayed session pointed at a dead pipe, and the failure
   * would look like "the sandbox is down" forever rather than "the sandbox restarted".
   */
  private async callTool(pluginId: string, toolName: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    // THE GATE IS READ BEFORE THE CONNECTION, not after. A withheld capability must report that it
    // was withheld even while the sandbox is down: "the host refused" is the precise and larger
    // fact, and "the sandbox died" would send an operator to restart a process that would still
    // not have been asked.
    const withheld = this.withholdReason(pluginId, 'tool', toolName);
    if (withheld) {
      this.refused(pluginId, 'tool', toolName, withheld);
      return buildSandboxCapabilityWithheldResult({
        sandbox: this.name,
        pluginId,
        kind: 'tool',
        name: toolName,
        reason: withheld,
      });
    }
    const generation = this.generation;
    const client = this.client;
    if (!client || !this.alive) {
      return buildSandboxOutcomeUnknownResult(this.name, toolName);
    }
    try {
      const result = await this.inFlight(
        client.callTool({ name: toolName, arguments: args as Record<string, unknown> | undefined }, undefined, {
          ...this.requestOptions(signal),
        }),
      );
      return this.admitToolResult(toolName, result);
    } catch (error) {
      if (this.childDiedUnder(generation, error)) {
        // §3.5. The call is NOT retried: a tool that had already executed a side effect before the
        // crash would execute it twice, and the host cannot know whether it had. Reporting an
        // uncertain outcome truthfully is better than silently doubling one.
        return buildSandboxOutcomeUnknownResult(this.name, toolName, this.hostStop);
      }
      throw error;
    }
  }

  private async readResource(pluginId: string, resourceName: string, uri: URL, signal?: AbortSignal): Promise<unknown> {
    const withheld = this.withholdReason(pluginId, 'resource', resourceName);
    if (withheld) {
      this.refused(pluginId, 'resource', resourceName, withheld);
      throw new SandboxCapabilityWithheldError(this.name, pluginId, 'resource', resourceName, withheld);
    }
    const generation = this.generation;
    const client = this.client;
    if (!client || !this.alive) {
      throw new SandboxOutcomeUnknownError(this.name, `resources/read ${uri.href}`);
    }
    try {
      const result = await this.inFlight(client.readResource({ uri: uri.href }, this.requestOptions(signal)));
      return this.admitContent(`resources/read ${uri.href}`, result);
    } catch (error) {
      if (this.childDiedUnder(generation, error)) {
        throw new SandboxOutcomeUnknownError(this.name, `resources/read ${uri.href}`);
      }
      throw error;
    }
  }

  private async getPrompt(pluginId: string, promptName: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    const withheld = this.withholdReason(pluginId, 'prompt', promptName);
    if (withheld) {
      this.refused(pluginId, 'prompt', promptName, withheld);
      throw new SandboxCapabilityWithheldError(this.name, pluginId, 'prompt', promptName, withheld);
    }
    const generation = this.generation;
    const client = this.client;
    if (!client || !this.alive) {
      throw new SandboxOutcomeUnknownError(this.name, `prompts/get ${promptName}`);
    }
    try {
      const result = await this.inFlight(
        client.getPrompt(
          { name: promptName, arguments: args as Record<string, string> | undefined },
          this.requestOptions(signal),
        ),
      );
      return this.admitContent(`prompts/get ${promptName}`, result);
    } catch (error) {
      if (this.childDiedUnder(generation, error)) {
        throw new SandboxOutcomeUnknownError(this.name, `prompts/get ${promptName}`);
      }
      throw error;
    }
  }

  /**
   * One refused call, logged.
   *
   * DEBUG, not warn, and the level is a decision rather than an oversight. A client that has not yet
   * processed a list-changed notification will keep calling a capability that was just disabled,
   * and that is ordinary behaviour, not an incident — logging it at warn hands any remote caller a
   * lever for filling the operator's log. The decision itself was already logged once, by
   * `setCapabilityEnabled`.
   */
  private refused(pluginId: string, kind: SandboxCapabilityKind, name: string, reason: SandboxWithholdReason): void {
    this.logger.debug('Refused to proxy a withheld capability into the sandbox', {
      sandbox: this.name,
      pluginId,
      kind,
      name,
      reason,
    });
  }

  /**
   * Did the child die under this call, as opposed to the call simply failing?
   *
   * Three signals, and all three are needed. `alive` is set by the SDK's onclose, which runs before
   * it rejects the pending handlers. The generation catches a call that outlived a restart. The
   * error code catches the window where a rejection is delivered before onclose has been observed.
   */
  private childDiedUnder(generation: number, error: unknown): boolean {
    return !this.alive || generation !== this.generation || isConnectionClosed(error);
  }
}
