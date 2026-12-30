import path from 'path';

import type { PluginManifestV2 } from '../types';

// A plugin's `name` and `version` are attacker-controlled JSON read out of an untrusted
// archive, and they are the ONLY inputs to the plugin id. That id is then joined onto a
// filesystem root to pick the install directory, so an unvalidated name is a direct
// arbitrary-file-write primitive: an archive whose entry names are all benign (and so
// pass every assertSafeZipEntry check) but whose manifest says
// `name: "../../VICTIM/pwned"` installs "successfully" and writes outside
// plugins/.installed. The zip-slip hardening covered ENTRY NAMES; this covers the
// MANIFEST, which is the other half of the same hole.
//
// These two patterns mirror mcp-plugin.schema.v2.json (properties.name.pattern and
// $defs.semver). They are kept as literal source HERE rather than loaded from that JSON
// on purpose: this is a security boundary, and it must not depend on a file under docs/
// resolving at runtime — docs/ is not emitted into dist-ts/, so a missing-file case would
// force a fail-open-or-brick-boot choice on a check that must simply always run.
// testing/test_manifest_identity.js asserts the two definitions agree, so hardcoding
// cannot silently fork from the published schema.
export const PLUGIN_NAME_PATTERN = /^[a-z0-9-_]+$/;
export const PLUGIN_NAME_MAX_LENGTH = 100;
export const PLUGIN_VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z-.]+)?$/;
export const PLUGIN_VERSION_MAX_LENGTH = 64;
/** The longest `<name>@<version>`. */
export const PLUGIN_ID_MAX_LENGTH = PLUGIN_NAME_MAX_LENGTH + 1 + PLUGIN_VERSION_MAX_LENGTH;

/** A refused value, quoted so control characters are escapes, and cut short. */
function quoteValue(value: unknown): string {
  const quoted = JSON.stringify(value) ?? 'undefined';
  return quoted.length > 120 ? `${quoted.slice(0, 120)}…` : quoted;
}

/**
 * Reject a manifest whose identity fields are not what the published schema promises.
 *
 * Rejects rather than sanitises. Slugifying a hostile name would be worse than the hole:
 * the id is reconstructed independently in plugin-registry.ts and
 * validate-typed-plugin-manager.ts as `name@version`, so rewriting it in one place
 * desynchronises the others; and slugify is many-to-one, so an attacker steers a hostile
 * name onto an existing builtin's id and turns a traversal into a collision that
 * overwrites a trusted plugin's install directory. Reject also keeps the audit log and
 * the `name` column honest about what the operator actually approved.
 *
 * `typeof` is load-bearing, not defensive noise: JSON.parse yields whatever the attacker
 * wrote, and a number or object would otherwise stringify happily into a template literal.
 */
export function assertValidPluginIdentity(manifest: PluginManifestV2): void {
  const { name, version } = manifest;

  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > PLUGIN_NAME_MAX_LENGTH ||
    !PLUGIN_NAME_PATTERN.test(name)
  ) {
    throw new Error(
      `Invalid plugin manifest name: ${quoteValue(name)}. ` +
        `Must match ${PLUGIN_NAME_PATTERN.source} and be 1-${PLUGIN_NAME_MAX_LENGTH} characters.`,
    );
  }

  if (
    typeof version !== 'string' ||
    version.length === 0 ||
    version.length > PLUGIN_VERSION_MAX_LENGTH ||
    !PLUGIN_VERSION_PATTERN.test(version)
  ) {
    throw new Error(
      `Invalid plugin manifest version: ${quoteValue(version)}. ` +
        `Must match ${PLUGIN_VERSION_PATTERN.source} and be at most ${PLUGIN_VERSION_MAX_LENGTH} characters.`,
    );
  }
}

/**
 * The single definition of a plugin id.
 *
 * This string is not merely a directory name, which is why every caller must go through
 * here. It is the `plugins.id` PRIMARY KEY, the `REFERENCES plugins(id)` target for
 * plugin_tools / plugin_resources / plugin_prompts / plugin_extractions, the audit-log
 * key, the `pluginId` returned to callers and handed back to
 * mcp_od_registry_activate/deactivate/update and mcp_od_store_show/verify/remove, and the
 * directory name under EXTRACT_ROOT. All of those must be the same string, so there is
 * exactly one place that builds it.
 */
export function pluginId(manifest: PluginManifestV2): string {
  assertValidPluginIdentity(manifest);
  return `${manifest.name}@${manifest.version}`;
}

/**
 * Reject a candidate path that is not STRICTLY below baseDir, and return it resolved.
 *
 * Uses path.relative rather than a string prefix so `/a/b-evil` does not pass for base
 * `/a/b`. An empty relative path (candidate === base) is rejected too: writing the root
 * itself is never what a per-plugin sink wants. Same shape as the existing
 * resolvePluginEntry containment guard in plugin-loader.ts, which already does this for
 * `manifest.entry` — the manifest's other path-forming fields get the same treatment.
 *
 * Note this resolves lexically and does not follow symlinks; a pre-existing symlink at the
 * target still redirects the write. Creating one requires local filesystem write access that a
 * plugin archive cannot obtain — copyDirectory (plugin-manager.ts) REFUSES the install when a
 * staged bundle contains a symbolic link, by an explicit branch that names this dependency, so a
 * link cannot arrive through one. That refusal is the precondition this paragraph leans on; it is
 * no longer a side effect of the copy's type filter, and it is not this guard's job.
 */
export function assertContainedIn(baseDir: string, candidate: string, what: string): string {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(candidate);
  const rel = path.relative(base, resolved);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`${what} escapes its root: ${resolved} is not inside ${base}`);
  }
  return resolved;
}
