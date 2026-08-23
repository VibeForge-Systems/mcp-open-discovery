/**
 * THE SANDBOX CHILD. This file is what runs inside `node --permission`.
 *
 * It hosts the shared-tier plugins, speaks the IPC contract of docs/PLUGIN_SANDBOX_DESIGN.md §3
 * over stdio, and is the process the permission model actually contains. Nothing here talks to a
 * client: the only thing on the other end of the pipe is the host, which replays what this process
 * advertises onto each session's `McpServer` (§5).
 *
 * WHAT IT IS, IN ONE LINE: the in-process plugin path with a process boundary drawn through the
 * middle of it. `createPlugin(server)` is driven against a capture proxy exactly as
 * `runCreatePluginWithRuntimeGuards` does, the captured set is applied to THIS process's McpServer
 * by the host loader's own `applyCapturedRegistrations`, and what crosses back is the plain-data
 * half of what was captured. The half that cannot cross — the live handler function — stays here
 * and is reached by `tools/call`.
 *
 * FOUR THINGS THIS FILE IS DELIBERATELY NOT:
 *
 *   1. NOT A GATE. Per-capability disable and deactivate are HOST-SIDE (§6). This process is never
 *      told a capability is disabled, because a gate enforced by the thing being contained is
 *      advisory. `sandbox/deactivate` is housekeeping; the host's removal is what makes it true.
 *   2. NOT A SECOND CLASSIFIER. `classifyRuntimeRefusals` runs here, EXACTLY ONCE (§3.4), inside
 *      the shared `applyCapturedRegistrations`. By the time anything reaches the host it is an
 *      ordinary MCP result carrying `structuredContent.denied`, and the host must not wrap again.
 *   3. NOT A HOST-SERVICES INJECTOR. The in-process path passes `getHostServices()` as a second
 *      argument to `createPlugin`; this one passes nothing, on purpose. §7 decision A: marketplace
 *      and registry-tools take host objects by reference and STAY IN THE HOST. Proxying
 *      install/activate into a sandbox would let a contained plugin escape by installing an
 *      uncontained one. A plugin that reaches for services here gets `undefined`, which is the
 *      truth: there are none.
 *   4. NOT AN INTEGRITY CHECKER. The host verifies the bundle before it names the path (dist hash,
 *      signatures, dependency policy). Re-verifying here would buy nothing against the threat this
 *      boundary addresses: the trust direction is host -> child, and the plugin does not choose
 *      which path the host sends. The one path check that IS made below is the entry-containment
 *      rule, because `entry` comes out of the plugin's own manifest and is the one field on this
 *      path the plugin controls.
 */

import fs from 'fs';
import path from 'path';
import { Writable } from 'stream';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';

import {
  applyCapturedRegistrations,
  createAppliedRegistrations,
  type AppliedRegistrations,
  type CapturedRegistrations,
  type TrackedRegistration,
} from '../plugins/plugin-loader';
import { APP_VERSION } from '../runtime/metadata';
import {
  SandboxActivateRequestSchema,
  SandboxDeactivateRequestSchema,
  type JsonSchema,
  type SandboxActivateParams,
  type SandboxActivateResult,
  type SandboxCapabilityAdvertisement,
  type SandboxDeactivateParams,
  type SandboxDeactivateResult,
  type SandboxPromptAdvertisement,
  type SandboxResourceAdvertisement,
  type SandboxToolAdvertisement,
} from './protocol';

export const SANDBOX_SERVER_NAME = 'mcp-open-discovery-sandbox';

/** The manifest filename a plugin bundle root must contain. Same name the host reads. */
const MANIFEST_FILENAME = 'mcp-plugin.json';

/**
 * The name used for the throwaway registrations that prime the SDK's request handlers.
 *
 * Prefixed and suffixed so it cannot collide with a real capability, and so it is obvious in a
 * stack trace or a stray tools/list that something primed rather than something leaked.
 */
const PRIMING_NAME = '__sandbox_priming__';

interface LoadedPlugin {
  rootDir: string;
  applied: AppliedRegistrations;
}

/**
 * Everything this child is currently holding, keyed by the HOST's plugin id.
 *
 * Keyed by the host's id rather than the manifest name because the host is the only party that
 * decides what a plugin is called; two bundles could share a manifest name and the host would still
 * need to deactivate exactly one of them.
 */
const loadedPlugins = new Map<string, LoadedPlugin>();

/**
 * Take the framing channel away from everything except the transport, and hand it back as a stream.
 *
 * NOT A LOGGING PREFERENCE — a protocol requirement, and the most likely way this child breaks in
 * production. stdout IS the JSON-RPC framing channel here, and the framing is newline-delimited, so
 * a plugin writing to it does one of two things:
 *
 *   a WHOLE line   the reader fails to parse it and SKIPS it. Survivable, and therefore the more
 *                  dangerous of the two to reason about: it looks harmless from the protocol side.
 *   a PARTIAL one  the next real message is written onto the end of it, so what the host reads is
 *                  one unparseable line and NO message. The response is silently lost and the
 *                  request never settles — a hang, not an error. `console.log` is line-terminated
 *                  and lands in the first case; `process.stdout.write('...')`, which any bundled
 *                  dependency may do, lands in the second.
 *
 * So containing `console.log` alone is not enough, and swapping `process.stdout.write` for a stderr
 * write is not enough either — the transport would then write the protocol to stderr as well. The
 * original write is captured FIRST and handed to the transport as its own private channel; after
 * that `process.stdout` belongs to the plugins and goes to stderr, `console.log` with it (Console
 * resolves `stream.write` per call, so the swap covers it).
 *
 * In-process, plugins get away with printing because stdout is the server's log. Here they cannot,
 * and they have no way of knowing which process they are in — so the containment has to be at this
 * end. Their output is not discarded: stderr is where the host can still capture it.
 */
export function isolateProtocolChannel(): Writable {
  const writeToRealStdout = process.stdout.write.bind(process.stdout);

  // decodeStrings:false so a serialized message reaches the real stdout as the string it already
  // is — with decodeStrings on, `encoding` arrives as 'buffer', which is not an encoding
  // process.stdout.write accepts back.
  const protocolChannel = new Writable({
    decodeStrings: false,
    write(chunk: string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
      writeToRealStdout(chunk, encoding, callback);
    },
  });

  process.stdout.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) =>
    (process.stderr.write as (...args: unknown[]) => boolean)(
      chunk,
      encoding,
      callback,
    )) as typeof process.stdout.write;

  return protocolChannel;
}

/**
 * Install the SDK's tools/resources/prompts request handlers BEFORE the transport is connected.
 *
 * THE SDK WART THIS EXISTS FOR, and it is not hypothetical — without this the FIRST activation
 * always fails. `McpServer.registerTool` lazily calls `setToolRequestHandlers()`, which calls
 * `Server.registerCapabilities()`, which throws `Cannot register capabilities after connecting to
 * transport` once a transport is attached. A sandbox child is connected first and activated
 * afterwards — activation arrives OVER the connection — so every plugin load would land on the far
 * side of that throw.
 *
 * The host never hits this because its session servers replay their registrations before connecting
 * (see createSessionServer), and later activations find the handlers already initialised. This
 * process has no such first pass, so it makes one: register one capability of each kind and remove
 * it immediately. `remove()` deletes the entry, leaves `_toolHandlersInitialized` true and the
 * capability declared, and its list-changed notification is a no-op while disconnected.
 */
export function primeCapabilityHandlers(server: McpServer): void {
  server.registerTool(PRIMING_NAME, { description: PRIMING_NAME }, () => ({ content: [] })).remove();
  server.registerResource(PRIMING_NAME, `sandbox://${PRIMING_NAME}`, {}, () => ({ contents: [] })).remove();
  server.registerPrompt(PRIMING_NAME, { description: PRIMING_NAME }, () => ({ messages: [] })).remove();
}

function normalizePromptConfig(descriptionOrConfig: unknown, schemaOrHandler: unknown): unknown {
  if (typeof descriptionOrConfig === 'string') {
    return { description: descriptionOrConfig, argsSchema: schemaOrHandler };
  }
  return descriptionOrConfig;
}

/**
 * The capture server the plugin is handed instead of a real one.
 *
 * A MIRROR OF `createCaptureProxy` in src/plugins/plugin-loader.ts, and it has to stay one: a
 * registration method intercepted there but not here is a capability the sandbox silently drops —
 * it would register on the real server, work locally, and never be advertised to the host, so the
 * plugin would look loaded and serve nothing. testing/test_sandbox_child_ipc.js pins the two method
 * sets against each other for that reason.
 *
 * It is duplicated rather than imported because the host's is not exported. Exporting it means
 * editing plugin-loader.ts, which is another stage's file tonight; the drift guard is the interim.
 */
function createCaptureProxy(server: McpServer, captured: CapturedRegistrations): McpServer {
  return new Proxy(server, {
    get(target, property, receiver) {
      if (property === 'registerTool' || property === 'tool') {
        return (name: string, config: unknown, handler: unknown) => {
          captured.tools.push({ name, config, handler });
          return true;
        };
      }

      if (property === 'registerResource') {
        return (name: string, uriOrTemplate: unknown, metadata: unknown, reader: unknown) => {
          captured.resources.push({ name, uriOrTemplate, metadata, reader });
          return true;
        };
      }

      if (property === 'resource') {
        return (name: string, uriOrTemplate: unknown, reader: unknown) => {
          captured.resources.push({ name, uriOrTemplate, metadata: { uri: uriOrTemplate }, reader });
          return true;
        };
      }

      if (property === 'registerPrompt') {
        return (name: string, config: unknown, handler: unknown) => {
          captured.prompts.push({ name, config, handler });
          return true;
        };
      }

      if (property === 'prompt') {
        return (name: string, descriptionOrConfig: unknown, schemaOrHandler: unknown, handler?: unknown) => {
          const promptHandler = handler ?? schemaOrHandler;
          const promptConfig = handler
            ? normalizePromptConfig(descriptionOrConfig, schemaOrHandler)
            : descriptionOrConfig;
          captured.prompts.push({ name, config: promptConfig, handler: promptHandler });
          return true;
        };
      }

      return Reflect.get(target, property, receiver);
    },
  }) as McpServer;
}

interface BundleManifest {
  name?: unknown;
  entry?: unknown;
}

/**
 * Resolve the module the child is about to require, refusing anything outside `<rootDir>/dist`.
 *
 * `entry` is the ONE field on this path the plugin author controls, and an entry of
 * `../../../elsewhere.js` would make the child load code the host never verified. Under
 * `--permission` a read outside the grant would be refused anyway, but the union grant covers every
 * shared-tier bundle directory (§9: co-tenants are not isolated from each other), so "outside dist"
 * and "outside the grant" are not the same set. Containment is checked because the cheaper of the
 * two checks is the one that still holds inside the grant.
 */
function resolveEntry(rootDir: string, entry: unknown): string {
  if (typeof entry !== 'string' || entry === '') {
    throw new Error(`${MANIFEST_FILENAME} has no usable 'entry'`);
  }
  if (path.isAbsolute(entry)) {
    throw new Error(`Plugin entry must be a relative path, got absolute: ${entry}`);
  }

  const distDir = path.resolve(rootDir, 'dist');
  const entryPath = path.resolve(rootDir, entry);
  if (entryPath !== distDir && !entryPath.startsWith(distDir + path.sep)) {
    throw new Error(`Plugin entry escapes the bundle's dist/ directory: ${entry} (resolved ${entryPath})`);
  }
  if (!fs.existsSync(entryPath)) {
    throw new Error(`Plugin entry not found: ${entryPath}`);
  }
  return entryPath;
}

function extractCreatePlugin(moduleExports: Record<string, unknown>): (server: McpServer) => Promise<void> | void {
  const defaultExport = moduleExports.default as { createPlugin?: unknown } | undefined;
  const candidate =
    typeof moduleExports.createPlugin === 'function'
      ? moduleExports.createPlugin
      : typeof defaultExport?.createPlugin === 'function'
        ? defaultExport.createPlugin
        : null;

  if (!candidate) {
    throw new Error('Plugin entry does not export createPlugin(server)');
  }
  return candidate as (server: McpServer) => Promise<void> | void;
}

/** Convert whatever a plugin passed as a schema into JSON Schema, or undefined if it had none. */
function toWireSchema(schema: unknown, io: 'input' | 'output'): JsonSchema | undefined {
  if (!schema || typeof schema !== 'object') {
    return undefined;
  }

  // The SDK's OWN converter, not a second implementation of the same job: what the host receives
  // is then byte-for-byte what a direct `tools/list` against this child would have produced, so a
  // proxied tool and an in-process one describe themselves identically to a client.
  const normalized = normalizeObjectSchema(schema as never);
  if (normalized) {
    return toJsonSchemaCompat(normalized, { strictUnions: true, pipeStrategy: io }) as JsonSchema;
  }

  // Not zod. A plugin that already registered raw JSON Schema needs no conversion — and must not be
  // silently dropped, which is what returning undefined here would do.
  return schema as JsonSchema;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Turn the captured set into the plain data that crosses the wire.
 *
 * Keys are OMITTED rather than set to undefined throughout, matching describePermissionDenial's
 * reasoning: an explicit undefined is a different thing under exactOptionalPropertyTypes, and it
 * also serialises a null-ish field for a capability that simply has no title.
 */
function advertise(captured: CapturedRegistrations): SandboxCapabilityAdvertisement {
  const tools: SandboxToolAdvertisement[] = captured.tools.map((tool) => {
    const config = asRecord(tool.config);
    const advertisement: SandboxToolAdvertisement = { name: tool.name };
    const title = optionalString(config?.title);
    const description = optionalString(config?.description);
    const inputSchema = toWireSchema(config?.inputSchema, 'input');
    const outputSchema = toWireSchema(config?.outputSchema, 'output');
    const annotations = asRecord(config?.annotations);
    if (title !== undefined) {
      advertisement.title = title;
    }
    if (description !== undefined) {
      advertisement.description = description;
    }
    if (inputSchema !== undefined) {
      advertisement.inputSchema = inputSchema;
    }
    if (outputSchema !== undefined) {
      advertisement.outputSchema = outputSchema;
    }
    if (annotations !== undefined) {
      advertisement.annotations = annotations;
    }
    return advertisement;
  });

  const resources: SandboxResourceAdvertisement[] = captured.resources.map((resource) => {
    const advertisement: SandboxResourceAdvertisement = { name: resource.name };
    if (typeof resource.uriOrTemplate === 'string') {
      advertisement.uri = resource.uriOrTemplate;
    } else {
      // A ResourceTemplate carries callbacks; only its uriTemplate is data. The host rebuilds the
      // template around its own proxy reader.
      const template = asRecord(resource.uriOrTemplate);
      const uriTemplate = template?.uriTemplate;
      if (uriTemplate !== undefined && uriTemplate !== null) {
        advertisement.uriTemplate = String(uriTemplate);
      }
    }
    const metadata = asRecord(resource.metadata);
    if (metadata !== undefined) {
      advertisement.metadata = metadata;
    }
    return advertisement;
  });

  const prompts: SandboxPromptAdvertisement[] = captured.prompts.map((prompt) => {
    const config = asRecord(prompt.config);
    const advertisement: SandboxPromptAdvertisement = { name: prompt.name };
    const title = optionalString(config?.title);
    const description = optionalString(config?.description);
    const argsSchema = toWireSchema(config?.argsSchema, 'input');
    if (title !== undefined) {
      advertisement.title = title;
    }
    if (description !== undefined) {
      advertisement.description = description;
    }
    if (argsSchema !== undefined) {
      advertisement.argsSchema = argsSchema;
    }
    return advertisement;
  });

  return { tools, resources, prompts };
}

/**
 * Load one plugin bundle and register what it produced on this process's server.
 *
 * The two halves are deliberately different code: capture is mirrored from the host loader, but
 * REGISTRATION calls the host loader's own exported `applyCapturedRegistrations`. That is what puts
 * `classifyRuntimeRefusals` around every handler in THIS process — §3.4's "classification happens
 * in the child, exactly once" is not a second implementation of the classifier, it is the same one
 * running on the correct side of the boundary, where `err.code` is still a live property.
 */
export async function activatePlugin(server: McpServer, params: SandboxActivateParams): Promise<SandboxActivateResult> {
  const { pluginId, rootDir } = params;
  if (loadedPlugins.has(pluginId)) {
    throw new Error(`Plugin '${pluginId}' is already active in this sandbox`);
  }
  if (!path.isAbsolute(rootDir)) {
    // See the contract: the grant set names absolute paths, so resolving against this process's cwd
    // would check one path and grant another.
    throw new Error(`sandbox/activate needs an absolute rootDir, got: ${rootDir}`);
  }

  const manifestPath = path.join(rootDir, MANIFEST_FILENAME);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as BundleManifest;
  const entryPath = resolveEntry(rootDir, manifest.entry);

  delete require.cache[require.resolve(entryPath)];
  const moduleExports = require(entryPath) as Record<string, unknown>;
  const createPlugin = extractCreatePlugin(moduleExports);

  const captured: CapturedRegistrations = { tools: [], resources: [], prompts: [] };
  // ONE argument. The in-process path passes host services as a second; this one has none to give
  // and says so by omission — see the header, §7 decision A.
  await createPlugin(createCaptureProxy(server, captured));

  // Claimed BEFORE applying, so a mid-apply throw still leaves every registration that landed
  // reachable and removable — the same reason loadAndRegisterPlugin takes `applied` from its caller.
  //
  // PART OF THE CONTRACT, and the host has to know it: a `sandbox/activate` that FAILS here leaves
  // the id claimed, because what it left behind is half-registered rather than absent. The host's
  // recovery is `sandbox/deactivate`, not a second activate — a retry gets "already active", which
  // is a truthful answer to the wrong question.
  const applied = createAppliedRegistrations();
  loadedPlugins.set(pluginId, { rootDir, applied });
  await applyCapturedRegistrations(server, captured, applied);

  return { pluginId, capabilities: advertise(captured) };
}

function removeAll(
  kind: string,
  entries: TrackedRegistration[],
  failures: Array<{ kind: string; name: string; reason: string }>,
): number {
  let removed = 0;
  for (const entry of entries) {
    if (!entry.handle) {
      failures.push({ kind, name: entry.name, reason: 'registration returned no removal handle' });
      continue;
    }
    try {
      entry.handle.remove();
      removed += 1;
    } catch (error) {
      failures.push({ kind, name: entry.name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return removed;
}

/**
 * Stop holding a plugin. Housekeeping, not enforcement — §6 is explicit that the host-side removal
 * is what makes deactivate true, and that if this child ignored the message no capability would be
 * served regardless.
 */
export function deactivatePlugin(params: SandboxDeactivateParams): SandboxDeactivateResult {
  const { pluginId } = params;
  const loaded = loadedPlugins.get(pluginId);
  if (!loaded) {
    throw new Error(`Plugin '${pluginId}' is not active in this sandbox`);
  }

  const removalFailures: Array<{ kind: string; name: string; reason: string }> = [];
  const removed = {
    tools: removeAll('tool', loaded.applied.tools, removalFailures),
    resources: removeAll('resource', loaded.applied.resources, removalFailures),
    prompts: removeAll('prompt', loaded.applied.prompts, removalFailures),
  };
  loadedPlugins.delete(pluginId);

  return { pluginId, removed, removalFailures };
}

/**
 * Build the child's server with both administrative methods installed.
 *
 * Exported separately from `main` so a test can drive the same object graph the real entry point
 * builds, and so the priming above is provably part of construction rather than of startup.
 */
export function createSandboxServer(): McpServer {
  const server = new McpServer(
    { name: SANDBOX_SERVER_NAME, version: APP_VERSION },
    {
      capabilities: {
        // listChanged is declared but the host does NOT forward these verbatim (§3.6): the
        // advertised capability set is the host's business, and forwarding the child's would let a
        // compromised child announce capabilities the gate had disabled.
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
    },
  );

  primeCapabilityHandlers(server);

  // Namespaced under `sandbox/` so they cannot be confused with MCP methods (§3.2). Registered on
  // the underlying Server because McpServer's surface only covers protocol methods.
  server.server.setRequestHandler(SandboxActivateRequestSchema, (request) => activatePlugin(server, request.params));
  server.server.setRequestHandler(SandboxDeactivateRequestSchema, (request) => deactivatePlugin(request.params));

  return server;
}

export async function main(): Promise<void> {
  // FIRST, before the server exists and long before any plugin is loaded: nothing may reach the
  // framing channel except this transport.
  const protocolChannel = isolateProtocolChannel();

  const server = createSandboxServer();
  const transport = new StdioServerTransport(process.stdin, protocolChannel);

  // The pipe closing is the signal in BOTH directions (§4.3). The host reads it as a crash; this
  // process reads it as "the host is gone" and leaves rather than lingering with plugins loaded and
  // nobody to serve.
  transport.onclose = () => {
    process.exit(0);
  };

  process.on('uncaughtException', (error: Error) => {
    console.error(`[${SANDBOX_SERVER_NAME}] uncaught: ${error.stack ?? error.message}`);
    // Exit deliberately rather than leaving a wedged child: the host's crash detection is the pipe
    // closing, so a process that survives in an unknown state is worse than one that dies visibly.
    process.exit(1);
  });

  await server.connect(transport);
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(`[${SANDBOX_SERVER_NAME}] failed to start: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
