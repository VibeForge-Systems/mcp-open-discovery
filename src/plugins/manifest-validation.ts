import { z } from 'zod';

import type { PluginManifestV2 } from '../types';

/**
 * WHAT A MANIFEST MAY HOLD, checked when it is imported and before anything is staged.
 *
 * A manifest is JSON the bundle's author wrote. Its strings are stored, logged and shown to
 * operators, and its arrays become database rows and signature checks, so each field the server uses
 * has a type and a size here. The rules mirror docs/mcp-od-marketplace/specs/schemas/
 * mcp-plugin.schema.v2.json, compiled in rather than read from it for the reason manifest-identity.ts
 * gives: docs/ is not part of the build. testing/test_manifest_validation.js holds the two together.
 *
 * Unknown keys are allowed at every level, so a manifest written for a later server still installs. The
 * one exception is an entry of `maintainers`.
 * Identity (manifest-identity.ts) and dist.hash (dist-hash-v2.ts) are checked separately, and first:
 * their refusals have codes and texts of their own.
 */

/** Most signatures a manifest may carry. verifySignatures refuses more without checking any. */
export const MAX_MANIFEST_SIGNATURES = 16;

/** Control, format, surrogate, line- and paragraph-separator characters. */
const INVISIBLE = '\\p{Cc}\\p{Cf}\\p{Cs}\\p{Zl}\\p{Zp}';
const VISIBLE_TEXT = new RegExp(`^[^${INVISIBLE}]*$`, 'u');
const INVISIBLE_CHARACTERS = new RegExp(`[${INVISIBLE}]`, 'gu');

/** Text from a plugin, safe to put on one log line: invisible characters escaped, and cut short. */
export function singleLine(text: string, maxLength = 200): string {
  const cut = text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
  return cut.replace(INVISIBLE_CHARACTERS, (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`);
}

const text = (max: number) => z.string().max(max);

function unique(values: readonly unknown[]): boolean {
  return new Set(values).size === values.length;
}

const visibleName = (max: number) =>
  z.string().min(1).max(max).regex(VISIBLE_TEXT, 'must not contain control or invisible characters');

const capabilityNames = z.array(visibleName(200)).max(500).refine(unique, 'must not list a name twice');

/**
 * No other key, so that nobody publishes an email address here: a published version cannot be changed, and
 * the address could not be taken back. The message does not repeat the key, which is the author's text.
 */
const maintainer = z.strictObject(
  {
    name: visibleName(100),
    url: text(200)
      .regex(/^https:\/\/\S+$/, 'must be an https address')
      .optional(),
  },
  {
    error: (issue) => (issue.code === 'unrecognized_keys' ? 'must have no key other than name and url' : undefined),
  },
);

const versionedDependency = z.looseObject({ name: text(100), version: text(64) });

const manifestShape = z.looseObject({
  // Where the entry may point is assertManifestEntryInDist's rule, at activation.
  entry: z.string().min(1).max(4096),
  description: text(300).optional(),
  capabilities: z
    .looseObject({
      tools: capabilityNames.optional(),
      resources: capabilityNames.optional(),
      prompts: capabilityNames.optional(),
    })
    .optional(),
  author: text(120).optional(),
  license: text(50).optional(),
  copyright: visibleName(120).optional(),
  maintainers: z.array(maintainer).min(1).max(20).optional(),
  homepage: z.string().optional(),
  repository: text(200).optional(),
  keywords: z.array(text(30)).max(25).optional(),
  dependencies: z.array(text(100)).max(50).optional(),
  dist: z.looseObject({
    hashes: z
      .array(z.looseObject({ alg: text(30), value: text(200) }))
      .max(6)
      .optional(),
    fileCount: z.int().min(1).optional(),
    totalBytes: z.int().min(0).optional(),
    coverage: z.enum(['all', 'partial']).optional(),
    checksums: z
      .looseObject({
        files: z
          .array(z.looseObject({ path: text(4096), sha256: text(64) }))
          .max(2000)
          .optional(),
      })
      .optional(),
  }),
  permissions: z
    .looseObject({
      network: z.boolean().optional(),
      fsRead: z.boolean().optional(),
      exec: z.boolean().optional(),
    })
    .optional(),
  toolLevels: z
    .record(z.string().min(1).max(200), z.enum(['look', 'use', 'manage']))
    .refine((levels) => Object.keys(levels).length <= 500, 'must name at most 500 tools')
    .optional(),
  externalDependencies: z
    .array(
      versionedDependency.extend({
        integrity: text(200).optional(),
        integrities: z
          .array(z.looseObject({ alg: z.string(), value: z.string() }))
          .max(5)
          .optional(),
      }),
    )
    .max(40)
    .optional(),
  hostDependencies: z.array(versionedDependency).max(5).optional(),
  dependenciesPolicy: z.enum(['bundled-only', 'external-allowed', 'external-allowlist', 'sandbox-required']).optional(),
  signatures: z
    .array(
      z.looseObject({
        alg: z.string().min(2).max(40),
        signature: z.string().min(16),
        keyId: text(200).optional(),
        ts: z.string().optional(),
      }),
    )
    .max(MAX_MANIFEST_SIGNATURES)
    .optional(),
  sbom: z.looseObject({ path: text(4096), format: z.string() }).optional(),
  hostRequirements: z
    .looseObject({
      os: z.array(z.string()).max(5).optional(),
      cpuArch: z.array(z.string()).max(5).optional(),
      features: z.array(z.string()).max(20).optional(),
    })
    .optional(),
  engines: z.looseObject({ node: text(40).optional() }).optional(),
});

const MAX_REPORTED_ISSUES = 5;

/** Refuse a manifest whose fields are not what the published schema promises. Names fields, never values. */
export function assertValidManifest(manifest: PluginManifestV2): void {
  const result = manifestShape.safeParse(manifest);
  if (result.success) {
    return;
  }
  const { issues } = result.error;
  const shown = issues
    .slice(0, MAX_REPORTED_ISSUES)
    .map((issue) => `${singleLine(issue.path.map(String).join('.')) || 'the manifest'}: ${issue.message}`);
  const more = issues.length > shown.length ? `; and ${issues.length - shown.length} more` : '';
  throw Object.assign(new Error(`Invalid plugin manifest: ${shown.join('; ')}${more}`), { code: 'MANIFEST_INVALID' });
}
