/**
 * JSON SCHEMA BACK TO A ZOD SHAPE, HOST-SIDE.
 *
 * docs/PLUGIN_SANDBOX_DESIGN.md §10 question 1, restated: input schemas cross the boundary as JSON
 * Schema (a zod object is a live object graph and cannot be serialised), but `McpServer` does not
 * accept JSON Schema at registration. So the host must reconstitute. That premise is measured on
 * both SDK versions this branch has had to care about, and it got STRONGER, not weaker:
 *
 *   1.26 (historic)  `registerTool` funnels its config through `normalizeObjectSchema`, which
 *                    either treats the value as a zod RAW SHAPE or passes it through as a zod
 *                    schema. A plain `{type:'object', properties:{…}}` is neither, and what happens
 *                    next is not an error but something worse: normalisation returns undefined and
 *                    `validateToolInput` then calls `safeParseAsync` on a non-schema, so every call
 *                    to that tool dies inside the SDK.
 *   1.30 (INSTALLED) The type says it outright. `server/zod-compat.d.ts`:
 *                      export type AnySchema = z3.ZodTypeAny | z4.$ZodType;
 *                      export type ZodRawShapeCompat = Record<string, AnySchema>;
 *                    and `registerTool<… InputArgs extends undefined | ZodRawShapeCompat | AnySchema>`
 *                    admits nothing else. What was a runtime trap is now a compile error.
 *
 * THE 1.26 NOTE THAT USED TO STAND HERE IS SPENT. `npm ci` has been run: package.json, the lockfile
 * and node_modules now all say 1.30.0, and every sandbox suite in this branch was built and measured
 * against it. `testing/test_sandbox_schema_bridge.js` asserts the premise against whichever SDK is
 * installed, so an install that changes the answer fails there rather than here.
 *
 * WHY THIS IS NOT `json-schema-to-zod`, WHICH IS A RATIFIED DECISION NOT FOLLOWED — SEE §10.
 * The ratified answer to question 1 named that package and stage 3 was asked to promote it. It was
 * not promoted, for a reason found on inspection rather than assumed: **it is a CODE GENERATOR.**
 * `jsonSchemaToZod(schema)` returns the STRING `z.object({ … })` — pinned by a live call in
 * testing/test_sandbox_schema_bridge.js, not asserted here. Using it at runtime therefore means
 * `new Function` over text derived from data the sandboxed child sent: the container evaluating the
 * output of the thing it contains. Its escaping looks careful today; that is not the point. A
 * boundary whose host side evals child-derived text has a hole in it by construction, and adding a
 * runtime dependency to get one is a poor trade against the ~200 lines below.
 *
 * The MEASURED FACT the ratification rests on is not in dispute and is recorded above: the SDK
 * accepts only zod, so the host must convert. That settles WHETHER, not WITH WHAT. If the package
 * ever grows an API that returns a schema instead of source text, the suite's pin fails and this
 * module can be deleted in favour of it.
 *
 * THIS IS NOT THE ENFORCEMENT, AND THAT IS WHAT MAKES A PARTIAL CONVERTER SAFE. Validation is TWO
 * LAYERS and neither substitutes for the other. The child re-validates every call against the
 * plugin's REAL zod schema — pinned by testing/test_sandbox_child_ipc.js ("input is validated in
 * the child against the real zod schema") and end to end by testing/test_sandbox_supervisor.js
 * ("the host forwards what its converted copy cannot check, and the CHILD refuses it"), which is
 * the assertion that fails if anyone ever deletes the child's half as a duplicate of this one.
 * The host's copy exists so the SDK will accept the registration and so `tools/list` describes the
 * tool honestly.
 *
 * So a keyword this converter does not understand degrades to `z.unknown()` — PERMISSIVE, not
 * strict — and is reported. The opposite choice would be the dangerous one: a host copy stricter
 * than the plugin's own schema silently refuses valid calls before they ever reach the child, and
 * the refusal names the wrong culprit. Some constraints are not merely unconverted but INVISIBLE:
 * `.refine()` renders to nothing whatsoever in JSON Schema, so no converter — this one, or a
 * perfect one — could reproduce it. That is a property of the wire format, and it is the whole
 * reason the second layer is not optional.
 *
 * THE SUBSET IS MEASURED, NOT GUESSED. Across the five shared-tier plugins the zod surface in use
 * is: string, number, boolean, enum, array, object, union, literal, any, intersection, with
 * `.describe()`, `.optional()`, `.default()`, `.min()`, `.max()`, `.int()`, `.regex()`,
 * `.nullable()` and `.passthrough()`. Everything in that list round-trips below; the round trip
 * itself is asserted in testing/test_sandbox_schema_bridge.js against the SDK's OWN renderer, which
 * is the only definition of "correct" that matters here.
 *
 * WHO WROTE THE SCHEMA DECIDES HOW MUCH OF IT THE HOST WILL RUN — see `SchemaProfile` below. Every
 * routed plugin today is a first-party builtin, so `trusted` is what actually executes; the
 * `untrusted` profile exists for the tier that does not exist yet
 * (docs/archive/PLUGIN_SANDBOX_TIER3_DESIGN.md §4.6, stage 4) and has no caller in this tree.
 */

import { z } from 'zod';

import type { JsonSchema } from './protocol';

/** A zod raw shape: what `registerTool({inputSchema})` and `registerPrompt({argsSchema})` take. */
export type ZodRawShape = Record<string, z.ZodTypeAny>;

/** Called with a human-readable note whenever a node degrades to `z.unknown()`. */
export type UnsupportedReporter = (note: string) => void;

/**
 * HOW MUCH OF A SCHEMA THE HOST IS WILLING TO RUN ON ITS AUTHOR'S BEHALF.
 *
 * `trusted` is what this module did before the profile existed, and it is what every caller in this
 * tree gets, because every routed plugin is a first-party builtin whose source sits in
 * `plugins/src`. ONE THING CHANGED FOR IT TOO and pretending otherwise would be the overstatement
 * in the other direction: duplicate entries in a `type` array are dropped before the rewrite in
 * `convertNode`, under BOTH profiles, because that is the amplifier itself rather than a policy
 * about who wrote the schema. JSON Schema forbids such duplicates and no zod renderer emits them —
 * measured: not one rendered input or prompt schema of the eleven builtins has a `type` array at
 * all, so the drop has nothing to remove under either profile — so nothing in this tree moves, but
 * "no schema in this tree" is not the same sentence as "byte-for-byte", and this file is the wrong
 * place to blur them. `untrusted` is the profile named by `CellPlan.schemaProfile` in
 * docs/archive/PLUGIN_SANDBOX_TIER3_DESIGN.md §4.2 for a tenant whose whole premise is that nobody
 * read its code. Nothing selects it yet. It lands before the tier it protects rather than with it, so that
 * the tier is a routing change against a mechanism already measured, not a mechanism and a routing
 * change measured together.
 *
 * The three differences are `pattern` (see `buildString`), a bound on nesting DEPTH and a bound on
 * the NUMBER OF NODES converted (both in `convertNode`). All three are the same PERMISSIVE
 * degradation this module already chose for a keyword it does not understand, and all three are
 * reported, because an operator told a tool is imprecise needs to know which part of it is.
 *
 * DEPTH ALONE WAS NOT ENOUGH, AND THE FIRST VERSION OF THIS PROFILE SHIPPED BELIEVING IT WAS. A
 * bound on depth bounds how FAR the recursion goes, not how MUCH of it there is, and the type-array
 * rewrite in `convertNode` re-converts a whole node once per entry in `type` — so every level
 * MULTIPLIES the level below it and the cost is exponential in the size of the advertisement, not
 * linear in it. Measured against the built converter on Node 22.22.1, entirely INSIDE a depth bound
 * of 32 and therefore reporting nothing at all:
 *
 *   type:['object' x3] nested 10 deep    817 bytes advertised    900 ms of host CPU
 *   type:['object' x3] nested 12 deep    965 bytes advertised     13 s of host CPU
 *   type:['object' x4] nested 12 deep   1073 bytes advertised    heap exhausted, process aborted
 *
 * A kilobyte that kills the process is worse than the 25-second regex this profile was written to
 * stop, so the node budget is not an optional third mechanism — without it the other two do not add
 * up to the property they were meant to establish.
 *
 * WHAT `untrusted` COSTS, STATED PLAINLY, because it breaks an invariant this file argues for two
 * hundred lines further down. `tools/list` for an untrusted plugin no longer describes its tool
 * byte-identically to the same source in-process: the `pattern` key is gone from the advertisement.
 * That is a loss of PRECISION in a description, not a loss of enforcement — the child still holds
 * the plugin's real zod schema and still refuses what it refuses. Nothing becomes callable that was
 * not callable before.
 *
 * HOW MUCH PRECISION, MEASURED: none on any schema that can be routed today. Converting every
 * rendered input and prompt schema of the eleven builtins under `untrusted` reports one note per
 * author-written `pattern` and nothing else: 14 notes, on the only 10 schemas whose output differs
 * from `trusted`. They are `key_id` and `reason` in two registry-tools tools, and `node` and `vmid`
 * in the eight proxmox tools that take them. The deepest schema is 2 and the largest is 12 nodes, so
 * neither bound is reached. Neither plugin can be routed: registry-tools is not a shared-tier plugin
 * (`SHARED_TIER_PLUGINS` in grants.ts), and proxmox is refused by code (`DATA_DIR_BLOCKED` in
 * src/plugins/plugin-tier.ts). On every schema of the plugins that can be routed (prompts,
 * openapi-bridge with no specification loaded, and zabbix), the two profiles give byte-identical
 * output and zero notes. So the difference between the profiles is still invisible on every schema
 * that reaches this converter, which is exactly what a mechanism that lands before its tenant should
 * look like.
 */
export type SchemaProfile = 'trusted' | 'untrusted';

/** Options for {@link jsonSchemaToZodShape}. `profile` defaults to `trusted`. */
export interface SchemaBridgeOptions {
  report?: UnsupportedReporter;
  profile?: SchemaProfile;
}

/**
 * MEASURED, NOT GUESSED, like the keyword subset above, and measured on the real corpus rather than
 * on a fixture. Rendering every input, output and prompt schema of all eleven builtin plugins — 82
 * schemas — and walking the result the way `convertNode` walks it gives a maximum depth of **2**
 * (`memory-cmdb/mcp_od_memory_set`; the deepest JSON nesting is 4, at
 * `credentials/mcp_od_credentials_add`, but two of those levels are `properties` containers this
 * function does not recurse through). 32 is sixteen times the deepest thing this repository has ever
 * shipped.
 *
 * THE OTHER END IS MEASURED TOO, AND IT IS NOT A NUMBER — IT IS A RANGE, which is the whole reason
 * the bound is where it is rather than just under the crash. Past some depth the unbounded recursion
 * raises `RangeError: Maximum call stack size exceeded`; `activatePluginCapabilities` catches it and
 * the activation fails, so it is bounded, but a stack overflow is a poor way to say "that schema is
 * absurd" and it is the untrusted producer who picks the number. Binary-searching that threshold
 * against the built converter on Node 22.22.1, in ONE process:
 *
 *   first search, cold                       RangeError at 1718
 *   same search again, 200 frames deeper     RangeError at 5844
 *   same search again, 600 frames deeper     RangeError at 5597
 *
 * It MOVES BY A FACTOR OF THREE inside a single process, because once V8 has optimised `convertNode`
 * its frames are smaller — so the threshold depends on the Node version, on the stack above the call
 * AND on how warm the converter is. Earlier notes on this branch recorded 1592 and 1749; both are
 * points in that range rather than contradictions, and a single number was the wrong thing to write
 * down. 32 is nowhere near the bottom of the range on purpose.
 */
const UNTRUSTED_MAX_DEPTH = 32;

/**
 * HOW MANY NODES `convertNode` WILL VISIT AT ALL, under `untrusted`, across one whole conversion.
 *
 * MEASURED AGAINST THE SAME CORPUS as the depth bound and by the same walk: the largest advertised
 * schema the eleven builtin plugins ship is **12** `convertNode` nodes
 * (`credentials/mcp_od_credentials_add`), and the median is far below that. 1000 is more than eighty
 * times the largest thing in this tree, which is the same kind of headroom the depth bound has.
 *
 * WHY A BUDGET AND NOT A SIZE CHECK. The host has already parsed the advertisement, so its byte size
 * is not the cost; the cost is how many zod schemas get built out of it, and the type-array rewrite
 * makes those two quantities exponentially different (see `SchemaProfile`). Counting the thing that
 * actually costs — node conversions — bounds the work no matter which recursion route inflates it,
 * whereas a byte cap would have to guess the inflation factor and would be wrong for the next route
 * somebody adds.
 *
 * THE BUDGET IS PER CALL, NOT PER NODE, and it is spent, not restored: `jsonSchemaToZodShape` hands
 * each conversion its own counter, so one enormous tool cannot make the next tool's schema convert
 * less precisely.
 */
const UNTRUSTED_MAX_NODES = 1000;

/** What a profile actually changes. Assembled into a `ConversionContext` per call. */
interface ProfileLimits {
  /** Compile `pattern` into a host-side regex at all. */
  readonly compilePattern: boolean;
  /** Deepest `convertNode` recursion before a node degrades to `z.unknown()`. */
  readonly maxDepth: number;
  /** Total `convertNode` visits across one conversion before the rest degrades to `z.unknown()`. */
  readonly maxNodes: number;
}

const SCHEMA_PROFILES: Record<SchemaProfile, ProfileLimits> = {
  // Infinity rather than a large number on purpose: the trusted profile must not merely be
  // generous, it must be UNCHANGED, and a comparison against Infinity is never true.
  trusted: { compilePattern: true, maxDepth: Number.POSITIVE_INFINITY, maxNodes: Number.POSITIVE_INFINITY },
  untrusted: { compilePattern: false, maxDepth: UNTRUSTED_MAX_DEPTH, maxNodes: UNTRUSTED_MAX_NODES },
};

/** Carried down the recursion so a profile decision is read at the node it applies to. */
interface ConversionContext extends ProfileLimits {
  readonly report: UnsupportedReporter;
  /**
   * The one mutable thing in the context, because a budget that is not spent is not a budget. The
   * `reported` flag is what keeps a spent budget from emitting one note per remaining node: the
   * operator needs to be told once, at the node where the host stopped converting, not ten thousand
   * times. The object is shared by every frame of one `jsonSchemaToZodShape` call and by nothing
   * else — see `UNTRUSTED_MAX_NODES`.
   */
  readonly budget: { remaining: number; reported: boolean };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asStringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? (value as string[]) : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** `.describe()` and `.default()`, applied last so they sit on the outermost wrapper. */
function decorate(schema: z.ZodTypeAny, node: Record<string, unknown>): z.ZodTypeAny {
  let result = schema;
  if ('default' in node) {
    // A defaulted property is already absent from `required`, so this is the whole of its
    // optionality. Stacking `.optional()` on top is INVISIBLE in the rendered schema and changes
    // what the host sends: the SDK forwards the parsed arguments, and the optional form parses a
    // missing key back to missing instead of filling in the plugin's declared default.
    result = result.default(node.default as never);
  }
  if (typeof node.description === 'string') {
    result = result.describe(node.description);
  }
  return result;
}

function buildString(node: Record<string, unknown>, pointer: string, ctx: ConversionContext): z.ZodTypeAny {
  let schema = z.string();
  const minLength = asNumber(node.minLength);
  const maxLength = asNumber(node.maxLength);
  if (minLength !== null) {
    schema = schema.min(minLength);
  }
  if (maxLength !== null) {
    schema = schema.max(maxLength);
  }
  if (typeof node.pattern === 'string' && !isFormatOwnPattern(node)) {
    // THE REGEX IS THE SCHEMA AUTHOR'S, AND IT RUNS ON THE HOST'S ONLY THREAD.
    //
    // The argument that used to stand here was: "that is not a NEW exposure — on the in-process
    // path the plugin hands the host SDK its zod schema directly, so the plugin has always chosen
    // the regex the host validates with." That is SOUND, and it is still sound for `prompts` and
    // `openapi-bridge`, whose source is in this repository and whose author is the same person who
    // wrote the host. It is an argument with a PRECONDITION, not an argument about regexes, and the
    // precondition is that somebody read the schema. For a tenant whose entire premise is that
    // nobody did, it says only that BOTH paths are exposed.
    //
    // MEASURED, on Node 22.22.1 with the installed zod:
    //   z.object({q: z.string().regex(/^(a+)+$/)}).parse({q: 'a'.repeat(40) + '!'})
    // did not return in 25 seconds and was killed at the timeout. Node's loop is single-threaded,
    // so that is not one slow tool call: it is every session, every transport, /health and the
    // shutdown handler, for as long as the backtracking runs. The plugin needs no filesystem, no
    // environment, no network and no write to do it — which is to say the containment tier this
    // module will sit behind cannot prevent it, because nothing it withholds is involved.
    //
    // So the untrusted profile does not compile it. The cost is one key missing from `tools/list`,
    // and the child still validates the argument against the plugin's real zod schema — the layer
    // this module's header calls "not optional" and where enforcement actually lives. Bounding the
    // running time instead was considered and is not available: there is no way to interrupt a
    // regex mid-match on this thread, which is the whole shape of the problem.
    if (ctx.compilePattern) {
      schema = schema.regex(new RegExp(node.pattern));
    } else {
      ctx.report(`${pointer}: pattern not compiled under the untrusted profile; the host copy does not constrain it`);
    }
  }
  return applyFormat(schema, node.format);
}

function applyFormat(schema: z.ZodString, format: unknown): z.ZodString {
  switch (format) {
    case 'email':
      return schema.email();
    case 'uri':
    case 'url':
      return schema.url();
    case 'uuid':
      return schema.uuid();
    case 'date-time':
      return schema.datetime();
    default:
      return schema;
  }
}

/**
 * THE PATTERN A FORMAT RENDERS FOR ITSELF IS THE FORMAT'S, NOT THE AUTHOR'S.
 *
 * zod 4 renders `.email()`, `.uuid()` and `.datetime()` as `format` PLUS a `pattern` holding zod's
 * own regex for that format; zod 3 rendered the format alone. `applyFormat` rebuilds that check from
 * the host's zod, so also treating the pattern as an author regex is wrong under both profiles:
 * `trusted` compiles the same check twice and the copy renders `allOf: [{pattern}, {pattern}]`
 * where the plugin advertised one `pattern`, and `untrusted` reports a constraint dropped that the
 * format still enforces.
 *
 * Recognised by exact text against what the host's own zod renders for each format, computed once
 * here for the formats `applyFormat` knows. Nothing child-supplied is compiled to decide it, and a
 * pattern that differs by one character is the author's and takes the path above.
 */
const FORMAT_OWN_PATTERNS: ReadonlyMap<string, string> = new Map(
  ['email', 'uri', 'url', 'uuid', 'date-time'].flatMap((format): [string, string][] => {
    const { pattern } = z.toJSONSchema(applyFormat(z.string(), format), { io: 'input' }) as { pattern?: unknown };
    return typeof pattern === 'string' ? [[format, pattern]] : [];
  }),
);

function isFormatOwnPattern(node: Record<string, unknown>): boolean {
  return typeof node.format === 'string' && FORMAT_OWN_PATTERNS.get(node.format) === node.pattern;
}

function buildNumber(node: Record<string, unknown>, integer: boolean): z.ZodTypeAny {
  let schema = integer ? z.number().int() : z.number();
  const minimum = asNumber(node.minimum);
  const maximum = asNumber(node.maximum);
  const exclusiveMinimum = asNumber(node.exclusiveMinimum);
  const exclusiveMaximum = asNumber(node.exclusiveMaximum);
  const multipleOf = asNumber(node.multipleOf);
  if (minimum !== null) {
    schema = schema.min(minimum);
  }
  if (maximum !== null) {
    schema = schema.max(maximum);
  }
  if (exclusiveMinimum !== null) {
    schema = schema.gt(exclusiveMinimum);
  }
  if (exclusiveMaximum !== null) {
    schema = schema.lt(exclusiveMaximum);
  }
  if (multipleOf !== null) {
    schema = schema.multipleOf(multipleOf);
  }
  return schema;
}

function buildEnum(values: unknown[], pointer: string, ctx: ConversionContext): z.ZodTypeAny {
  const strings = asStringArray(values);
  if (strings && strings.length > 0) {
    return z.enum(strings as [string, ...string[]]);
  }
  const literals = values.map((value) => z.literal(value as never));
  if (literals.length === 0) {
    ctx.report(`${pointer}: empty enum`);
    return z.unknown();
  }
  const [first, second, ...rest] = literals;
  if (!second) {
    return first as z.ZodTypeAny;
  }
  return z.union([first as z.ZodTypeAny, second, ...rest]);
}

function buildUnion(members: unknown[], pointer: string, ctx: ConversionContext, memberDepth: number): z.ZodTypeAny {
  const converted = members.map((member, index) => convertNode(member, `${pointer}/${index}`, ctx, memberDepth));
  const [first, second, ...rest] = converted;
  if (!first) {
    ctx.report(`${pointer}: empty union`);
    return z.unknown();
  }
  if (!second) {
    return first;
  }
  return z.union([first, second, ...rest]);
}

/**
 * One JSON Schema node to one zod schema.
 *
 * `pointer` exists only for the report: a tool with twelve properties needs the message to say
 * WHICH one degraded, or the operator is told something is imprecise and not where.
 *
 * `depth` counts levels of THIS function, not of the JSON: the shape at the top is depth 0 and each
 * property, item, union member, `allOf` term and `additionalProperties` schema below it is one
 * deeper. See `UNTRUSTED_MAX_DEPTH` for why the bound is where it is and what happens without one.
 *
 * The other bound is on the number of VISITS, not the depth of them, and it is carried on
 * `ctx.budget` rather than in a parameter for the reason that makes it necessary at all: the work
 * this function does is not a function of where it is in the tree. See `UNTRUSTED_MAX_NODES`.
 */
function convertNode(node: unknown, pointer: string, ctx: ConversionContext, depth: number): z.ZodTypeAny {
  if (ctx.budget.remaining <= 0) {
    // THE DEPTH BOUND ABOVE IS ABOUT HOW FAR; THIS IS ABOUT HOW MUCH, and the second one is the one
    // that stops a kilobyte of advertisement from spending the host's only thread. Reported ONCE,
    // at the first node the host declined to convert: past this point every node in the remainder
    // would report the same thing, and ten thousand identical notes tell an operator less than one.
    // Degrades exactly like the depth bound and for exactly the same reason — see there.
    if (!ctx.budget.reported) {
      ctx.budget.reported = true;
      ctx.report(`${pointer}: more than ${ctx.maxNodes} schema nodes; the host copy stops converting here`);
    }
    return z.unknown();
  }
  ctx.budget.remaining -= 1;

  if (depth > ctx.maxDepth) {
    // DEGRADE, DO NOT REFUSE. §4.6 of the tier-3 design asks for "a named refusal rather than a
    // stack overflow", and this is the named part without the refusal: a throw here would be the
    // STRICTEST possible answer, and the one direction this module's header forbids is a host copy
    // stricter than the plugin's own schema. `z.unknown()` accepts the subtree and forwards it, and
    // the child's copy — which is the enforcement — is unaffected by anything decided here. A
    // schema deep enough to hit this is either a mistake or an attempt, and neither is a reason to
    // fail an activation over a description.
    ctx.report(`${pointer}: nested deeper than ${ctx.maxDepth}; the host copy stops converting here`);
    return z.unknown();
  }

  if (!isRecord(node)) {
    ctx.report(`${pointer}: not a schema object`);
    return z.unknown();
  }

  // `{}` — what the SDK's renderer emits for `z.any()`. Round-tripped deliberately rather than
  // reported: it is not an unsupported keyword, it is the plugin saying "anything".
  if (Object.keys(node).length === 0) {
    return z.any();
  }

  if ('const' in node) {
    return decorate(z.literal(node.const as never), node);
  }

  if (Array.isArray(node.enum)) {
    return decorate(buildEnum(node.enum, pointer, ctx), node);
  }

  const anyOf = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : null;
  if (anyOf) {
    return decorate(buildUnion(anyOf, pointer, ctx, depth + 1), node);
  }

  if (Array.isArray(node.allOf)) {
    const parts = node.allOf.map((member, index) => convertNode(member, `${pointer}/allOf/${index}`, ctx, depth + 1));
    const [first, ...rest] = parts;
    if (!first) {
      ctx.report(`${pointer}: empty allOf`);
      return z.unknown();
    }
    return decorate(
      rest.reduce<z.ZodTypeAny>((left, right) => z.intersection(left, right), first),
      node,
    );
  }

  // A type ARRAY is how the SDK's renderer spells both a nullable and a union of primitives, so it
  // has to be understood in both readings or `z.string().nullable()` comes back as unknown.
  if (Array.isArray(node.type)) {
    // DE-DUPLICATED BEFORE THE REWRITE, AND THIS IS NOT TIDINESS — IT IS THE AMPLIFIER ITSELF.
    // The synthetic members below are the SAME node re-typed, so this is the one recursion route in
    // the file that converts a subtree the advertisement contains ONCE more than once, and
    // `type:['object','object','object']` therefore triples the cost of everything beneath it at
    // every level. That is where the measured 965-bytes-for-13-seconds came from (see
    // `SchemaProfile`). JSON Schema already forbids duplicates — "elements MUST be unique" — and no
    // zod renderer emits them, so this changes nothing any schema in this tree does under either
    // profile, which is why it is not gated on one.
    //
    // IT IS NOT WHY THE NODE BUDGET EXISTS, and the budget is not redundant behind it. This removes
    // the amplifier I could FIND; the budget bounds the work whether or not the next person to add a
    // recursion route notices they added another one. The first version of this profile was wrong in
    // exactly that way — it enumerated the hazards and bounded those — so the mechanism that does
    // not depend on the enumeration being complete is the one that must not be dropped.
    const types = [...new Set(asStringArray(node.type) ?? [])];
    const nonNull = types.filter((entry) => entry !== 'null');
    const nullable = types.length !== nonNull.length;
    // The synthetic members are the SAME node re-typed rather than children of it, so this costs
    // a nullable one level of the depth budget it did not strictly need. Spending it is the safe
    // direction: a re-entry that did not increment could not be shown to terminate by inspection,
    // and the budget it spends is one of thirty-two.
    const built = buildUnion(
      nonNull.map((entry) => ({ ...node, type: entry })),
      pointer,
      ctx,
      depth + 1,
    );
    return decorate(nullable ? built.nullable() : built, node);
  }

  switch (node.type) {
    case 'string':
      return decorate(buildString(node, pointer, ctx), node);
    case 'number':
      return decorate(buildNumber(node, false), node);
    case 'integer':
      return decorate(buildNumber(node, true), node);
    case 'boolean':
      return decorate(z.boolean(), node);
    case 'null':
      return decorate(z.null(), node);
    case 'array': {
      const items = node.items === undefined ? z.any() : convertNode(node.items, `${pointer}/items`, ctx, depth + 1);
      let array = z.array(items);
      const minItems = asNumber(node.minItems);
      const maxItems = asNumber(node.maxItems);
      if (minItems !== null) {
        array = array.min(minItems);
      }
      if (maxItems !== null) {
        array = array.max(maxItems);
      }
      return decorate(array, node);
    }
    case 'object': {
      const shape = shapeFromObjectNode(node, pointer, ctx, depth);
      const object = z.object(shape ?? {});

      // `additionalProperties` HAS THREE READINGS, NOT TWO, and missing the third made this
      // converter STRICTER than the plugin's own schema — the one direction this module's header
      // says it must never take. `z.record(z.string())` renders as
      // `{type:'object', additionalProperties:{type:'string'}}`: a SCHEMA, not `true`. Tested only
      // against `=== true`, that fell through to `z.object({})`, whose strip semantics deleted
      // every key of the argument on its way to the child AND advertised
      // `{properties:{}, additionalProperties:false}` in tools/list — a routed map argument arrived
      // empty and silently, with no report(), while the identical source in-process took it whole.
      //
      //   true            -> unconstrained extra keys: passthrough.
      //   <schema>        -> extra keys constrained by that schema: catchall/record. This arm.
      //   false/undefined -> the SDK's own default rendering for a plain z.object: strip.
      //
      // record() for a bare map and catchall() for a node that ALSO declares properties. Both parse
      // the same; they do not RENDER the same, and the fifth invariant is that a routed capability
      // advertises byte-identically to the same source in-process. `z.record(v)` renders as
      // `{type:'object', additionalProperties:v}` with no `properties` key, which is what the
      // plugin's own `z.record(v)` rendered on its way across the wire; `z.object({}).catchall(v)`
      // would add `properties:{}` and put the two tiers one key apart in tools/list.
      if (isRecord(node.additionalProperties)) {
        const values = convertNode(node.additionalProperties, `${pointer}/additionalProperties`, ctx, depth + 1);
        return decorate(shape === null ? z.record(z.string(), values) : object.catchall(values), node);
      }
      return decorate(node.additionalProperties === true ? object.passthrough() : object, node);
    }
    default:
      ctx.report(`${pointer}: unsupported schema (${JSON.stringify(node).slice(0, 120)})`);
      return z.unknown();
  }
}

function shapeFromObjectNode(
  node: Record<string, unknown>,
  pointer: string,
  ctx: ConversionContext,
  depth: number,
): ZodRawShape | null {
  if (!isRecord(node.properties)) {
    return null;
  }
  const required = new Set(asStringArray(node.required) ?? []);
  const shape: ZodRawShape = {};
  for (const [key, property] of Object.entries(node.properties)) {
    const converted = convertNode(property, `${pointer}/${key}`, ctx, depth + 1);
    // `.default()` already carries the optionality; stacking `.optional()` on it costs the default
    // itself, so the child would be called with the key absent. See `decorate`.
    const hasDefault = isRecord(property) && 'default' in property;
    shape[key] = required.has(key) || hasDefault ? converted : converted.optional();
  }
  return shape;
}

/**
 * The top-level entry point: an advertised JSON Schema to the raw shape `registerTool` wants.
 *
 * Returns undefined when there is nothing to register a schema from — no schema at all, or an
 * object schema with no properties. That is not a failure and must not become `{}`: an EMPTY raw
 * shape is the one input the SDK's `normalizeObjectSchema` refuses to recognise as a shape, and it
 * then tries to `safeParse` the bare object. Undefined means "this tool takes no arguments", which
 * is what an empty property set says.
 *
 * THE SECOND ARGUMENT TAKES EITHER FORM ON PURPOSE. It has always been the reporter, and the
 * profile is a mechanism with no caller: the supervisor's three call sites and the existing suite
 * all want `trusted`, which is what they already had. Widening the parameter rather than replacing
 * it keeps the diff to the thing that changed, and a caller that has a profile to state states it
 * as `{profile, report}` instead.
 */
export function jsonSchemaToZodShape(
  schema: JsonSchema | undefined,
  reportOrOptions?: UnsupportedReporter | SchemaBridgeOptions,
): ZodRawShape | null {
  if (!schema || !isRecord(schema)) {
    return null;
  }
  const options: SchemaBridgeOptions =
    typeof reportOrOptions === 'function' ? { report: reportOrOptions } : (reportOrOptions ?? {});
  const report = options.report ?? (() => {});

  // AN UNRECOGNISED PROFILE RESOLVES TO THE STRICTER ONE, AND THE TYPE IS NOT ENOUGH TO MAKE THAT
  // MOOT. `SchemaProfile` is a compile-time union, but the value is designed to arrive as
  // `CellPlan.schemaProfile` (tier-3 design §4.2) — PERSISTED plan data, which a migration, a
  // hand-edited row or an older writer can put a string in that this build does not know. Indexing
  // the table blind yielded `undefined`, spreading `undefined` contributed nothing, and `maxDepth`
  // came out `undefined` — so `depth > undefined` was false at every node and the bound was simply
  // OFF, silently, on the one input where the host does not know who wrote the schema. Falling back
  // to `untrusted` puts the failure in the safe direction and says so.
  const requested = options.profile ?? 'trusted';
  const known = (SCHEMA_PROFILES as Record<string, ProfileLimits | undefined>)[requested];
  if (!known) {
    report(`#: unrecognised schema profile ${JSON.stringify(requested)}; converting under untrusted`);
  }
  const limits = known ?? SCHEMA_PROFILES.untrusted;

  const ctx: ConversionContext = {
    report,
    ...limits,
    budget: { remaining: limits.maxNodes, reported: false },
  };
  const shape = shapeFromObjectNode(schema, '#', ctx, 0);
  if (!shape || Object.keys(shape).length === 0) {
    return null;
  }
  return shape;
}
