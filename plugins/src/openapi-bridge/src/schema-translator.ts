// schema-translator — maps the OpenAPI JsonSchema subset (see ./types) onto zod
// runtime validators, and assembles the per-operation MCP input shape.
//
// Best-effort, per plan section 7.3: anything unrecognized degrades to z.any()
// rather than throwing, so an odd corner of a spec never breaks tool registration.

import { z } from 'zod';
import type { JsonSchema, ParsedOperation } from './types';

/** Attach a `.describe()` when the schema carries a human description. */
function described(zt: z.ZodTypeAny, description?: string): z.ZodTypeAny {
  return description ? zt.describe(description) : zt;
}

/** Normalize `type` (string | string[]) into a primary type + nullability flag. */
function normalizeType(type: JsonSchema['type']): { primary: string | undefined; nullable: boolean } {
  const list = Array.isArray(type) ? type : type === undefined ? [] : [type];
  const nullable = list.includes('null');
  const primary = list.find((t) => t !== 'null');
  return { primary, nullable };
}

/** Map an OpenAPI 3.0/3.1 JSON-Schema subset node to a zod validator (best-effort). */
export function jsonSchemaToZod(schema: JsonSchema): z.ZodTypeAny {
  const desc = schema.description;

  // A lingering, unresolved $ref -> opaque. We never chase remote refs here.
  if (schema.$ref) {
    return described(z.any(), desc);
  }

  // enum takes precedence: it fully constrains the value regardless of `type`.
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const values = schema.enum;
    if (values.every((v) => typeof v === 'string')) {
      return described(z.enum(values as [string, ...string[]]), desc);
    }
    const literals = values.map((v) => z.literal(v as string | number | boolean | null));
    if (literals.length === 1) {
      return described(literals[0]!, desc);
    }
    return described(z.union(literals as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]), desc);
  }

  // allOf -> intersection (best-effort merge of constraints).
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const parts = schema.allOf.map(jsonSchemaToZod);
    let merged = parts[0]!;
    for (let i = 1; i < parts.length; i++) {
      merged = z.intersection(merged, parts[i]!);
    }
    return described(merged, desc);
  }

  // anyOf / oneOf -> union of the branches.
  const variants = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(variants) && variants.length > 0) {
    const mapped = variants.map(jsonSchemaToZod);
    if (mapped.length === 1) {
      return described(mapped[0]!, desc);
    }
    return described(z.union(mapped as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]), desc);
  }

  const { primary, nullable } = normalizeType(schema.type);
  let base: z.ZodTypeAny;

  switch (primary) {
    case 'string': {
      let s = z.string();
      if (schema.format === 'date') {
        s = s.regex(/^\d{4}-\d{2}-\d{2}$/);
      } else if (schema.format === 'date-time') {
        s = s.datetime();
      }
      base = s;
      break;
    }
    case 'integer':
      base = z.number().int();
      break;
    case 'number':
      base = z.number();
      break;
    case 'boolean':
      base = z.boolean();
      break;
    case 'array': {
      // The declared bounds, so zod refuses an oversized array before parsing any element
      // (GHSA-mrhx-c7xc-m3w5: without a .max(), every failing element adds an issue).
      let array = z.array(jsonSchemaToZod(schema.items ?? {}));
      if (typeof schema.minItems === 'number') {
        array = array.min(schema.minItems);
      }
      if (typeof schema.maxItems === 'number') {
        array = array.max(schema.maxItems);
      }
      base = array;
      break;
    }
    case 'object':
      base = objectToZod(schema);
      break;
    default:
      // No recognized type (or type absent) -> accept anything.
      base = z.any();
      break;
  }

  if (nullable) {
    base = base.nullable();
  }
  return described(base, desc);
}

/** Build a z.object() from a schema's properties, honoring its `required` list. */
function objectToZod(schema: JsonSchema): z.ZodTypeAny {
  const properties = schema.properties;
  if (!properties) {
    return z.object({});
  }
  const required = new Set(schema.required ?? []);
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, propSchema] of Object.entries(properties)) {
    if (key === '__proto__') {
      continue; // Assigning it would set the shape's prototype.
    }
    const mapped = jsonSchemaToZod(propSchema);
    shape[key] = required.has(key) ? mapped : mapped.optional();
  }
  return z.object(shape);
}

/**
 * Assemble the raw zod shape for one operation's MCP tool input.
 * Each parameter becomes a top-level field keyed by its name; the request body
 * (if any) is keyed under `_body`. Returns a ZodRawShape — NOT wrapped in z.object().
 */
export function buildInputShape(op: ParsedOperation): z.ZodRawShape {
  const shape: Record<string, z.ZodTypeAny> = {};

  for (const param of op.parameters) {
    let field = jsonSchemaToZod(param.schema);
    if (param.description) {
      field = field.describe(param.description);
    }
    // Path params are always required regardless of the declared `required` flag.
    const isRequired = param.location === 'path' ? true : param.required;
    if (!isRequired) {
      field = field.optional();
    }
    shape[param.name] = field;
  }

  if (op.requestBodySchema) {
    let body = jsonSchemaToZod(op.requestBodySchema);
    if (!op.requestBodyRequired) {
      body = body.optional();
    }
    shape['_body'] = body;
  }

  return shape;
}
