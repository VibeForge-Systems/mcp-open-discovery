/**
 * THE HOST/SANDBOX IPC CONTRACT. One module, imported by BOTH sides.
 *
 * docs/PLUGIN_SANDBOX_DESIGN.md §3 is the specification; this file is its executable form. It is
 * deliberately the only place either side learns the shape of a message, because the failure this
 * whole boundary exists to prevent is a structured thing arriving as prose (§3.3). Two independent
 * definitions of "what `denied` looks like on the wire" is exactly how that regression gets in:
 * one side stops sending a field, the other side keeps reading it as undefined, and a permission
 * refusal quietly becomes an anonymous tool failure again.
 *
 * WHAT IS NOT HERE, AND WHY. There is no framing, no request correlation and no error encoding in
 * this file. §3.1 settles that: the child runs an `McpServer` over stdio and the host holds an MCP
 * client, so JSON-RPC framing, id correlation and error shape are the SDK's, already implemented on
 * both sides and already exercised by testing/test_conformance_harness.js. The only additions are
 * the two administrative methods below, namespaced under `sandbox/` so they cannot be mistaken for
 * MCP methods (§3.2).
 *
 * WHY ZOD SCHEMAS AND NOT BARE INTERFACES. The SDK's `setRequestHandler` takes a zod schema and
 * derives the method name from its `method` literal, so the child needs real schemas regardless.
 * Exporting them means the host parses replies with the SAME schema the child answers to, and a
 * field one side stops sending fails at the parse rather than surfacing as `undefined` three
 * layers away.
 */

import { z } from 'zod';

import type { PermissionDenial } from '../types/tool.types';
import {
  SANDBOX_MAX_DESCRIPTION_LENGTH,
  SANDBOX_MAX_NAME_LENGTH,
  SANDBOX_MAX_PROMPTS,
  SANDBOX_MAX_RESOURCES,
  SANDBOX_MAX_TITLE_LENGTH,
  SANDBOX_MAX_TOOLS,
  SANDBOX_MAX_URI_LENGTH,
} from './limits';

/**
 * Load a plugin bundle from a path the child can already read, and return what it registered.
 *
 * CARRIES A PATH, NEVER CODE (§3.2). The child reads the bundle itself, out of a directory inside
 * its own grant. A host that shipped plugin source over the pipe would make the permission model
 * meaningless — whatever the child was granted would be irrelevant if the host could hand it
 * arbitrary code to run.
 */
export const SANDBOX_ACTIVATE_METHOD = 'sandbox/activate';

/** Drop a plugin's registrations inside the child. Housekeeping only — see §6. */
export const SANDBOX_DEACTIVATE_METHOD = 'sandbox/deactivate';

/**
 * A JSON Schema as it crosses the wire.
 *
 * Input schemas are zod objects in-process and cannot cross a process boundary, so the child
 * converts with the SDK's own converter (zod-to-json-schema underneath) and the host reconstitutes
 * — §10 question 1, ratified 2026-08-19. The ratified TWO-LAYER property holds and is what
 * makes this shape safe: the host's copy exists so the SDK will accept the registration and is NOT
 * the enforcement, while the CHILD re-validates with the real zod schema at execution.
 *
 * The ratified MECHANISM does not: the host does not promote json-schema-to-zod, because that
 * package returns generated SOURCE and using it would put `new Function` over child-derived text
 * inside the host. `src/sandbox/schema-bridge.ts` converts directly instead, and its header carries
 * the measurement. Flagged for re-ratification rather than settled here.
 */
export type JsonSchema = Record<string, unknown>;

const jsonSchema = z.record(z.string(), z.unknown());

// --- host -> child: sandbox/activate ---------------------------------------------------------

export const SandboxActivateRequestSchema = z.object({
  method: z.literal(SANDBOX_ACTIVATE_METHOD),
  params: z.object({
    /** The host's identity for this plugin. Echoed back, and the key `sandbox/deactivate` takes. */
    pluginId: z.string().min(1),
    /**
     * ABSOLUTE path to the plugin bundle root (the directory holding mcp-plugin.json).
     *
     * Absolute because the child must not resolve against its own cwd: the grant set is computed
     * by the host before spawn (§4.2) and names absolute paths, so a relative path would be
     * checked against one thing and granted for another.
     */
    rootDir: z.string().min(1),
  }),
});

// The bounds are in the schema because the host parses the child's answer with it. What a name may BE,
// and how large a schema may be, is decided in advertisement-policy.ts.
const capabilityName = z.string().max(SANDBOX_MAX_NAME_LENGTH);
const capabilityTitle = z.string().max(SANDBOX_MAX_TITLE_LENGTH);
const capabilityDescription = z.string().max(SANDBOX_MAX_DESCRIPTION_LENGTH);

export const SandboxToolAdvertisementSchema = z.object({
  name: capabilityName,
  title: capabilityTitle.optional(),
  description: capabilityDescription.optional(),
  /** Absent when the plugin registered the tool without one. */
  inputSchema: jsonSchema.optional(),
  outputSchema: jsonSchema.optional(),
  annotations: z.record(z.string(), z.unknown()).optional(),
});

export const SandboxResourceAdvertisementSchema = z.object({
  name: capabilityName,
  /** Set for a static resource. */
  uri: z.string().max(SANDBOX_MAX_URI_LENGTH).optional(),
  /**
   * Set for a template. The SDK's `ResourceTemplate` is a live object with callbacks on it, so
   * only its uriTemplate string crosses; the host rebuilds a template around its proxy reader.
   */
  uriTemplate: z.string().max(SANDBOX_MAX_URI_LENGTH).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const SandboxPromptAdvertisementSchema = z.object({
  name: capabilityName,
  title: capabilityTitle.optional(),
  description: capabilityDescription.optional(),
  /** The prompt's argsSchema, converted the same way a tool's inputSchema is. */
  argsSchema: jsonSchema.optional(),
});

/**
 * What one plugin registered, as plain data.
 *
 * This is the crux of §2 restated on the wire: `CapturedRegistrations.handler` is a live function
 * reference, and a live function reference cannot cross a process boundary. So the child sends
 * `name` and `config` only, and the host synthesizes a handler that forwards `tools/call` back
 * over this same connection (§5).
 */
export const SandboxCapabilityAdvertisementSchema = z.object({
  tools: z.array(SandboxToolAdvertisementSchema).max(SANDBOX_MAX_TOOLS),
  resources: z.array(SandboxResourceAdvertisementSchema).max(SANDBOX_MAX_RESOURCES),
  prompts: z.array(SandboxPromptAdvertisementSchema).max(SANDBOX_MAX_PROMPTS),
});

export const SandboxActivateResultSchema = z
  .object({
    pluginId: z.string(),
    capabilities: SandboxCapabilityAdvertisementSchema,
    /**
     * Whether the entry exports `deactivatePlugin`. All it decides is whether a shutdown asks the child
     * to run it, and how long a deactivation waits for the child.
     */
    deactivationHook: z.boolean().optional(),
  })
  .passthrough();

// --- host -> child: sandbox/deactivate -------------------------------------------------------

export const SandboxDeactivateRequestSchema = z.object({
  method: z.literal(SANDBOX_DEACTIVATE_METHOD),
  params: z.object({
    pluginId: z.string().min(1),
  }),
});

export const SandboxDeactivateResultSchema = z
  .object({
    pluginId: z.string(),
    removed: z.object({
      tools: z.number(),
      resources: z.number(),
      prompts: z.number(),
    }),
    /**
     * Registrations the child could not reverse, reported rather than dropped — the same judgement
     * `AppliedRegistrations` makes host-side. An unreversed registration inside the child is not a
     * capability anyone can reach (the host-side removal is what makes deactivate true, §6), but it
     * IS a plugin the child is still holding, and silence about it is how a leak becomes invisible.
     */
    removalFailures: z.array(z.object({ kind: z.string(), name: z.string(), reason: z.string() })),
    /** Why the plugin's deactivation hook failed. Absent when it succeeded or there is none. */
    hookFailure: z.string().optional(),
  })
  .passthrough();

export type SandboxActivateParams = z.infer<typeof SandboxActivateRequestSchema>['params'];
export type SandboxDeactivateParams = z.infer<typeof SandboxDeactivateRequestSchema>['params'];
export type SandboxToolAdvertisement = z.infer<typeof SandboxToolAdvertisementSchema>;
export type SandboxResourceAdvertisement = z.infer<typeof SandboxResourceAdvertisementSchema>;
export type SandboxPromptAdvertisement = z.infer<typeof SandboxPromptAdvertisementSchema>;
export type SandboxCapabilityAdvertisement = z.infer<typeof SandboxCapabilityAdvertisementSchema>;
export type SandboxActivateResult = z.infer<typeof SandboxActivateResultSchema>;
export type SandboxDeactivateResult = z.infer<typeof SandboxDeactivateResultSchema>;

// --- errors ------------------------------------------------------------------------------------

/**
 * A tool result as it crosses the boundary.
 *
 * `denied` is a plain object of strings, so it crosses as ordinary `structuredContent` with no
 * special handling — which is §3.3's argument for putting it there rather than in a side channel.
 * The type is IMPORTED from the host's tool.types rather than restated, so the two cannot drift:
 * a field added host-side that the child never sends would not typecheck here.
 *
 * The failure mode this shape exists to prevent is an EXCEPTION crossing the boundary. A thrown
 * Error does not serialize — `err.code`, `err.permission` and `err.resource` are gone the moment it
 * becomes a JSON-RPC error string — which is why classification happens in the child (§3.4) while
 * those properties are still live, and why what arrives here is always a normal result.
 */
export interface SandboxToolResultStructuredContent {
  error?: string;
  denied?: PermissionDenial;
  [key: string]: unknown;
}

/**
 * The outcome of a call that was in flight when the sandbox died (§3.5, ratified 2026-08-19).
 *
 * DISTINCT FROM A DENIAL ON PURPOSE, and distinct from an ordinary failure. Three different things
 * have to stay tellable apart by a machine:
 *
 *   `denied`   the runtime refused a syscall. The call did not happen. Actionable: grant or don't.
 *   an error   the tool ran and failed. The call happened.
 *   this       nobody knows. The child died mid-call and the host cannot tell whether the side
 *              effect landed, so it reports the uncertainty truthfully instead of guessing.
 *
 * AND IT IS NOT A RETRY SIGNAL. §3.5 is explicit: the host does not retry, because a tool that had
 * already executed a side effect before the crash would execute it twice and the host cannot know
 * whether it had. `outcome: 'unknown'` is the machine-readable statement of that; any caller that
 * treats "error" as "safe to retry" is wrong here, which is the open question §10.4 raised.
 */
export const SANDBOX_OUTCOME_UNKNOWN_CODE = 'ERR_SANDBOX_OUTCOME_UNKNOWN';

/** A reason for which the host itself kills the child. */
export interface SandboxHostStop {
  code: string;
  message: string;
}

/** The child sent one message larger than the host reads. */
export const SANDBOX_MESSAGE_TOO_LARGE_CODE = 'ERR_SANDBOX_MESSAGE_TOO_LARGE';

export interface SandboxOutcomeUnknown {
  code: typeof SANDBOX_OUTCOME_UNKNOWN_CODE;
  /** Which sandbox died, for an operator staring at more than one. */
  sandbox: string;
  /** The call that was in flight. */
  tool: string;
  outcome: 'unknown';
  /** Why the host itself ended the child, when it did. */
  cause?: string;
}

/**
 * The result the HOST returns for a call the sandbox death interrupted.
 *
 * Lives here, in the shared contract, rather than host-side, so the host stage cannot invent a
 * second shape for it. Structurally parallel to `buildErrorResponse`'s denial branch — isError with
 * the machine-readable object beside the human text — because that is the pattern PR #56
 * established and a second convention for the same job is one more thing to get wrong.
 */
export function buildSandboxOutcomeUnknownResult(
  sandbox: string,
  tool: string,
  cause?: SandboxHostStop | null,
): {
  resultType: 'complete';
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: { error: string; sandbox: SandboxOutcomeUnknown };
} {
  const text =
    `Sandbox '${sandbox}' exited while '${tool}' was in flight. ` +
    `The outcome of this call is UNKNOWN: it may have completed, and it has NOT been retried.` +
    (cause ? ` The host stopped the sandbox: ${cause.message}` : '');
  return {
    resultType: 'complete',
    isError: true,
    content: [{ type: 'text', text }],
    structuredContent: {
      error: text,
      sandbox: {
        code: SANDBOX_OUTCOME_UNKNOWN_CODE,
        sandbox,
        tool,
        outcome: 'unknown',
        ...(cause ? { cause: cause.code } : {}),
      },
    },
  };
}

/**
 * A capability the HOST refused to proxy (§6).
 *
 * NOT A WIRE MESSAGE, and it is here anyway, for the reason `buildSandboxOutcomeUnknownResult` is:
 * this file is the single place either side learns what a structured sandbox outcome looks like,
 * and a second convention for "the call did not happen" is one more thing for a caller to get
 * wrong. §3.3's failure mode — a structured thing arriving as prose — does not care which side of
 * the boundary invented the prose.
 *
 * FOUR THINGS NOW HAVE TO STAY TELLABLE APART BY A MACHINE, and this is the fourth:
 *
 *   `denied`   the runtime refused a syscall inside the child. Actionable: grant, or don't.
 *   an error   the tool ran and failed.
 *   `unknown`  the child died mid-call; nobody knows whether the side effect landed.
 *   this       the HOST declined to ask. The child was never told, is still holding the plugin,
 *              and would still serve the call — the asymmetry §6 exists to create.
 *
 * Its code is deliberately outside `RUNTIME_REFUSAL_CODES`: an operator who reads a withheld
 * capability as a permission problem grants a permission that changes nothing, because the refusal
 * never reached the runtime.
 */
export const SANDBOX_CAPABILITY_WITHHELD_CODE = 'ERR_SANDBOX_CAPABILITY_WITHHELD';

export type SandboxCapabilityKind = 'tool' | 'resource' | 'prompt';

/**
 * Why the host declined.
 *
 * `disabled`    the operator gated this ONE capability; the plugin's others still proxy.
 * `deactivated` the whole plugin is withdrawn, so nothing of it proxies.
 *
 * Both are the host's own state. Neither is anything the child was asked about.
 */
export type SandboxWithholdReason = 'disabled' | 'deactivated';

export interface SandboxCapabilityWithheld {
  code: typeof SANDBOX_CAPABILITY_WITHHELD_CODE;
  /** Which sandbox, for an operator staring at more than one. */
  sandbox: string;
  pluginId: string;
  kind: SandboxCapabilityKind;
  name: string;
  reason: SandboxWithholdReason;
  /** The call did not happen. Nothing ran, nowhere. */
  outcome: 'refused';
}

export interface SandboxWithholdDetails {
  sandbox: string;
  pluginId: string;
  kind: SandboxCapabilityKind;
  name: string;
  reason: SandboxWithholdReason;
}

/**
 * One wording, shared by the tool result and the thrown form.
 *
 * `resources/read` and `prompts/get` can only fail by throwing, so the refusal has two carriers.
 * Writing the sentence twice is how they drift, and an operator correlating a log line with a
 * client-visible message is exactly who pays for that.
 */
export function sandboxCapabilityWithheldMessage(details: SandboxWithholdDetails): string {
  const because =
    details.reason === 'deactivated'
      ? `plugin '${details.pluginId}' is deactivated`
      : `${details.kind} '${details.name}' is disabled for plugin '${details.pluginId}'`;
  return (
    `The host refused to proxy ${details.kind} '${details.name}' into sandbox '${details.sandbox}': ${because}. ` +
    `The call was NOT forwarded, and the sandbox was not consulted.`
  );
}

/**
 * The result the HOST returns for a tool call it declined to proxy.
 *
 * Structurally parallel to `buildSandboxOutcomeUnknownResult` — `isError` with the machine-readable
 * object beside the human text — because that is the pattern PR #56 established.
 */
export function buildSandboxCapabilityWithheldResult(details: SandboxWithholdDetails): {
  resultType: 'complete';
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: { error: string; sandbox: SandboxCapabilityWithheld };
} {
  const text = sandboxCapabilityWithheldMessage(details);
  return {
    resultType: 'complete',
    isError: true,
    content: [{ type: 'text', text }],
    structuredContent: {
      error: text,
      sandbox: { code: SANDBOX_CAPABILITY_WITHHELD_CODE, ...details, outcome: 'refused' },
    },
  };
}

/**
 * A call that finished in the child with an answer larger than the host relays. The call DID happen;
 * only its answer is gone.
 */
export const SANDBOX_RESULT_TOO_LARGE_CODE = 'ERR_SANDBOX_RESULT_TOO_LARGE';

export function sandboxResultTooLargeMessage(sandbox: string, operation: string, limit: number): string {
  return (
    `The answer to '${operation}' from sandbox '${sandbox}' is larger than ${limit} bytes and was discarded. ` +
    'The call itself completed. Ask for less, for example with a filter or a smaller page.'
  );
}

export function buildSandboxResultTooLargeResult(
  sandbox: string,
  tool: string,
  limit: number,
): {
  resultType: 'complete';
  isError: true;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: {
    error: string;
    sandbox: {
      code: typeof SANDBOX_RESULT_TOO_LARGE_CODE;
      sandbox: string;
      tool: string;
      outcome: 'completed';
      limit: number;
    };
  };
} {
  const text = sandboxResultTooLargeMessage(sandbox, tool, limit);
  return {
    resultType: 'complete',
    isError: true,
    content: [{ type: 'text', text }],
    structuredContent: {
      error: text,
      sandbox: { code: SANDBOX_RESULT_TOO_LARGE_CODE, sandbox, tool, outcome: 'completed', limit },
    },
  };
}

/**
 * Where a `sandbox` field that the CHILD put in a result's `structuredContent` is moved to.
 *
 * `structuredContent.sandbox` is how the host states what became of a call (the three codes above), so
 * only the host may write it. The plugin's own data is kept, under a name that says whose it is.
 */
export const SANDBOX_CHILD_FIELD = 'sandbox_from_plugin';
