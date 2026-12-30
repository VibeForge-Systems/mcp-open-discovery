// config — load and minimally validate the openapi-bridge runtime configuration
// from the OPENAPI_BRIDGE_CONFIG environment variable (JSON). Absent env var
// yields an empty config; malformed JSON or a shape violation throws a clear Error.

import path from 'node:path';

import { z } from 'zod';

import type { BridgeConfig } from './types';

/**
 * Minimal shape guard: we only assert enough to bootstrap safely. Each spec must
 * carry an `apiId` and at least one source (`url` or `file`); everything else in
 * SpecConfig is optional and passed through untouched via `.passthrough()`.
 */
const SpecConfigSchema = z
  .object({
    apiId: z.string().min(1, 'spec.apiId is required'),
    url: z.string().optional(),
    // The path becomes a read grant of the sandbox child, where Node reads * as a wildcard.
    file: z
      .string()
      .refine((file) => !file.includes('*'), 'spec.file must not contain *')
      .optional(),
  })
  .passthrough()
  .refine((s) => typeof s.url === 'string' || typeof s.file === 'string', {
    message: 'spec requires either "url" or "file"',
  });

const BridgeConfigSchema = z.object({
  specs: z.array(SpecConfigSchema),
});

/**
 * Read OPENAPI_BRIDGE_CONFIG (JSON) and return a validated BridgeConfig.
 * - Env var absent/empty -> { specs: [] }.
 * - Invalid JSON or a shape violation -> throw a descriptive Error.
 */
export function loadBridgeConfig(): BridgeConfig {
  const raw = process.env.OPENAPI_BRIDGE_CONFIG;
  if (raw === undefined || raw.trim() === '') {
    return { specs: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // THE MESSAGE IS FOR THE OPERATOR; THE CAUSE IS FOR WHOEVER HAS TO FIX IT. Interpolating
    // `err.message` alone reads well and throws away the only thing that makes a malformed
    // OPENAPI_BRIDGE_CONFIG tractable: SyntaxError carries the POSITION of the offending
    // character, and in a multi-kilobyte env var pasted from a deploy pipeline that position is
    // the whole diagnosis. Keep both — prose on top, the original error underneath.
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`openapi-bridge: OPENAPI_BRIDGE_CONFIG is not valid JSON: ${message}`, {
      cause: err,
    });
  }

  const result = BridgeConfigSchema.safeParse(parsed);
  if (!result.success) {
    // Same bargain on the validation side. safeParse never throws, so no lint rule flags this
    // one, but `error.message` is a rendered string while `error.issues` is the structured list
    // of paths that says WHICH spec is wrong. Attach the ZodError so that survives too.
    throw new Error(`openapi-bridge: OPENAPI_BRIDGE_CONFIG failed validation: ${result.error.message}`, {
      cause: result.error,
    });
  }

  return result.data as BridgeConfig;
}

/**
 * The filesystem paths this plugin must be able to READ, given a particular configuration.
 *
 * WHY THIS CANNOT BE A STATIC MANIFEST PERMISSION. Every other plugin's filesystem needs are a
 * property of its code. This one's are a property of the OPERATOR'S CONFIG: with a `url:` spec the
 * plugin reads nothing from disk and serves its tools on code grants alone, while a `file:` spec
 * needs exactly one path — the one the operator named. A static grant would therefore be wrong in
 * both directions at once: too wide for the url case (handing the plugin a filesystem read it will
 * never use) and unknowable for the file case (the path is not in the repository).
 *
 * So the grant set has to be derived at ACTIVATION, from the parsed config, which is what this is
 * for. The manifest's coarse `fsRead: true` is the thing it replaces.
 *
 * URL WINS OVER FILE, and that is the subtle part. spec-loader.ts reads
 *
 *     if (spec.url) { fetch } else if (spec.file) { readFile }
 *
 * so a spec carrying BOTH never opens the file. Granting a read for it would hand out an
 * authority nothing exercises — the exact over-granting this function exists to stop. The
 * precedence here mirrors that branch deliberately; testing/test_openapi_bridge_grants.js pins the
 * two together so a change to one cannot silently outlive the other.
 *
 * Paths are resolved to absolute against the CURRENT WORKING DIRECTORY, because
 * `readFile(spec.file)` resolves a relative path that way too. A grant naming a relative path
 * would not match the syscall the permission model actually sees.
 */
export function deriveRequiredFsReads(config: BridgeConfig): string[] {
  const paths = new Set<string>();

  for (const spec of config.specs) {
    // Mirrors spec-loader's branch order exactly. Do not "improve" this into `spec.file &&`.
    if (typeof spec.url === 'string' && spec.url !== '') {
      continue;
    }
    if (typeof spec.file === 'string' && spec.file !== '') {
      paths.add(path.resolve(spec.file));
    }
  }

  // Sorted so the derived grant set is deterministic: an allowlist that reorders between
  // activations is one nobody can diff, and diffing it is how an operator reviews it.
  return Array.from(paths).sort();
}
