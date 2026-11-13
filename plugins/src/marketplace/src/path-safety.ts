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
 * WHAT IT CLOSES HERE. mcp_od_store_verify walked `manifest.dist.checksums.files[].path` —
 * attacker-controlled JSON — through nothing but
 * `.replace(/^dist\//, '').replace(/^\.\//, '')` before `path.join(distDir, …)`, then READ the
 * resulting file and returned its sha256 to the caller. That is an arbitrary-file confirmation
 * oracle: `dist/../../../../../../etc/passwd` normalises to `../../../../../../etc/passwd`, which
 * path.join resolves clean out of the plugin's dist directory. Reproduced live against a planted
 * file — `dist/../SECRET.txt` was read and its digest returned.
 *
 * The amplifier, recorded in docs/archive/LAUNCH_READINESS_AUDIT_2026-07.md: signature-verifier.ts
 * verifies a signature over ONLY `manifest.dist.hash`. The checksum `path` entries are outside the
 * signature payload, so these strings can be rewritten on a GENUINELY SIGNED plugin without
 * breaking its signature. Widening the signature payload is out of scope here; containment at the
 * sink is not.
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
