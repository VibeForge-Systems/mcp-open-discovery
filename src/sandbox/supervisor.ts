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
 *   NO GATE (§6). Per-capability disable and deactivate are the host's, applied by removing
 *     registrations from live session servers. Nothing here asks the child's permission.
 *   NO RETRY, AND NO AUTOMATIC RESPAWN (§3.5). Both are the same decision seen twice: a tool that
 *     had already executed a side effect before the crash would execute it twice, and the host
 *     cannot know whether it had. A restart is something a caller asks for, and it is never
 *     something that happens quietly underneath a call that is still in flight.
 */

import type { Stream } from 'stream';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';

import type { CapturedRegistrations } from '../plugins/plugin-loader';
import { createLogger, type Logger } from '../utils/logger';
import { computeSharedTierGrants, type SandboxGrantSet } from './grants';
import {
  SANDBOX_ACTIVATE_METHOD,
  SANDBOX_DEACTIVATE_METHOD,
  SANDBOX_OUTCOME_UNKNOWN_CODE,
  SandboxActivateResultSchema,
  SandboxDeactivateResultSchema,
  buildSandboxOutcomeUnknownResult,
  type SandboxCapabilityAdvertisement,
  type SandboxDeactivateResult,
} from './protocol';
import { jsonSchemaToZodShape } from './schema-bridge';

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
   * The child's environment.
   *
   * Defaults to the host's, which is behaviour-preserving rather than lax: in-process these plugins
   * read the same `process.env`, and credentials/proxmox/zabbix are configured entirely through it.
   * `--permission` constrains the filesystem, not the environment, so narrowing this is a separate
   * decision with its own consequences and is not smuggled in here.
   */
  env?: NodeJS.ProcessEnv;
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
  capabilities: SandboxCapabilityAdvertisement;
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

function namesOf(capabilities: SandboxCapabilityAdvertisement): string {
  return JSON.stringify({
    tools: capabilities.tools.map((tool) => tool.name).sort(),
    resources: capabilities.resources.map((resource) => resource.name).sort(),
    prompts: capabilities.prompts.map((prompt) => prompt.name).sort(),
  });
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
  private readonly env: NodeJS.ProcessEnv;
  private readonly requestTimeoutMs: number;
  private readonly logger: Logger;
  private readonly extraNodeArgs: readonly string[];
  private readonly computeGrants: () => SandboxGrantSet;

  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private grantSet: SandboxGrantSet | null = null;
  private active = new Map<string, ActivePlugin>();
  private alive = false;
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
    this.env = options.env ?? process.env;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.logger = options.logger ?? createLogger('SANDBOX');
    this.extraNodeArgs = options.extraNodeArgs ?? [];
    this.computeGrants = options.computeGrants ?? (() => computeSharedTierGrants({ repoRoot }));
  }

  get running(): boolean {
    return this.alive;
  }

  get pid(): number | null {
    return this.transport?.pid ?? null;
  }

  /** The grant set this child was spawned with — not a fresh computation. */
  get grants(): SandboxGrantSet | null {
    return this.grantSet;
  }

  /** The child's stderr, which is where plugin output goes (see child-host's isolateProtocolChannel). */
  get stderr(): Stream | null {
    return this.transport?.stderr ?? null;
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

    const transport = new StdioClientTransport({
      command: this.execPath,
      args: [...grants.nodeArgs, ...this.extraNodeArgs, this.childEntry],
      env: this.env as Record<string, string>,
      // The child takes stdout away from plugins and gives it to the transport, so everything a
      // plugin prints arrives here. Piped rather than inherited so the host can label it.
      stderr: 'pipe',
    });
    const client = new Client({ name: `mcp-open-discovery-host/${this.name}`, version: '1' }, { capabilities: {} });

    this.generation += 1;
    const generation = this.generation;
    client.onclose = () => {
      // Called by the SDK BEFORE it rejects the pending response handlers, which is what lets a
      // proxy closure tell "the child died under me" from "the tool returned an error".
      if (generation === this.generation) {
        this.alive = false;
        this.logger.error('Sandbox child exited; in-flight calls report an UNKNOWN outcome and are NOT retried', {
          sandbox: this.name,
          activePlugins: this.activePluginIds,
        });
      }
    };

    await client.connect(transport);
    this.client = client;
    this.transport = transport;
    this.grantSet = grants;
    this.alive = true;

    this.forwardChildStderr(transport);
    this.logger.info('Sandbox started', {
      sandbox: this.name,
      pid: transport.pid,
      grants: grants.readPaths.length,
      fingerprint: grants.fingerprint.slice(0, 12),
    });
  }

  /**
   * Plugin output, relabelled onto the host's log.
   *
   * §3.4's other half: the child cannot write to the host's log, and a plugin that printed a
   * diagnostic in-process would otherwise print it into a pipe nobody reads.
   */
  private forwardChildStderr(transport: StdioClientTransport): void {
    let buffered = '';
    transport.stderr?.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim() !== '') {
          this.logger.warn(`[${this.name}] ${line}`);
        }
      }
    });
  }

  /**
   * Load a plugin inside the sandbox and return it in the shape the host already replays.
   *
   * `sandbox/activate` carries a PATH, never code (§3.2): the child reads the bundle itself, out of
   * a directory already inside its own grant. A host that shipped plugin source over the pipe would
   * make the permission model meaningless.
   */
  async activate(pluginId: string, rootDir: string): Promise<CapturedRegistrations> {
    const client = this.requireClient(`sandbox/activate ${pluginId}`);
    const result = await client.request(
      { method: SANDBOX_ACTIVATE_METHOD, params: { pluginId, rootDir } },
      SandboxActivateResultSchema,
      { timeout: this.requestTimeoutMs },
    );
    this.active.set(pluginId, { rootDir, capabilities: result.capabilities });
    return this.sandboxCaptured(pluginId, result.capabilities);
  }

  /**
   * Tell the child to stop holding a plugin.
   *
   * HOUSEKEEPING, not enforcement (§6). What makes deactivate true is the host removing the
   * registrations from every live session server; if the child ignored this message no capability
   * would be served regardless.
   */
  async deactivate(pluginId: string): Promise<SandboxDeactivateResult> {
    const client = this.requireClient(`sandbox/deactivate ${pluginId}`);
    const result = await client.request(
      { method: SANDBOX_DEACTIVATE_METHOD, params: { pluginId } },
      SandboxDeactivateResultSchema,
      { timeout: this.requestTimeoutMs },
    );
    this.active.delete(pluginId);
    if (result.removalFailures.length > 0) {
      this.logger.warn('Sandbox could not reverse every registration for a deactivated plugin', {
        pluginId,
        failures: result.removalFailures,
      });
    }
    return result;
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
    await this.start();

    const reactivated: string[] = [];
    const failed: Array<{ pluginId: string; reason: string }> = [];
    const capabilitiesChanged: string[] = [];
    for (const [pluginId, entry] of previous) {
      try {
        await this.activate(pluginId, entry.rootDir);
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
    if (client) {
      await client.close().catch(() => {});
    }
    if (transport) {
      // Closing the transport is what actually reaps the process; StdioClientTransport escalates to
      // a kill on its own if the child does not leave.
      await transport.close().catch(() => {});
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

    for (const tool of capabilities.tools) {
      const report = (note: string) =>
        this.logger.warn('Sandboxed tool input schema partly unconvertible; the host copy is permissive there', {
          pluginId,
          tool: tool.name,
          note,
        });
      const inputSchema = jsonSchemaToZodShape(tool.inputSchema, report);
      const outputSchema = jsonSchemaToZodShape(tool.outputSchema, report);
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
        ? (args: unknown) => this.callTool(tool.name, args)
        : () => this.callTool(tool.name, undefined);
      captured.tools.push({ name: tool.name, config, handler });
    }

    for (const resource of capabilities.resources) {
      const metadata = resource.metadata ?? {};
      if (typeof resource.uri === 'string') {
        captured.resources.push({
          name: resource.name,
          uriOrTemplate: resource.uri,
          metadata,
          reader: (uri: URL) => this.readResource(uri),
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
          reader: (uri: URL) => this.readResource(uri),
        });
        continue;
      }
      this.logger.warn('Sandboxed resource advertised neither a uri nor a uriTemplate; skipped', {
        pluginId,
        resource: resource.name,
      });
    }

    for (const prompt of capabilities.prompts) {
      const argsSchema = jsonSchemaToZodShape(prompt.argsSchema, (note) =>
        this.logger.warn('Sandboxed prompt argsSchema partly unconvertible; the host copy is permissive there', {
          pluginId,
          prompt: prompt.name,
          note,
        }),
      );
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
        ? (args: unknown) => this.getPrompt(prompt.name, args)
        : () => this.getPrompt(prompt.name, undefined);
      captured.prompts.push({ name: prompt.name, config, handler });
    }

    return captured;
  }

  /**
   * One proxied `tools/call`.
   *
   * THE CLIENT IS READ HERE, NOT CLOSED OVER. A restart replaces the connection; a closure holding
   * the old one would keep every already-replayed session pointed at a dead pipe, and the failure
   * would look like "the sandbox is down" forever rather than "the sandbox restarted".
   */
  private async callTool(toolName: string, args: unknown): Promise<unknown> {
    const generation = this.generation;
    const client = this.client;
    if (!client || !this.alive) {
      return buildSandboxOutcomeUnknownResult(this.name, toolName);
    }
    try {
      return await client.callTool(
        { name: toolName, arguments: args as Record<string, unknown> | undefined },
        undefined,
        { timeout: this.requestTimeoutMs },
      );
    } catch (error) {
      if (this.childDiedUnder(generation, error)) {
        // §3.5. The call is NOT retried: a tool that had already executed a side effect before the
        // crash would execute it twice, and the host cannot know whether it had. Reporting an
        // uncertain outcome truthfully is better than silently doubling one.
        return buildSandboxOutcomeUnknownResult(this.name, toolName);
      }
      throw error;
    }
  }

  private async readResource(uri: URL): Promise<unknown> {
    const generation = this.generation;
    const client = this.client;
    if (!client || !this.alive) {
      throw new SandboxOutcomeUnknownError(this.name, `resources/read ${uri.href}`);
    }
    try {
      return await client.readResource({ uri: uri.href }, { timeout: this.requestTimeoutMs });
    } catch (error) {
      if (this.childDiedUnder(generation, error)) {
        throw new SandboxOutcomeUnknownError(this.name, `resources/read ${uri.href}`);
      }
      throw error;
    }
  }

  private async getPrompt(promptName: string, args: unknown): Promise<unknown> {
    const generation = this.generation;
    const client = this.client;
    if (!client || !this.alive) {
      throw new SandboxOutcomeUnknownError(this.name, `prompts/get ${promptName}`);
    }
    try {
      return await client.getPrompt(
        { name: promptName, arguments: args as Record<string, string> | undefined },
        { timeout: this.requestTimeoutMs },
      );
    } catch (error) {
      if (this.childDiedUnder(generation, error)) {
        throw new SandboxOutcomeUnknownError(this.name, `prompts/get ${promptName}`);
      }
      throw error;
    }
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
