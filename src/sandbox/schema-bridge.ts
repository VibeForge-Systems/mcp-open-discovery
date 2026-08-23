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
 */

import { z } from 'zod';

import type { JsonSchema } from './protocol';

/** A zod raw shape: what `registerTool({inputSchema})` and `registerPrompt({argsSchema})` take. */
export type ZodRawShape = Record<string, z.ZodTypeAny>;

/** Called with a human-readable note whenever a node degrades to `z.unknown()`. */
export type UnsupportedReporter = (note: string) => void;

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

function buildString(node: Record<string, unknown>): z.ZodTypeAny {
  let schema = z.string();
  const minLength = asNumber(node.minLength);
  const maxLength = asNumber(node.maxLength);
  if (minLength !== null) {
    schema = schema.min(minLength);
  }
  if (maxLength !== null) {
    schema = schema.max(maxLength);
  }
  if (typeof node.pattern === 'string') {
    // The regex is compiled from data the child sent, and it runs host-side during argument
    // validation. That is not a NEW exposure: on the in-process path the plugin hands the host SDK
    // its zod schema directly, so the plugin has always chosen the regex the host validates with.
    // Dropping it here would only make `tools/list` describe the tool less accurately than the
    // plugin does.
    schema = schema.regex(new RegExp(node.pattern));
  }
  switch (node.format) {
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

function buildEnum(values: unknown[], pointer: string, report: UnsupportedReporter): z.ZodTypeAny {
  const strings = asStringArray(values);
  if (strings && strings.length > 0) {
    return z.enum(strings as [string, ...string[]]);
  }
  const literals = values.map((value) => z.literal(value as never));
  if (literals.length === 0) {
    report(`${pointer}: empty enum`);
    return z.unknown();
  }
  const [first, second, ...rest] = literals;
  if (!second) {
    return first as z.ZodTypeAny;
  }
  return z.union([first as z.ZodTypeAny, second, ...rest]);
}

function buildUnion(members: unknown[], pointer: string, report: UnsupportedReporter): z.ZodTypeAny {
  const converted = members.map((member, index) => convertNode(member, `${pointer}/${index}`, report));
  const [first, second, ...rest] = converted;
  if (!first) {
    report(`${pointer}: empty union`);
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
 */
function convertNode(node: unknown, pointer: string, report: UnsupportedReporter): z.ZodTypeAny {
  if (!isRecord(node)) {
    report(`${pointer}: not a schema object`);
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
    return decorate(buildEnum(node.enum, pointer, report), node);
  }

  const anyOf = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : null;
  if (anyOf) {
    return decorate(buildUnion(anyOf, pointer, report), node);
  }

  if (Array.isArray(node.allOf)) {
    const parts = node.allOf.map((member, index) => convertNode(member, `${pointer}/allOf/${index}`, report));
    const [first, ...rest] = parts;
    if (!first) {
      report(`${pointer}: empty allOf`);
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
    const types = asStringArray(node.type) ?? [];
    const nonNull = types.filter((entry) => entry !== 'null');
    const nullable = types.length !== nonNull.length;
    const built = buildUnion(
      nonNull.map((entry) => ({ ...node, type: entry })),
      pointer,
      report,
    );
    return decorate(nullable ? built.nullable() : built, node);
  }

  switch (node.type) {
    case 'string':
      return decorate(buildString(node), node);
    case 'number':
      return decorate(buildNumber(node, false), node);
    case 'integer':
      return decorate(buildNumber(node, true), node);
    case 'boolean':
      return decorate(z.boolean(), node);
    case 'null':
      return decorate(z.null(), node);
    case 'array': {
      const items = node.items === undefined ? z.any() : convertNode(node.items, `${pointer}/items`, report);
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
      const shape = shapeFromObjectNode(node, pointer, report);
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
        const values = convertNode(node.additionalProperties, `${pointer}/additionalProperties`, report);
        return decorate(shape === null ? z.record(values) : object.catchall(values), node);
      }
      return decorate(node.additionalProperties === true ? object.passthrough() : object, node);
    }
    default:
      report(`${pointer}: unsupported schema (${JSON.stringify(node).slice(0, 120)})`);
      return z.unknown();
  }
}

function shapeFromObjectNode(
  node: Record<string, unknown>,
  pointer: string,
  report: UnsupportedReporter,
): ZodRawShape | null {
  if (!isRecord(node.properties)) {
    return null;
  }
  const required = new Set(asStringArray(node.required) ?? []);
  const shape: ZodRawShape = {};
  for (const [key, property] of Object.entries(node.properties)) {
    const converted = convertNode(property, `${pointer}/${key}`, report);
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
 */
export function jsonSchemaToZodShape(schema: JsonSchema | undefined, report?: UnsupportedReporter): ZodRawShape | null {
  if (!schema || !isRecord(schema)) {
    return null;
  }
  const shape = shapeFromObjectNode(schema, '#', report ?? (() => {}));
  if (!shape || Object.keys(shape).length === 0) {
    return null;
  }
  return shape;
}
