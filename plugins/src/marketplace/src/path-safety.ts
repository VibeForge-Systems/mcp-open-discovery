import path from 'node:path';

/**
 * Reject a candidate path that is not STRICTLY below baseDir, and return it resolved.
 *
 * A DELIBERATE SECOND COPY of `assertContainedIn` from src/plugins/manifest-identity.ts, kept
 * byte-equivalent in behaviour. This plugin compiles with `rootDir: ./src` and is vendored into
 * its own zip, so it cannot import from the host tree; a copy that a test pins against the
 * original is the honest arrangement, and testing/test_marketplace_verify_containment.js asserts
 * the two agree on the same vector set.
 *
 * WHY THE PATH IS CHECKED WHERE IT IS USED. A plugin signature covers `manifest.dist.hash` and
 * nothing else in the manifest, so every other manifest field is unauthenticated input, on a signed
 * plugin as much as on an unsigned one. mcp_od_store_verify turns one of those fields,
 * `dist.checksums.files[].path`, into a filesystem path, so each such path is resolved and held
 * inside dist/ before it is looked up.
 *
 * Uses path.relative rather than a string prefix so `/a/b-evil` does not pass for base `/a/b`.
 * An empty relative path (candidate === base) is rejected too. Resolves lexically and does not
 * follow symlinks.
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
