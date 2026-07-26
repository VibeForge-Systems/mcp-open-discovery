// config — load and minimally validate the openapi-bridge runtime configuration
// from the OPENAPI_BRIDGE_CONFIG environment variable (JSON). Absent env var
// yields an empty config; malformed JSON or a shape violation throws a clear Error.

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
    file: z.string().optional(),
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
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`openapi-bridge: OPENAPI_BRIDGE_CONFIG is not valid JSON: ${message}`);
  }

  const result = BridgeConfigSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `openapi-bridge: OPENAPI_BRIDGE_CONFIG failed validation: ${result.error.message}`,
    );
  }

  return result.data as BridgeConfig;
}
