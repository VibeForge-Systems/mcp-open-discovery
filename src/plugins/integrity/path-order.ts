// The one definition of the order the dist hash concatenates files in.
//
// THE BUG THIS CLOSES. Every sort site used `a.localeCompare(b)` with no locale argument, which
// resolves against the HOST's default locale. The dist hash is a concatenation in sorted order, so
// two hosts with different locales computed different hashes for byte-identical content. Measured
// over the 11 committed builtin archives under LC_ALL in {en_US, cs_CZ, et_EE, tr_TR, lt_LT, lv_LV,
// sk_SK, th_TH, C}: bare localeCompare produced FIVE distinct digests for nine of them and SIX for
// memory-cmdb. A verifier on a cs_CZ host rejects a plugin an en_US host published.
//
// WHY A PINNED COLLATOR AND NOT A BYTE-WISE COMPARE. Byte-wise looks like the obvious
// dependency-free answer and it is the one option that is NOT safe here: it moves all 11 committed
// hashes. Measured, byte-wise vs the committed value — credentials 56fd5206b7c499b0 ->
// 3d8d854f5bf75ae3, memory-cmdb d33ab82e743277af -> 43f35b3db83757fb, and so on for all eleven.
// The cause is not exotic scripts, it is CASE: vendored node_modules carries `LICENSE` and
// `README.md` beside `index.cjs`, ICU collates case-insensitively at primary strength so
// `node_modules/zod/index.cjs` sorts BEFORE `node_modules/zod/LICENSE`, and byte-wise puts LICENSE
// first because 'L' (0x4C) < 'i' (0x69). Punctuation diverges too: ICU orders '_' before '.',
// byte-wise the reverse (`inherits_browser.js` vs `inherits.js` in memory-cmdb).
//
// `new Intl.Collator('en-US')` reproduces all 11 committed digests EXACTLY and is invariant to
// LC_ALL — verified across the same nine locales, all producing the committed value. So the latent
// cross-locale mismatch is closed with zero blast radius: no artifact is invalidated, nothing needs
// resigning, and an already-published plugin still verifies.
//
// RESIDUAL, STATED RATHER THAN HIDDEN. This still reads ICU collation tables, which can move
// between Node builds (local: node v22.22.1, full-icu). testCommittedBuiltinsHashToTheirOwnManifest
// pins all 11 real artifacts, so a collation change that reorders a real plugin path goes red
// rather than a deployment silently failing verification — but only on the Node it runs under, and
// that is now only the local bar's, 22.x. Drift arriving with a newer Node is measured by nothing;
// see the NOT COVERED block at the top of .vibeforge/gates.yaml. A Node built with
// small-icu resolves 'en-US' to a stub and could collate differently; that is why the pin exists.
//
// THERE ARE FOUR SORT SITES, not three. This module is the canonical one and backs both sites in
// src/plugins/integrity/hash-utils.ts. The other two cannot import it — plugins/scripts/
// build-blessed-plugins.js is a plain CommonJS build script that runs before dist-ts exists, and
// plugins/src/marketplace/src/hash-utils.ts compiles with rootDir ./src — so they construct the
// same collator with the same tag, and testing/test_dist_hash_path_order.js asserts all four agree
// over the real ~7,000-path corpus plus the ordering contract below. A comment cannot enforce
// that; the test can.
export const PLUGIN_PATH_COLLATOR = new Intl.Collator('en-US');

/**
 * Total order over dist-relative POSIX paths, pinned to en-US.
 *
 * Contract, asserted in testing/test_dist_hash_path_order.js:
 *   'index.cjs' < 'LICENSE'        (case-insensitive at primary strength)
 *   'a_b' < 'a.b'                  ('_' before '.')
 * and antisymmetry + transitivity over a shuffled corpus of every real builtin path.
 */
export function comparePluginPaths(left: string, right: string): number {
  return PLUGIN_PATH_COLLATOR.compare(left, right);
}
