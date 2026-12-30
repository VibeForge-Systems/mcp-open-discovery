// What Proxmox must answer for each tool, checked before anything reads it.
//
// ONLY WHAT IDENTIFIES A RECORD, AND ITS STATE, IS REQUIRED. A record without its id cannot be asked
// about again, and one without its state would be counted as not running. Every other field may be
// absent, renamed or of another type: Proxmox changes those between releases, and the renderers show
// a dash for them, so one renamed column costs one cell and not the tool.

import { z } from 'zod';

/** The longest text kept in one field of an answer. */
const MAX_FIELD_LENGTH = 16_384;
/** How many of the problems found in one answer the error names. */
const MAX_NAMED_PROBLEMS = 3;

const text = z.string().min(1);
// Older releases answer with the VMID as text.
const vmid = z.union([z.number().int(), z.string().regex(/^\d+$/)]);

/** null is how Proxmox answers for a list with nothing in it. */
const listOf = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z.preprocess((data) => data ?? [], z.array(z.object(shape).passthrough()));
const objectOf = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z.preprocess((data) => data ?? {}, z.object(shape).passthrough());

export const NodesAnswer = listOf({ node: text, status: text });
export const NodeStatusAnswer = objectOf({});
export const GuestsAnswer = listOf({ vmid, status: text });
export const GuestConfigAnswer = objectOf({});
export const GuestStatusAnswer = objectOf({ status: text });
export const StorageAnswer = listOf({ storage: text, type: text });
export const NetworksAnswer = listOf({ iface: text, type: text });
export const ResourcesAnswer = listOf({ id: text, type: text });

/** A copy without the key that would set an object's prototype, and with every text cut to a limit. */
function bounded(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_FIELD_LENGTH
      ? `${value.slice(0, MAX_FIELD_LENGTH)}… [${value.length - MAX_FIELD_LENGTH} more characters]`
      : value;
  }
  if (Array.isArray(value)) {
    return value.map(bounded);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([name]) => name !== '__proto__')
        .map(([name, item]) => [name, bounded(item)]),
    );
  }
  return value;
}

/**
 * The answer, or an error that says which field is wrong. The error names fields only, never a value.
 */
export function checkAnswer<Schema extends z.ZodTypeAny>(schema: Schema, data: unknown): z.output<Schema> {
  const parsed = schema.safeParse(bounded(data));
  if (parsed.success) {
    return parsed.data as z.output<Schema>;
  }
  const { issues } = parsed.error;
  const named = issues
    .slice(0, MAX_NAMED_PROBLEMS)
    .map(({ path, message }) => `${path.length ? path.join('.') : 'the answer'}: ${message}`);
  const more = issues.length > named.length ? `; and ${issues.length - named.length} more` : '';
  throw new Error(`Proxmox answered with something other than what was asked for (${named.join('; ')}${more})`);
}
