'use strict';

// Every suite in testing/ must be reachable from what the merge bar actually runs.
//
// A test that nothing runs is a test that does not exist. This repo has shipped that
// failure repeatedly: test_plugin_deactivate_unregisters.js ran NOWHERE until it was
// noticed during the adm-zip bump, and the extraction-sink bound had zero coverage
// because the only suite that could have caught it was never wired in.
//
// THE DESIGN JUDGEMENT — derived versus hand-listed, made deliberately:
//
//   The predecessor of this file was a hand-written list of 24 suite names inside the
//   `security-suites-wired` gate check, asserted to appear in the expanded test:policy
//   command string. By the time it was replaced, test:policy ran 52 suites: 28 were
//   unlisted and therefore unprotected, five of them landing in a single night. A list
//   somebody has to remember to extend is a list that drifts, and this one had.
//
//   The obvious repair — derive the required names from the test:policy string itself —
//   is VACUOUS and must not be done. The check exists to catch a suite being dropped
//   from that string; deriving the requirement from the same string reduces it to
//   "every name in the string is in the string", which cannot fail.
//
//   So it derives from the other side. The FILESYSTEM is an independent enumeration of
//   what suites exist, and it is not the thing a conflict resolution edits. Requiring
//   every testing/test_*.js to be reachable from the bar's entry script compares two
//   sources that a mistake makes DISAGREE:
//
//     - a suite dropped from a package.json script line leaves its file behind, so the
//       file is now unreachable and this fails naming it. That is the removal case, and
//       it is exactly what nearly happened four times in one night of parallel branches
//       resolving conflicts on the same `test:policy:*` line;
//     - a suite added to testing/ and never wired fails on the day it lands, with no
//       list to remember to extend. That is the test_plugin_deactivate_unregisters case;
//     - un-wiring `npm run test:smoke` from test:ci strands 13 suites at once.
//
//   testing/test_tests_bind_ephemeral_ports.js already established this shape here:
//   "Scope is derived, not listed, so a new binding test is covered the day it is
//   written." Same reasoning, different invariant.
//
//   What derivation genuinely CANNOT catch is deletion of the suite FILE together with
//   its script entry — both sources move at once and they still agree. Only a name
//   written down somewhere else survives that, so MUST_EXIST below is hand-maintained
//   on purpose. It is not a second copy of the wiring list: it names the suites whose
//   disappearance has to be argued for out loud, and nothing else. Removing one is a
//   deliberate act, which is the point.
//
// It also asserts the manifest end of the coupling. Reachability from `test:ci` only
// means anything while the merge bar still runs `test:ci` as a blocking check, so
// .vibeforge/gates.yaml is checked for exactly that.
//
// This binds nothing, spawns nothing and touches no network: it reads three files.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveSuitesForScript } = require('./helpers/suite-list.js');

const TESTING_DIR = __dirname;
const REPO_ROOT = path.join(__dirname, '..');
const MANIFEST_PATH = path.join(REPO_ROOT, '.vibeforge', 'gates.yaml');

// The single script the merge bar's `ci-suite` check invokes. Everything the bar runs
// is reachable from here, and the manifest is asserted to still invoke it below.
const BAR_ENTRY = 'test:ci';
const BAR_CHECK_ID = 'ci-suite';

// Suites deliberately outside the bar. A reason, not just a name — an unexplained
// exemption is how a suite stops running without anyone deciding that it should.
// Both directions are enforced: an entry here that IS wired, or that names a file no
// longer present, fails, so the list cannot quietly become fiction.
const NOT_GATED = {
  'test_amqp_broker_smoke.js':
    'dials a real RabbitMQ (the only file in testing/ that does); needs a broker and a server ' +
    'running AMQP (`TRANSPORT_MODE=http,amqp npm run docker:up:amqp`), so it cannot run on a bare ' +
    'checkout. CONTRIBUTING.md, "Tests that need a live service", says how to run it by hand.',
  'test_keycloak_levels_live.js':
    'starts a real Keycloak in Docker and upgrades a realm that has connections, so it needs a Docker ' +
    'daemon, the image and full git history. The stub in test_keycloak_realm_access.js is gated and models what it ' +
    'measures. CONTRIBUTING.md, "Tests that need a live service", says how to run it by hand.',
  'test_snmp_container_live.js':
    'runs Net-SNMP commands in a container through a real docker daemon, which a bare checkout and the ' +
    'gate do not have. test_snmp_docker_exec.js covers the same code with a stand-in for docker. ' +
    'CONTRIBUTING.md, "Tests that need a live service", says how to run it by hand.',
  'test_plugin_sandbox_escapes.js':
    'the sandbox SPECIFICATION rather than a passing suite — 11 of its 15 cases escape on the ' +
    "IN-PROCESS path, which is every plugin's path until plugin-manager routes activation through " +
    'the supervisor. Gating it would gate a known-red file. Run it with ' +
    '`npm run test:sandbox-escapes`. The sandboxed half of the same catalogue IS gated and IS ' +
    'fatal: test_sandbox_escape_containment.js runs these fixtures inside `node --permission` and ' +
    'fails the build if any of the eleven stops being refused.',
};

// The deletion floor: suites whose FILE going missing must fail this check rather than
// pass quietly. Derivation cannot see that case (see the header), so these are written
// down.
//
// WHAT EARNS A LINE HERE. Not importance — every suite believes it is important, and a
// floor that means "the good ones" decays into a copy of the wiring list. A suite is
// listed when deleting it would quietly REOPEN a class of failure rather than merely
// lose a test, i.e. when at least one of these holds:
//
//   (a) it is an enforcement mechanism, or an enforcement mechanism's verdict depends
//       on it. Deleting it deletes TEETH, not coverage: the gate keeps running and
//       keeps reporting green, and what changes is how little the green means. The
//       batch that landed this file shipped two watchdogs and left both deletable —
//       proven by mutation on merged main.
//   (b) it pins a security or integrity property of the plugin supply chain — archive
//       handling, signing, sandbox containment, credentials, OAuth. These stay listed
//       long after the original bug is dead, because the property outlives the fix.
//   (c) it is the only check on an invariant that breaks with no local symptom: the
//       violation is invisible in a normal clone and a normal run, and surfaces only
//       where nobody is looking (a deploy environment, a worktree, a stdio client, a
//       parallel test run). Review cannot be trusted to defend what review cannot see.
//
// Everything else stays OFF the floor on purpose. An ordinary behavioural suite is
// defended by the wiring check above plus the visibility of its own feature; the floor
// is reserved for losses nothing else would surface, so it stays short enough to read.
// Removing a name is a deliberate act, argued in the commit that does it — the point.
const MUST_EXIST = [
  // enforcement mechanisms and their watchdogs — clause (a). test_suite_coverage.js is
  // listed for the record, but a list cannot defend the file it lives in: its real
  // deletion defence is the `run:` line of security-suites-wired in
  // .vibeforge/gates.yaml, which fails the gate outright when this file is missing.
  // test_policy_suite_lists.js pins the runner/gate shared reader and is named nowhere
  // else outside a comment; test_plugin_integrity_freshness.js is the only proof the
  // commit-stage freshness check reddens on what it claims to block.
  'test_suite_coverage.js',
  'test_policy_suite_lists.js',
  'test_plugin_integrity_freshness.js',
  // test_blessed_build_is_content_addressed.js is the push-stage owner the line above defers to,
  // and it is clause (a) in the strictest form the floor has: two other mechanisms have DOWNGRADED
  // THEMSELVES to advisory in reliance on it, by name. The plugin-integrity-fresh `why` in
  // .vibeforge/gates.yaml says its dist arm is advisory "deliberately" because this suite "owns the
  // blocking dist answer at push", and plugins/scripts/check-plugin-integrity-freshness.js carries
  // that same sentence as a string constant, printed beside every advisory finding it makes. Delete
  // the file and both keep printing it: a stale dist.hash is reported, in prose, as some other
  // gate's blocking problem, and no gate anywhere refuses it. Measured on the deleted tree —
  // test_plugin_integrity_freshness.js, the line above, stayed green. The bar keeps running and
  // keeps reporting green; what stops being true is that the committed bundles were built from the
  // committed source. And the line holds something non-vacuous in place: the suite now refuses to
  // report a verdict on a build that did not run, where a dead build previously scored as a passing
  // tick — so what the floor defends here is a check that actually measured something.
  //
  // Its sibling test_blessed_manifests_stay_formatted.js stays OFF, and the difference is the
  // deferral above rather than importance — nothing surrendered its teeth to it. gates.yaml names it
  // once, but the blocking `format` check it is named inside reddens on a re-dirtied manifest in its
  // own right, so losing that suite loses coverage, not teeth. (It carries the same did-the-build-
  // run guard, so that guard is not what distinguishes them.) Recorded so the exclusion is a
  // decision on the record rather than an oversight.
  'test_blessed_build_is_content_addressed.js',
  // test_pre_push_validates_pushed_ref.js is the only thing in the tree that reddens when the
  // merge bar reports on a tree it never examined. The hook validates the WORKING TREE and never
  // the pushed ref, so `git push origin X` from a worktree sitting on Y gated Y and returned the
  // result as X's — sixteen green checks about content nobody looked at. It belongs in clause (a)
  // because it is a watchdog on the gate itself, and deleting it restores a silent-green in the
  // one place this repository cannot afford one.
  'test_pre_push_validates_pushed_ref.js',
  // test_gate_does_not_mutate_repo.js is the general form of the one above, and it exists because
  // the suite above CAUSED the incident it now guards: run from a linked worktree, its fixtures
  // inherited GIT_DIR — which overrides cwd — and moved this repository's branch ref, HEAD and
  // gate.sh. Fixing that suite fixed one file. This one asserts the two guards that make the class
  // impossible: the hooks scrub every GIT_* name before the bar runs, and they refuse afterwards if
  // running the bar moved HEAD, a ref or the worktree, whatever the gate reported. Both guards live
  // in the hooks rather than gate.sh, which is regenerable by a skill; nothing else in the tree
  // reddens if a regeneration or an `exec` quietly takes them away.
  'test_gate_does_not_mutate_repo.js',
  // test_plugin_fs_permission_semantics.js is the only thing that reddens if `fsWrite` becomes a
  // second filesystem permission again. It pins the retired field as a DOCUMENTED-OPEN case at both
  // loader sites — a bundle declaring only `fsWrite` must NOT get `fs` — so the alias that made a
  // reviewer's "read-only" approval mean unrestricted writes to $DATA_DIR cannot come back quietly.
  // Clause (a): it is a watchdog on a permission boundary, and deleting it restores a silent lie in
  // the one field marketplace reviewers actually read.
  'test_plugin_fs_permission_semantics.js',
  // test_tool_levels.js and test_tool_levels_matrix.js are the only things that redden when a tool can
  // be called by somebody who should not: a built-in registered without a level, a check that is no
  // longer in front of a handler, or a transport that gives its callers more. Clause (a): nothing else
  // shows it, because every tool goes on working for whoever is allowed to call it.
  'test_tool_levels.js',
  'test_tool_levels_matrix.js',
  // test_sandbox_memory_figures_cited_once.js keeps the architecture's justifying measurement in one
  // place. Five stale figures disagreed across the tree before it existed, and the disagreement is
  // what makes a reader unable to tell which number was measured. It belongs here because the
  // failure it prevents is silent by construction: nothing else notices a figure being restated,
  // and a restated figure is how the last set drifted.
  'test_sandbox_memory_figures_cited_once.js',
  // integrity / archive handling — clause (b)
  //
  // test_dist_hash_v2_parity.js is the one place the mcpod-dist-v2 definition is held to values
  // computed OUTSIDE this repository: it pins the shared fixture by digest and drives the core, the
  // marketplace plugin's copy and the producer through every case. Every other suite now asks the
  // core what a tree hashes to (testing/helpers/dist_hash_v2.js), so deleting this file would leave
  // them all agreeing with whatever the core says — including a core that had drifted from the
  // marketplace's copy of the same fixture.
  'test_dist_hash_v2_parity.js',
  'test_integrity_dist_hash.js',
  'test_ondisk_dist_hash_bounds.js',
  'test_archive_bomb_bounds.js',
  'test_archive_entry_count.js',
  'test_archive_path_shape.js',
  'test_dist_hash_path_order.js',
  'test_plugin_staging_cleanup.js',
  'test_uninstall_reclaims_extraction.js',
  'test_install_root_sweep.js',
  'test_directory_claim_race.js',
  'test_bundle_self_containment.js',
  'test_build_output_is_runnable.js',
  // plugin identity, signing and marketplace — clause (b)
  'test_manifest_identity.js',
  'test_plugin_security.js',
  'test_signature_verifier.js',
  'test_marketplace_verify_containment.js',
  'test_marketplace_signature_provenance.js',
  'test_plugin_deactivate_unregisters.js',
  'test_manifest_capability_truth.js',
  // test_local_install_requires_signature.js pins the SHIPPED DEFAULT of a supply-chain control,
  // which is a different property from the mechanism working — and only the second was ever
  // measured. test_typed_policy_enforcements.js does prove the gate refuses an unsigned bundle, but
  // it sets REQUIRE_SIGNATURES='true' before it looks, so it stayed green through the entire life of
  // a plugin-manager that let a LOCAL path install unsigned whenever nobody set the flag. Nobody
  // did: .env.example, scripts/server.env.template and docs/ENVIRONMENT_VARIABLES.md all shipped it
  // off. `source` on mcp_od_registry_install is an unvalidated string and an installed bundle runs
  // in the host tier, so that default was arbitrary code execution behind a control the documents
  // told operators they had. Every case here strips the signature environment from the child and
  // asserts INSIDE the child that it really was stripped before reading anything into a refusal,
  // which is what makes it a measurement of the DEFAULT rather than of the code path. Clause (b),
  // and it outlives the fix: the expression can be re-widened or the flag re-consulted, and nothing
  // else in the tree would say so. Its two controls are load-bearing in the other direction — a
  // signed local bundle still installs, and a builtin is still exempt — so the suite cannot be
  // satisfied by an install() that merely broke, and the obvious over-fix of signing everything
  // reddens here rather than when the eleven builtins stop booting.
  'test_local_install_requires_signature.js',
  // sandbox and host surface — clause (b). test_sandbox_escape_containment.js is the ONLY
  // proof that the shared sandbox tier actually refuses the eleven escapes that succeed on
  // the in-process path: delete it and the exemption above still says the sandboxed half of
  // the catalogue "IS gated and IS fatal" while nothing measures it. Its sibling sandbox
  // suites stay OFF the floor on purpose — a grant or supervisor regression reddens the
  // containment suite too (mutating buildNodeArgs or extraNodeArgs flips fixtures from
  // CONTAINED to ESCAPED), so they are defended by something. The containment suite is
  // defended by nothing but this line.
  'test_sandbox_escape_containment.js',
  // test_sandbox_grant_reachability.js earns the same line for the same reason. Its TRIPWIRES are
  // defended by nothing else in the tree: that no symlink has appeared in the first-party granted
  // trees, and that no symlink under the granted node_modules points out of the granted set.
  // Neither reddens any other suite, and a link in a granted subtree IS a read grant on its target
  // — measured in this same file, in the check directly above them. Delete this suite and the only
  // thing watching the trees the deployment actually hands the child is gone.
  'test_sandbox_grant_reachability.js',
  // test_plugin_install_symlink_refusal.js is on the floor because the STRUCTURAL ECHO in that
  // suite cannot stand in for it, and the reason is not the one first written here. That echo does
  // redden for the source-level edits — both spellings of "preserve the link with fs.copyFile" were
  // tried and both turned it red. What it cannot see is anything outside the function's own source:
  //   - the CALL SITE. Wrapping `await copyDirectory(...)` in performInstall with `try { } catch {}`
  //     leaves the echo green, because the throw is still there in the text, and refuses no install
  //     at all. Measured: only this suite reddens.
  //   - WHICH SOURCE RAN. The echo reads src/plugins/plugin-manager.ts; the server runs dist-ts.
  //     Only a suite that drives install() can tell those apart.
  // It is also the only suite that reads the installed BYTES back, which is what distinguishes a
  // dropped link from a copied one — fs.copyFile follows a link, so the dangerous edit leaves no
  // link on disk to find, only the target's bytes under an innocuous name.
  'test_plugin_install_symlink_refusal.js',
  // The routed tier's only TENANTS — clause (b), and the gap the design document named itself:
  // "a containment layer with no tenants passes every containment test there is". Delete
  // test_sandbox_routing_end_to_end.js and every sandbox suite above stays green while nothing
  // measures that a shipped plugin is in the child at all; it is the only file that reads the pid
  // of the process that ran a handler and the only one that watches Node refuse that handler a
  // file the host can read. test_sandbox_list_changed_isolation.js pins an ABSENCE — the child's
  // capability announcements reaching nobody — which is one line (a fallback notification handler)
  // from being destroyed with no local symptom, and which is what stops a compromised child
  // announcing capabilities the operator disabled. test_sandbox_shutdown_ordering.js is clause (c):
  // a failed boot that leaks a contained process still prints its boot error, so the orphan holding
  // a grant set and a pipe is invisible to everything except this suite.
  'test_sandbox_routing_end_to_end.js',
  'test_sandbox_list_changed_isolation.js',
  'test_sandbox_shutdown_ordering.js',
  // test_sandbox_routing_repairs.js is clause (a) AND (b): every one of its six checks was written
  // because deleting the mechanism it covers left the whole sandbox group green — the host's only
  // verification of a routed bundle, both directions of the DB-to-supervisor gate seed, the session
  // priming that keeps a mid-activation session from being silently degraded, the single line that
  // wires the restart reconciler into production, and the latch that stops a shutdown being
  // resurrected. Two of those are security gates: a capability the operator disabled running in the
  // child, and an unverified bundle being loaded there. test_sandbox_tier_resolution.js is clause
  // (b) as well — it is the only measurement of the refusals SECURITY.md and ENVIRONMENT_VARIABLES
  // .md advertise, and mutating all three of them at once used to leave 13/13 passing.
  'test_sandbox_routing_repairs.js',
  'test_sandbox_tier_resolution.js',
  // What the CHILD can do to its host — clause (b), and defended by nothing else: every other sandbox
  // suite runs a child that behaves. test_sandbox_advertisement_policy.js is the only one whose child
  // advertises a name that is not its own, test_sandbox_child_limits.js the only one whose child
  // sends too much, never answers or writes control characters, and test_debug_signal_guard.js the
  // only one that signals the server from the child and looks for an open debugger. Without them the
  // rest of the group stays green with each of those checks removed.
  'test_sandbox_advertisement_policy.js',
  'test_sandbox_child_limits.js',
  'test_debug_signal_guard.js',
  // The same clause for the child's network and its end. test_sandbox_loopback_refused.js is the only
  // suite in which the child calls its own server, and test_sandbox_child_lifecycle.js the only one that
  // kills the host and looks for the child.
  'test_sandbox_loopback_refused.js',
  'test_sandbox_child_lifecycle.js',
  'test_permission_denial_classification.js',
  'test_tool_error_logging.js',
  'test_host_helper_parity.js',
  'test_host_services_injection.js',
  // test_host_services_withholding.js is clause (b): it is the only place that measures WHO the
  // plugin-manager module — install() included — is handed to. Delete it and a gate that TRUSTS
  // EVERYBODY — hostServicesFor returning the modules whatever it was asked about — leaves every
  // other suite green, because the call shape does not change and a plugin that receives services
  // it does not use has no symptom; the injection suite next to it pins only that the two consumers
  // still get them, which trusting everybody also satisfies. Reverting the CALL SITE is a different
  // mutation and IS caught elsewhere — that suite's regex names hostServicesFor(rootDir, manifest) —
  // so the uncovered shape is the gate's answer, not the gate's presence.
  'test_host_services_withholding.js',
  'test_openapi_bridge_grants.js',
  'test_openapi_bridge_config_errors.js',
  // credentials and secrets handling — clause (b)
  'test_credentials_failure_modes.js',
  // OAuth: the request-path authorization controls — clause (b)
  'test_oauth_scope_enforcement.js',
  'test_oauth_token_identity.js',
  'test_keycloak_realm_access.js',
  // test_http_exposure_default.js pins the SHIPPED DEFAULT of what a bare launch exposes: stdio
  // only and a loopback bind outside a container, and the Host and Origin checks on that bind.
  // Clause (c): the old default had no local symptom. A desktop client's stdio launch worked, and
  // the HTTP port it also opened, unauthenticated, was visible only to someone scanning the host.
  'test_http_exposure_default.js',
  // test_env_flag_parsing.js is the only check that every boolean security flag (OAUTH_ENABLED,
  // REQUIRE_SIGNATURES, the PLUGIN_ALLOW_* relaxations, MCP_ALLOW_RUNTIME_TRUST_ANCHOR) is parsed
  // by the one rule and that an unreadable value refuses the boot. Clauses (b) and (c): the bug it
  // replaced, `OAUTH_ENABLED === 'true'`, left /mcp unauthenticated under `OAUTH_ENABLED=1` with no
  // local symptom — the server booted, served, and /health said oauth was off to anyone who asked.
  // Its source scan is also the only thing that reddens when a second dialect is written again.
  'test_env_flag_parsing.js',
  // configuration and environment parity — clause (c): drift shows only in a deploy
  'test_env_template_parity.js',
  'test_env_docs_parity.js',
  'test_install_env_merge.js',
  'test_snmp_container_detection.js',
  // suite hygiene and no-local-symptom invariants — clauses (a) and (c). The symlink
  // leak is visible only in a worktree; broken stdout framing only to a real stdio
  // client; a port collision only in a parallel run.
  'test_tests_bind_ephemeral_ports.js',
  'test_gitignore_covers_symlinks.js',
  'test_stdio_boot_handshake.js',
  // test_authoring_doc_sandbox_contract.js is clause (c), and the invariant is a DOCUMENT.
  // docs/PLUGIN_AUTHORING.md went the entire life of the sandbox without mentioning it — the words
  // "sandbox child", "co-tenant", "crash", "restart" and "retry" appeared nowhere in its 112
  // lines, and "process" only inside `child_process` at :89 naming a module the guard admits,
  // never once saying where the plugin RUNS — while an author following it shipped handlers that are not idempotent into a shared
  // child process whose crash contract has no retry. Nothing reddened, because a doc that is silent
  // has no symptom anywhere: not in a build, not in a test, not in a running server, only in the
  // first incident. That suite is the only thing in the tree that reads that file, so deleting it
  // restores exactly the state that made this necessary.
  'test_authoring_doc_sandbox_contract.js',
  // test_doc_replica_parity.js is this band's second DOCUMENT invariant, and it is clause (a) as
  // much as (c): the mechanism it enforces is a promise the documents make in their own prose.
  // docs/PLUGIN_SANDBOX_DESIGN.md declares "**Replicated verbatim** into:" over two blocks now,
  // SECURITY.md and docs/PLUGIN_SANDBOXING.md carry the copies behind `<!-- replicated-block: -->`
  // markers, and all three name this file by path — five citations between them — as the thing
  // holding them to it. It is the ONLY reader of those markers in the tree, so deleting it leaves
  // every one of those sentences standing, promising a gate that is gone, while the copies go back
  // to drifting freely. They had: two of three copies were FALSE in the present tense, and nothing
  // was red anywhere. That is clause (c) too — a drifted copy is invisible in a clone, in a build
  // and in a run, and surfaces only when someone reasons from the wrong copy. Measured with the file
  // and its contract.txt line removed together: test_doc_links_resolve.js,
  // test_sandbox_memory_figures_cited_once.js and test_authoring_doc_sandbox_contract.js all stayed
  // green. The links suite reads every live doc, but it checks links, and code spans only in
  // README.md and docs/QUICK_REFERENCE.md and only when they name a .md file; the five now-dangling
  // citations are code spans naming a .js file, outside both. Nothing in the tree notices but the
  // line below.
  'test_doc_replica_parity.js',
  // What an install reads, fetches and accepts before a signature is looked at. Each one holds a bound
  // that no other suite would miss.
  'test_install_source_bounds.js',
  'test_plugin_download_policy.js',
  'test_manifest_validation.js',
  // What may run and what is recorded after the install. Nothing else notices when one of these rules goes.
  'test_plugin_lifecycle_policy.js',
  'test_revoked_signer_at_boot.js',
];

/**
 * Expand an npm script transitively, following `npm run X` references, and collect
 * every testing/*.js file the resulting command graph would execute.
 *
 * The cycle guard is not decoration: a self-referential script would otherwise hang
 * the commit-stage gate rather than fail it.
 */
function reachableSuites(pkg, entry) {
  // REPAIR (merge of #74 with #76): the suite lists moved out of package.json script
  // bodies into testing/suites/<group>.txt. Resolve through the RUNNER'S OWN reader, so
  // this check cannot assert against a fiction — a regex over script bodies now sees
  // nothing and would report every policy suite as ungated.
  return new Set([...resolveSuitesForScript(pkg, entry)].filter((name) => /^test_.*\.js$/.test(name)));
}

/**
 * Every test_*.js BELOW testing/'s top level, as testing/-relative paths.
 *
 * The top-level readdirSync in main() is deliberately flat, so without this walk a
 * `git mv` of a suite into any subdirectory removes it from every comparison in this
 * file at once and stays green. Verified before fixing: moving a wired suite into
 * testing/attic/ and dropping its list line passed. And a nested suite could not be
 * re-wired anyway — helpers/suite-list.js rejects path separators in list entries —
 * so the only honest state is that no such file exists.
 *
 * Symlinked directories are not followed (Dirent.isDirectory is lstat-shaped), so
 * this cannot wander out of testing/ or into a linked node_modules.
 */
function nestedSuiteFiles(dir, relative = '') {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const rel = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      found.push(...nestedSuiteFiles(path.join(dir, entry.name), rel));
    } else if (relative !== '' && /^test_.*\.js$/.test(entry.name)) {
      found.push(rel);
    }
  }
  return found.sort();
}

/** Extract the lines of one `- id: <wanted>` item from the gate manifest. */
function manifestCheckBlock(manifestText, wanted) {
  const lines = manifestText.split('\n');
  const start = lines.findIndex((line) => new RegExp(`^\\s*-\\s+id:\\s*${wanted}\\s*$`).test(line));
  if (start === -1) return null;
  const block = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*-\s+id:\s*\S+\s*$/.test(lines[i])) break;
    block.push(lines[i]);
  }
  return block;
}

function main() {
  console.log('test_suite_coverage: every suite in testing/ is reachable from the merge bar');

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const scripts = pkg.scripts || {};

  assert.ok(
    typeof scripts[BAR_ENTRY] === 'string',
    `package.json has no "${BAR_ENTRY}" script; the merge bar's ${BAR_CHECK_ID} check invokes it`,
  );

  // ---------------------------------------------------------------------------
  // (1) The manifest end of the coupling. Reachability from test:ci is worth
  //     nothing if the bar stopped running test:ci, or started running it
  //     advisory-only. Checked as text; the gate's own parser owns the real YAML.
  // ---------------------------------------------------------------------------
  const manifestText = fs.readFileSync(MANIFEST_PATH, 'utf8');
  const barCheck = manifestCheckBlock(manifestText, BAR_CHECK_ID);
  assert.ok(
    barCheck,
    `.vibeforge/gates.yaml declares no check with id "${BAR_CHECK_ID}"; ` +
      'the suites below are reachable from a script the merge bar no longer runs',
  );
  assert.ok(
    barCheck.some((line) => new RegExp(`^\\s*run:\\s*npm run ${BAR_ENTRY}\\s*$`).test(line)),
    `.vibeforge/gates.yaml check "${BAR_CHECK_ID}" no longer runs \`npm run ${BAR_ENTRY}\`; ` +
      'this check derives coverage from that script, so the two must stay coupled',
  );
  assert.ok(
    !barCheck.some((line) => /^\s*enforce:\s*false\s*$/.test(line)),
    `.vibeforge/gates.yaml check "${BAR_CHECK_ID}" is advisory (enforce: false); ` +
      'the suites it runs are then reported, not required',
  );
  assert.ok(
    !barCheck.some((line) => /^\s*stage:\s*manual\s*$/.test(line)),
    `.vibeforge/gates.yaml check "${BAR_CHECK_ID}" is stage: manual, so it is outside the ` +
      'default bar and the suites it runs are gated by nothing',
  );
  console.log(`  ok gates.yaml "${BAR_CHECK_ID}" runs \`npm run ${BAR_ENTRY}\` and blocks`);

  // ---------------------------------------------------------------------------
  // (2) What the bar reaches, versus what exists on disk.
  // ---------------------------------------------------------------------------
  const gated = reachableSuites(pkg, BAR_ENTRY);
  const onDisk = fs
    .readdirSync(TESTING_DIR)
    .filter((name) => /^test_.*\.js$/.test(name))
    .sort();

  // Anti-vacuity: if the expander stops matching — a script renamed, the regex
  // broken — `gated` empties out and every comparison below would still "pass" in
  // the sense of finding no contradiction between two empty sets. It would not,
  // because the ungated list would then be every file; assert it directly anyway,
  // so the failure names the cause rather than 65 symptoms.
  assert.ok(
    gated.size > 0,
    `expanding "${BAR_ENTRY}" found no testing/*.js at all — the script graph walk is broken, ` + 'not the wiring',
  );

  // A suite hidden in a subdirectory is outside `onDisk` and outside every suite
  // list's grammar, so it runs nowhere and no comparison below can notice.
  const nested = nestedSuiteFiles(TESTING_DIR);
  assert.deepEqual(
    nested,
    [],
    `test_*.js files exist below testing/'s top level, where no suite list can name them ` +
      `and this check cannot see them: ${nested.join(', ')}. Suites live flat in testing/ — ` +
      'move them back up, or rename them out of the test_*.js namespace if they are fixtures.',
  );

  const missingFromDisk = [...gated].filter((name) => !onDisk.includes(name)).sort();
  assert.deepEqual(
    missingFromDisk,
    [],
    `the merge bar runs suites that do not exist in testing/, so it fails on a missing file ` +
      `rather than on a defect: ${missingFromDisk.join(', ')}`,
  );

  const ungated = onDisk.filter((name) => !gated.has(name) && !Object.prototype.hasOwnProperty.call(NOT_GATED, name));
  if (ungated.length > 0) {
    const detail = ungated.map((name) => `  testing/${name}`).join('\n');
    assert.fail(
      `these suites exist but the merge bar never runs them, so they gate nothing:\n${detail}\n` +
        `Wire each into a test:policy:* group (or into test:smoke) so \`npm run ${BAR_ENTRY}\` ` +
        'reaches it, or add it to NOT_GATED in this file with the reason it is exempt.',
    );
  }
  console.log(`  ok all ${gated.size} suite(s) on disk are reachable from ${BAR_ENTRY}`);

  // ---------------------------------------------------------------------------
  // (3) The exemption list stays honest in both directions.
  // ---------------------------------------------------------------------------
  const staleExempt = Object.keys(NOT_GATED)
    .filter((name) => !onDisk.includes(name))
    .sort();
  assert.deepEqual(
    staleExempt,
    [],
    `NOT_GATED exempts suites that no longer exist in testing/; delete the entries: ${staleExempt.join(', ')}`,
  );

  const exemptButWired = Object.keys(NOT_GATED)
    .filter((name) => gated.has(name))
    .sort();
  assert.deepEqual(
    exemptButWired,
    [],
    'NOT_GATED exempts suites the merge bar now runs anyway; delete the entries so the list ' +
      `keeps meaning what it says: ${exemptButWired.join(', ')}`,
  );
  console.log(`  ok ${Object.keys(NOT_GATED).length} documented exemption(s) still accurate`);

  // ---------------------------------------------------------------------------
  // (4) The deletion floor. Derivation cannot see a file removed alongside its
  //     script entry, so these names are asserted directly.
  // ---------------------------------------------------------------------------
  // A floor suite must RUN, not merely exist. A name in both MUST_EXIST and
  // NOT_GATED would pass everything else here while the suite runs nowhere: the
  // exemption satisfies the ungated scan and the file's presence satisfies the
  // floor. Verified before fixing: exempting test_integrity_dist_hash.js and
  // deleting its integrity.txt line stayed green.
  const flooredExempt = MUST_EXIST.filter((name) => Object.prototype.hasOwnProperty.call(NOT_GATED, name)).sort();
  assert.deepEqual(
    flooredExempt,
    [],
    'these MUST_EXIST floor suites are also exempted in NOT_GATED, which un-gates them while ' +
      'this check stays green — a floor suite must be wired, not merely present: ' +
      flooredExempt.join(', '),
  );

  const deleted = MUST_EXIST.filter((name) => !onDisk.includes(name)).sort();
  if (deleted.length > 0) {
    assert.fail(
      `security and integrity regression suites have been deleted from testing/:\n` +
        deleted.map((name) => `  testing/${name}`).join('\n') +
        '\nIf the coverage is genuinely going away, say so: remove the name from MUST_EXIST in ' +
        'this file in the same commit, and explain why in the commit body.',
    );
  }
  console.log(`  ok all ${MUST_EXIST.length} floor suite(s) still present`);

  console.log('PASS test_suite_coverage');
}

try {
  main();
} catch (error) {
  console.error('FAIL test_suite_coverage');
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
