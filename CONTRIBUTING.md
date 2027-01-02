# Contributing to MCP Open Discovery

Thanks for your interest in contributing. This document covers how to build, test, and
propose changes.

## Development setup

Requirements: Node.js `^22.15.0 || >=24`, the `engines.node` range in `package.json`, and the rest
of [Requirements](docs/INSTALL.md#requirements), which also says where the range comes from.

```bash
npm ci
npm run build        # compiles the typed runtime AND the built-in plugins
npm run typecheck    # type-only check
npm test             # builds the runtime, then the smoke and policy suites
npm run test:ci      # full build plus every suite the merge bar runs
```

`npm ci` installs exactly what `package-lock.json` records. It does not arm the git hooks that run the
[merge bar](#the-merge-bar); [Installing the hooks](#installing-the-hooks) does.

`npm run build` runs both `build:ts` (the `src/` runtime into `dist-ts/`) and
`build:plugins` (each package under `plugins/src/*` into its own `dist/`). The server
loads built-in plugins from `plugins/src/*/dist`, so a build must produce those before
the server will start. Every build script compiles through `scripts/tsc-build.js`, which, after a
successful compile, deletes the compiled files in the project's `outDir` that the compile no longer emits, so a
renamed or deleted module leaves nothing behind in `dist-ts/` or a plugin's `dist/`.

## Making changes

- Match the existing TypeScript style and structure. Run `npm run lint` before submitting; the
  merge bar blocks on it at commit stage. `npm run lint` and `npm run typecheck` read the TypeScript
  under `src/` and `plugins/src/` only; the suites under `testing/` are JavaScript, which only the
  Prettier check covers.
- Formatting is enforced: `npm run format:check` must be clean, and the merge bar blocks
  on it. Run `npm run format` (or `npx prettier --write` on the files you touched) before
  committing. `.git-blame-ignore-revs` lists the commits that only reformatted the tree; run
  `git config blame.ignoreRevsFile .git-blame-ignore-revs` once so `git blame` skips them
  (GitHub's blame view reads that file automatically).
- Keep runtime configuration driven by environment variables (see
  `docs/ENVIRONMENT_VARIABLES.md`); do not hardcode secrets or hostnames.
- Add or update tests under `testing/` for behavior changes. Security-relevant changes
  (auth, plugin integrity, transports) must include a regression test, and that test must fail
  with the fix reverted: a guard whose suite stays green without it is not covered. A fix that
  closes only part of a reported problem says what remains open, rather than calling it fixed.
- A suite is a plain Node script, `testing/test_<name>.js`, that exits non-zero when it fails.
  Wire a new one by **appending one line**, its bare file name such as `test_example.js`, to the
  group list in `testing/suites/` for what it tests, not to a `test:policy:*` line in
  `package.json`:
  - `integrity.txt`: plugin archives and their limits, integrity checks, signatures and the trust
    store, install and removal, and the built-in bundles;
  - `sandbox.txt`: the shared sandbox child, its grants, routing and IPC, and how a permission
    refusal is reported;
  - `capabilities.txt`: what a plugin registers, capability gates and ordering, deactivation and
    update;
  - `plugins.txt`: the tools of individual built-in plugins, and discovery-claim extraction;
  - `contract.txt`: configuration and environment parsing, the docs, the merge bar and its hooks,
    the generated reference, and the other contracts that cross the tree.

  Those lists are `merge=union` in `.gitattributes`, so two branches adding different suites merge
  without a conflict. The `test:smoke` line in `package.json` holds the HTTP, OAuth and AMQP
  transport suites, which `npm test` and `npm run test:ci` run before the groups; a new transport
  smoke suite goes on that line.

- A suite that needs a live service cannot run in the bar; it goes on the `NOT_GATED` list in
  `testing/test_suite_coverage.js`, with the reason, instead
  ([Tests that need a live service](#tests-that-need-a-live-service)). A suite also goes on that
  file's `MUST_EXIST` list when deleting it would reopen a class of failure, by the criteria in the
  comment above the list: it is an enforcement mechanism, it pins a security or integrity property
  of the plugin supply chain, or it is the only check on an invariant with no local symptom.
- A suite that opens a listening socket binds port 0 and reads the assigned port back
  (`listenEphemeral` and `boundPort` in `testing/helpers/ephemeral.js`).
  `testing/test_tests_bind_ephemeral_ports.js` fails on a suite that names a port.
- Run one group with `npm run test:policy:<group>`, and all five with `npm run test:policy`, which
  builds the runtime and the plugins first. A group runs every suite on its list in order, names
  each failure at the end and exits with the first failure's status; `VF_FAIL_FAST=1` stops it at
  the first failure. Run one suite with `node testing/<suite>.js` after `npm run build`.
- Update the relevant docs under `docs/` when behavior changes.

## The merge bar

`.vibeforge/gates.yaml` declares the checks a change must pass, and `.vibeforge/gate.sh` runs them.
The git hooks in `.vibeforge/hooks/` run the gate before every commit and every push, and the `CI`
workflow runs the same manifest, so a local pass and a CI pass mean the same commands ran.

### Installing the hooks

Run this once in each clone you commit from. Installing dependencies does not do it for you:

```bash
npm run hooks:install
```

It sets `core.hooksPath` to `.vibeforge/hooks`, a directory of the working tree. Git then runs the
hook files of whatever branch is checked out, so before you check out a branch you have not read,
turn them off with `git config --unset core.hooksPath`. The `CI` workflow checks every pull request
whether or not the hooks are armed.

### What protects main

A ruleset on `main` takes changes through a pull request only, and refuses deletion and force pushes.
A pull request merges when `merge-bar` and `docker-build` have passed on a branch that is up to date
with `main`. An approving review is not required by the ruleset.
[`.github/CODEOWNERS`](.github/CODEOWNERS) names who is asked to review the paths a security decision
rests on: the sandbox, the plugin manager, the runtime with OAuth, the installer, and the workflows.

### What runs at each stage

The pre-commit hook runs `.vibeforge/gate.sh --stage commit`, the fast subset:

- `gate-manifest-parses`: `.vibeforge/gates.yaml` itself parses;
- `gate-summary-selftest`: the last lines of a run claim no more than the run proved;
- `no-merge-markers` and `no-crlf`: no conflict markers in tracked files, and no CRLF line endings
  in the index;
- `shell-syntax`: every tracked shell script and hook parses under `bash -n`;
- `lockfile-sync`: `package-lock.json` agrees with `package.json`;
- `toolchain-matches-lockfile`: the installed TypeScript, ESLint and Prettier are the versions the
  lockfile pins;
- `plugin-integrity-fresh`: each built-in plugin the commit touches still matches its committed
  bundle (see [Changing a built-in plugin](#changing-a-built-in-plugin));
- `security-suites-wired`: every `testing/test_*.js` suite is reachable from `npm run test:ci`;
- `license-notice`: the package declares MPL-2.0, every license `REUSE.toml` names has its text, and
  `LICENSE` and `NOTICE` go into the package and the image;
- `typecheck` and `lint`: `npm run typecheck` and `npm run lint`.

The pre-push hook runs `.vibeforge/gate.sh`, the push stage, which is every commit-stage check plus:

- `typecheck-strict`: `npm run typecheck:strict`;
- `ci-suite`: `npm run test:ci`, which builds the runtime and every built-in plugin, then runs the
  smoke suites and the policy suites;
- `no-large-files`: no tracked file over 5 MiB;
- `secret-scan`: a gitleaks scan of the working tree;
- `secret-scan-outgoing`: a gitleaks scan of the commits the push would publish, their merge
  resolutions and their messages;
- `identity-check`: every email address in those commits' authors, committers and trailers matches
  `.vibeforge/allowed-identities`;
- `vuln-scan`: `npm audit --audit-level=high`, which needs network access;
- `format`: `npm run format:check`.

Two checks are manual, outside both hooks: `docker-image` builds the container image, and
`secret-scan-history` runs gitleaks over the whole git history. Run them by id with `--only`.

```bash
.vibeforge/gate.sh                       # the push stage: every commit and push check
.vibeforge/gate.sh --stage commit        # the commit-stage subset
.vibeforge/gate.sh --only docker-image   # the named checks only, manual ones included
.vibeforge/gate.sh --all                 # every check, manual ones included
.vibeforge/gate.sh --list                # each check and its stage
.vibeforge/gate.sh --explain <id>        # why a check exists
```

The `NOT COVERED` block at the top of `.vibeforge/gates.yaml` lists what a local pass does not
cover, such as a Node version other than the one on `PATH`, a clean checkout, and anything that
needs a live service.

### Exit codes and skips

`.vibeforge/gate.sh` exits 0 when every selected check passed, 1 when one failed, 2 when one was
skipped for a missing tool, and 3 on a usage or manifest error. A deliberate skip, and a skip
accepted with `VF_GATE_ALLOW_SKIP=1`, leave the exit at 0 when nothing failed. The hooks refuse the
commit or push on any non-zero exit.

A check whose tool is missing, or is present at a version other than its pin, reports `SKIP`. That
is a gap in what the bar declares, so it exits 2 and blocks like a failure. Install the tool the
`SKIP` line names, or accept the gap for one run with `VF_GATE_ALLOW_SKIP=1`. The secret scans pin
gitleaks 8.30.1: on Linux x64 the gate downloads that build into its cache
(`~/.cache/vibeforge-gate` by default) on first use, and `.vibeforge/gate.sh --fetch` does it ahead
of time.

A deliberate skip is different. `vuln-scan` declares `VF_SKIP_VULN_SCAN`, so
`VF_SKIP_VULN_SCAN=1 git push` skips that one check, for example when an advisory has no fix yet or
the registry cannot be reached. The run does not block on the skip, and ends with
`GATE PASSED WITH DELIBERATE SKIPS` and the ids of the checks that did not run.

### Bypassing a hook

`git commit --no-verify` and `git push --no-verify` skip the hooks, and with them every check.
Prefer `VF_SKIP_VULN_SCAN=1` or `VF_GATE_ALLOW_SKIP=1`, which drop one check or one gap. A bypass
skips only the local run: the `CI` workflow, `.github/workflows/ci.yml`, runs
`.vibeforge/gate.sh` on Node 24 for every pull request and every push to `main` or a `launch-**`
branch, without
`VF_GATE_ALLOW_SKIP`, and then builds the container image with `--only docker-image`. Whether the
workflow runs is a repository setting.

### What the hooks guard

- **The pushed ref is the tree under test.** The bar checks the working tree, so the pre-push hook
  refuses to push a ref whose commit is not the checked-out `HEAD`. Push a branch from the worktree
  that has it checked out.
- **The bar does not change the repository it measures.** The hooks record `HEAD`, the branch and
  tag refs, the status and diff of tracked files, and the local git config before the run, compare
  them after it, and refuse if any of it moved. `testing/test_gate_does_not_mutate_repo.js` pins that guard.
- **A suite cannot drop out unnoticed.** Suites are plain Node scripts with no test framework.
  `testing/test_suite_coverage.js`, the `security-suites-wired` check, fails when a suite in
  `testing/` is reachable from nothing `npm run test:ci` runs and its `NOT_GATED` list does not name
  it with a reason. Its `MUST_EXIST` list names the security and integrity suites whose removal
  fails the bar.

## Changing a built-in plugin

A built-in plugin has its source in `plugins/src/<name>/` and compiles into
`plugins/src/<name>/dist/`, which git ignores. What ships is the committed bundle,
`plugins/builtin/<name>@<version>.zip`, and the `dist` block of `plugins/src/<name>/mcp-plugin.json`,
which records the compiled output. A change under `plugins/src/<name>/` lands with both refreshed:

```bash
npm run build:plugins            # or npm run build:plugin:<name>
npm run build:plugins:blessed    # refreshes each manifest's dist block and each bundle
npm run docs:reference           # regenerates docs/reference/ from the build
git add plugins/src/<name>/mcp-plugin.json plugins/builtin/<name>@<version>.zip docs/reference/
```

`npm run build:plugins:blessed` runs `plugins/scripts/build-blessed-plugins.js`. It skips a plugin
with no `dist/`, so build first. It rewrites a manifest only when its record changed and a bundle
only when its content changed, so plugins you did not touch stay unchanged. Reformatting a plugin's
`.ts` files changes its compiled output too, and needs the same rebuild. The record is an
`mcpod-dist-v2` value, and the build refuses a staged `dist/` that breaks the
[bundle layout rules](docs/PLUGIN_AUTHORING.md#bundle-layout), naming the entry and its code. It
first removes dot-entries and empty directories from its staging copy, which a vendored package can
bring in, and prints a `[PRUNE] <name>: dist/<path>` line for each; a built-in normally prints
none, so read any that appear.

The bar checks the result twice:

- **At commit**, `plugin-integrity-fresh` runs `plugins/scripts/check-plugin-integrity-freshness.js`
  on each plugin the commit touches. It reads the staged files, not the working tree, so `git add`
  the rebuilt manifest and bundle before committing again. It refuses the commit when the bundle the
  staged manifest names is not in the commit, which is also what a `version` change without a new
  bundle produces, or when that bundle's manifest differs from the source manifest in anything but
  the fields packaging writes. It also refuses any commit while a committed
  `plugins/src/*/mcp-plugin.json`, or the manifest inside a touched bundle, records a `dist.hash`
  that is not an `mcpod-dist-v2` value, whichever plugins the commit touches. It compares the
  record with `plugins/src/<name>/dist/` on disk too, but only warns, because `dist/` is never part
  of a commit. It prints the rebuild command. It runs no compiler, so an edited `.ts` that was never
  built passes it.
- **At push**, `npm run test:ci` builds every plugin and runs the blessed build again:
  `testing/test_blessed_build_is_content_addressed.js` fails if that would change a committed
  bundle, `testing/test_builtin_bundles_verify.js` puts every committed bundle through the checks an
  installed bundle gets, and `testing/test_dist_hash_v2_parity.js` holds the server, the packager
  and the `marketplace` plugin's copy of the hash to the shared vectors in
  `testing/fixtures/dist-hash-v2-vectors.json`. That copy, `plugins/src/marketplace/src/dist-hash-v2.ts`,
  must stay byte-identical to `src/plugins/integrity/dist-hash-v2.ts`: change both together.

`npm run docs:reference` reads the built server and plugins, so run it after the build. A change
that alters what the generated pages say fails at push until they are regenerated and committed
([Where pages go](#where-pages-go)).

Some modules are shared by several plugins. Each `plugins/scripts/<module>-canonical.ts` is copied
into every plugin that has a `src/<module>.ts`. Edit the canonical file, run `npm run sync:shared`,
then rebuild, re-bless and regenerate as above for each plugin it changed, and commit the synced
`src/<module>.ts` copies with those plugins' manifests and bundles.
`node plugins/scripts/sync-shared.js --check` reports drift without writing, and
`testing/test_shared_ts_sync.js` fails while any copy differs.

`npm run validate:typed-plugin:<name>` installs the committed bundle as a signed, non-built-in
plugin, checks that it activates and registers the capabilities its manifest names, then deactivates
and uninstalls it, in a temporary data directory. `npm run validate:typed-plugin-manager`, with no
name, validates `net-utils`. The merge bar does not run either.

## Dependencies and pins

`@modelcontextprotocol/sdk` is pinned to an exact version in `package.json`, with no range. Its
minor releases have changed behavior this server depends on, such as how the HTTP transport
converts Node requests and what `registerTool` accepts as an input schema, so moving it is a
reviewed change rather than a lockfile refresh. `@vibeforge-systems/amqp-mcp-transport` is pinned
to an exact npm version too, and this server's direct `amqplib` range matches the one that package
declares; see [AMQP](docs/TRANSPORT_ARCHITECTURE.md#amqp).

To validate an SDK bump, run `npm run typecheck`, `npm run typecheck:strict` and `npm run test:ci`,
or the push-stage bar, `.vibeforge/gate.sh`, which runs all three. The suites that exercise the SDK
most directly are:

- `npm run test:smoke`: the HTTP, OAuth and AMQP transport suites;
- `testing/test_stateless_http_post.js`: the stateless HTTP path, and the
  [real-object invariant](docs/TRANSPORT_ARCHITECTURE.md#http) it guards;
- `testing/test_stdio_boot_handshake.js`: a booted server's handshake and negotiated
  [protocol version](docs/TRANSPORT_ARCHITECTURE.md#protocol-versions);
- `testing/test_conformance_harness.js`: what the server registers, against what the wire lists;
- `testing/test_typed_policy_enforcements.js`: plugin activation through `registerTool`.

The SDK converts HTTP requests with `@hono/node-server`, a transitive dependency it declares as a
range. Regenerating the lockfile can move that package without moving the SDK pin. When it moves,
validate the change as an SDK bump.

### Raising a pin

Everything an install, an image build or CI downloads by URL, tag or branch is pinned to its content
([What is pinned](docs/INSTALL.md#what-is-pinned)), and `testing/test_download_pins.js` fails when a
new download is not. Raise a pin in a pull request of its own.

- **Container images, actions and npm packages.** Dependabot raises them, as
  `.github/dependabot.yml` configures. By hand, take an image's digest from
  `docker buildx imagetools inspect <image>:<tag>`, the one of the whole index rather than of one
  platform, and change every place that names the image.
- **cloudflared.** Dependabot does not read `scripts/lib/pins.env`. Set `CLOUDFLARED_VERSION`, and
  take the three checksums from the release notes at
  `https://github.com/cloudflare/cloudflared/releases`, then compare them with `sha256sum` of the
  downloaded packages.
- **The MIB files.** Set `MIBS_COMMIT` to the commit of a LibreNMS release, read what changed in the
  files the list names, and replace their checksums with `sha256sum` of the files at that commit.
- **What builds the published image.** `BUILDKIT` and `SBOM_SCANNER` in
  `.github/workflows/release-image.yml`, which Dependabot does not read there. Take the digests as for
  the container images above.
- **gitleaks.** Change `tool_version`, `fetch` and `fetch_sha256` in `.vibeforge/gates.yaml`, in every
  check that has them. The checksum is in the `checksums.txt` of the gitleaks release.

### Advisories

The merge bar's `vuln-scan` check runs `npm audit --audit-level=high`. An advisory of high severity
or above fails it, and a moderate one leaves it green by design.

## Tests that need a live service

`testing/test_amqp_broker_smoke.js` sends `initialize` and `tools/list` through a real RabbitMQ
broker to a server attached to it. It cannot run on a bare checkout, and no merge-bar check starts a
broker, so `testing/test_suite_coverage.js` lists it under `NOT_GATED`. Run it by hand when you
change the AMQP adapter or move the `@vibeforge-systems/amqp-mcp-transport` pin:

```bash
TRANSPORT_MODE=http,amqp npm run docker:up:amqp
node testing/test_amqp_broker_smoke.js
```

The first command starts the lab broker and a server on AMQP. The suite connects with `AMQP_URL`,
which defaults to that broker on `localhost:5672`. It is also where the AMQP contract clauses that
no pinned assertion reaches become testable; see item 4 under
[§7 of the AMQP transport contract](docs/AMQP_SESSION_MODEL.md#7-what-must-be-true--status-and-where-each-clause-is-now-pinned).

`testing/test_keycloak_levels_live.js` starts Keycloak in Docker, sets up a realm with the files of a
release that had no permission levels, signs a person in to it, and upgrades it with this tree's
`scripts/keycloak-realm.js`. Run it when you change that script, `docker/keycloak-realm.json`, the scopes
the server advertises or the Keycloak version. It takes about half a minute once the image is there, and
needs the full git history:

```bash
npm run build:ts && node testing/test_keycloak_levels_live.js
```

`testing/test_snmp_container_live.js` checks, with a real docker daemon, that an SNMP command which
times out or is cancelled leaves no process in the container it ran in. Run it by hand when you change
how the snmp plugin uses `docker exec`. It needs an image that has `sh`, `timeout`, `snmpget` and
`sleep`, as the server's own image does:

```bash
npm run docker:build
npm run build:ts
MCPOD_TEST_SNMP_IMAGE=<the image> node testing/test_snmp_container_live.js
```

## Pull requests

1. Fork and create a feature branch.
2. Arm the hooks, so `.vibeforge/gate.sh` passes at commit and at push (see
   [The merge bar](#the-merge-bar)).
3. Describe the change and its motivation; link any related issue.
4. Add a line under `## [Unreleased]` in `CHANGELOG.md` for a change a user or operator would
   notice.
5. Do not commit build output (`dist-ts/`, `plugins/src/*/dist/`), `.env`, or `data/`. The
   built-in bundles under `plugins/builtin/` are the exception; see
   [Changing a built-in plugin](#changing-a-built-in-plugin).

## Releasing

The product version is the `version` field of `package.json`. A release sets the same string in
ten files:

- `package.json` and `package-lock.json`: `npm version <version> --no-git-tag-version` writes both
  without committing or tagging;
- `src/runtime/metadata.ts`, `APP_VERSION`: the version the server reports as `serverInfo.version`
  and in the `version` field of `GET /health`;
- `docker/Dockerfile`: the `org.opencontainers.image.version` label;
- `docker/compose.release.yml` and `docker/compose.nmap.yml`: the default of `MCP_IMAGE_TAG`;
- `docker/compose.yml` and `docker/compose.amqp-smoke.yml`: the tag of the `mcp-server` image,
  `vibeforgesystems/mcp-open-discovery:<version>`;
- `README.md`: the Version badge, whose shields.io label writes each `-` in the version as `--`;
- `SECURITY.md`: the current version under Supported Versions. Check its table, and the support
  window in `SUPPORT.md`, as well when the release changes which versions receive fixes.

`testing/test_release_image.js` checks the two published-image files, and the merge bar's
`docker-image` check compares the label and what the server reports with `package.json`. Nothing checks
the rest.

The same release commit also updates `CHANGELOG.md`:

1. Rename `## [Unreleased]` to `## [<version>] - <YYYY-MM-DD>`, with the release date, and add a
   new, empty `## [Unreleased]` above it. When the file already has a `## [<version>]` heading, as
   it has for `1.0.0-beta.1` until that version is tagged, add the date to that heading instead and
   move any entries under `## [Unreleased]` into it.
2. Point the link definitions at its foot at the tag the release will carry: `[Unreleased]` at
   `compare/v<version>...HEAD`, and `[<version>]` at `compare/v<previous>...v<version>`, or at
   `tree/v<version>` for the first tagged release.

Look for newer versions of what [Dependabot does not raise](#raising-a-pin) before a release.

Run every check on the release commit, the manual ones included: `.vibeforge/gate.sh --all`. That
adds the container image build and the gitleaks scan of the whole history to the push stage. Once
the release commit is on `main` and CI has passed on it there, tag it `v<version>` and push the tag.
Release tags follow the convention `v<version>`, such as `v1.0.0-beta.1`.

### The container image

The tag starts `.github/workflows/release-image.yml`. It builds the image for each architecture, checks
it, and then waits: nothing is published until a reviewer of the `release` environment approves the run,
under **Actions** in the repository. A published version never changes, so a mistake in one is repaired by
the next version.

Before the first release, someone who administers the repository creates that environment, under
**Settings**, **Environments**: name it `release`, add the maintainers as required reviewers, and limit
it to tags that match `v*`. The workflow stops when the environment is missing or requires no reviewer.
After the first release, someone who administers the organization opens the package's settings and makes
it public: GitHub creates every package private, and one that is public stays so.

After each release, verify the image as an operator would, with the command under
[The published image](docs/INSTALL.md#the-published-image).

## Writing documentation

### Where pages go

- `docs/` is flat: one page per topic. The exceptions are `docs/adr/` for architecture decision
  records (see [the ADR index](docs/adr/README.md)), `docs/archive/` for historical records,
  `docs/reference/` for the generated reference, and `docs/mcp-od-marketplace/specs/schemas/` for
  the plugin manifest schema.
- `docs/reference/` is generated: `scripts/gen-tool-reference.js` writes `TOOLS.md`, `PLUGINS.md`
  and `PLUGIN_MANIFEST.md` there from the built server, the built-in plugin manifests and sources,
  and the manifest schema. Do not edit those pages by hand: change the code, manifest or schema, run
  `npm run docs:reference`, and commit the regenerated pages in the same commit.
  `testing/test_generated_reference_fresh.js` regenerates them in the push stage and fails on any
  difference; `npm run docs:reference:check` runs the same check on its own. Text a page copies from
  a served tool or prompt, or from a manifest or the schema, is fixed at its source in
  `plugins/src/`, `src/` or the schema and then regenerated; the [writing rules](#writing-rules)
  apply to that source.
- Project policy files live at the repository root, where GitHub looks for them: `SECURITY.md`,
  `CODE_OF_CONDUCT.md`, `SUPPORT.md`, `CHANGELOG.md`, this file, and any new one.
- Add every new page to [the documentation index](docs/README.md) once, under the reader it serves.
  A new ADR goes in the ADR index instead, and an archived page in the archive index.
- Keep a live page at its path. Tests, `scripts/install_ubuntu.sh`, `scripts/server.env.template`
  and comments in `docker/compose.yml` cite doc paths.

### Writing rules

- Write in the impersonal present tense about what the code does now, without comparing it to an
  earlier or private codebase. No process narrative, no account of how a statement was corrected,
  and no argumentative asides.
- Cite code by repository path and symbol, such as `src/plugins/plugin-tier.ts` `DEFAULT_ROUTED`.
  Never cite a line number or a line of another document; link to its heading.
- Every path a page names exists, and every relative link resolves. Issue and pull request
  templates use absolute URLs.
- Dates appear only in CHANGELOG release headings, an ADR's Status and Date fields, and the archive
  index. Commit SHAs appear only in the CHANGELOG, an ADR's provenance and the archive index.
- Cite a pull request by number only if it is in this repository. Otherwise drop the reference, or,
  where provenance matters in the CHANGELOG, an ADR or the archive index, cite its merge commit. No
  tracker IDs anywhere, the archive included, and no internal tool or planning vocabulary.
- Examples use `example.com` hosts and `192.0.2.0/24` addresses, never a host, address or path from
  a real deployment. No personal email addresses or handles; a contact is a project address or link.
- State shipped defaults, credentials among them, as the files ship them. Check the file before
  calling a value a placeholder.
- The product is MCP Open Discovery, and its version is the `version` field of `package.json`. No
  other version of this product goes in a title or a template. Protocol revisions and dependency
  versions are named where they matter.
- Give each fact one home and link to it. Environment variables are defined in
  `docs/ENVIRONMENT_VARIABLES.md`, and measured sandbox figures live in `docs/PLUGIN_SANDBOXING.md`.
  Tests enforce both.

### Archiving a page

A page that no longer describes the tree is archived, not deleted. First move each statement that
is still true into the live page that owns it. Then move the page into `docs/archive/` with
`git mv`, add an archive banner at its top (a historical record, not maintained, and where its live
content went), add its row to `docs/archive/README.md` (when it was written, what it was, where its
content went), remove it from the documentation index and repoint every link to it. The archived
text is the page as it last stood plus the banner, with tracker IDs, internal tool lines, personal
details and private hosts removed. Two more strips keep the doc tests green: remove any
`replicated-block` markers, which `testing/test_doc_replica_parity.js` fails in a file that is not
declared as a copy, and any measured sandbox figure, which
`testing/test_sandbox_memory_figures_cited_once.js` allows only in the measured-figures block of
`docs/PLUGIN_SANDBOXING.md`. If
the page is in that test's `NAMED_FILES` list, update the list in the same commit. The archived
copy is not edited afterwards.

### Tests that read the docs

The suites below read documentation. The merge bar fails when a path, heading or sentence they pin
moves, so a doc move or rewrite lands in the same commit as the test change it needs.

- `testing/test_doc_links_resolve.js`: every relative link in every Markdown file outside `plugins/`
  and the archived records resolves, and every `#anchor` into a Markdown page matches one of its
  headings or an `id`, so renaming a heading means updating the links to it; issue and pull request
  templates carry no relative links. A file git ignores is not checked and counts as missing when
  a page links to it. `docs/README.md` links, exactly once, every page and JSON file under `docs/`
  except the individual ADRs and the archive, plus `SECURITY.md`, `CONTRIBUTING.md`,
  `CHANGELOG.md`, `CODE_OF_CONDUCT.md` and `SUPPORT.md`; `docs/adr/README.md` links
  every ADR, and `docs/archive/README.md` every archived file. `README.md` and
  `docs/QUICK_REFERENCE.md` also resolve each code span naming a doc file and still reference every
  target in `REQUIRED_REFERENCES`; README's "How plugin code runs" section says "host process" and
  links `SECURITY.md` and `docs/PLUGIN_SANDBOXING.md`; and the sentence README quotes from
  `SECURITY.md` appears verbatim in both. Reword that sentence in the test, `SECURITY.md` and README
  together.
- `testing/test_amqp_extension_contract.js`: `docs/AMQP_SESSION_MODEL.md` keeps a Ratified
  **Status:** line and the words "extension transport" above its `## The question` heading, its
  `## 6. The extension contract` section with the six numbered clause titles, and a `## 7.` heading
  after it.
- `testing/test_doc_replica_parity.js`: each block between `<!-- replicated-block: <id> -->`
  markers in `docs/PLUGIN_SANDBOX_DESIGN.md` is identical in every file its "Replicated verbatim"
  line names: `SECURITY.md` and `docs/PLUGIN_SANDBOXING.md`. Each block also keeps the phrase the
  test's `SENTINELS` map gives it. Edit the source and the copies together; any other file carrying
  the markers fails, archived copies included.
- `testing/test_sandbox_memory_figures_cited_once.js`: the measured sandbox memory figures appear
  only in the measured-figures block of `docs/PLUGIN_SANDBOXING.md`, at most 60 lines with at least
  five table rows. Restating one in any other `.md`, `.ts` or `.js` file, or elsewhere on that page,
  fails. Its `NAMED_FILES` list names `docs/PLUGIN_SANDBOX_DESIGN.md` and the two archived sandbox
  designs, `docs/archive/PLUGIN_SANDBOX_DESIGN_2026-11.md` and
  `docs/archive/PLUGIN_SANDBOX_TIER3_DESIGN.md`, so moving one changes the test.
- `testing/test_env_docs_parity.js`: every upper-snake-case name with an underscore in
  `docs/ENVIRONMENT_VARIABLES.md`, other than a page name followed by `.md` such as
  `OAUTH_DEPLOYMENT.md` in a link, is a variable the code reads or one the test exempts, and the
  page documents each variable on the test's `SECURITY_SENSITIVE` list that the code reads, and every
  boolean the boot gate checks.
- `testing/test_authoring_doc_sandbox_contract.js`: `docs/PLUGIN_AUTHORING.md` keeps its H1,
  `# Plugin Authoring And Packaging`, and the phrases "child process", "co-tenant",
  `ERR_ACCESS_DENIED` and `MCPOD_SANDBOX_TIER`.
- `testing/test_manifest_identity.js`: the manifest schema keeps its path, and its name and version
  patterns and length limits match `src/plugins/manifest-identity.ts`. `package.json` `files`,
  `docker/Dockerfile` and `scripts/server.env.template` also depend on that path.
- `testing/test_generated_reference_fresh.js`: each page under `docs/reference/` is byte for byte
  what `scripts/gen-tool-reference.js` generates from the current build; `TOOLS.md` has one heading
  per tool the server serves, `PLUGINS.md` one entry per `plugins/src/` directory, and
  `PLUGIN_MANIFEST.md` a heading for every top-level schema property and every `$defs` entry, and
  git does not ignore the pages. A change to a tool (the server's own included), a built-in
  manifest, a plugin's source, the tier lists in `src/plugins/plugin-tier.ts` or
  `SHARED_TIER_PLUGINS` in `src/sandbox/grants.ts`, the claim flags in
  `src/discovery-claims/sink.ts`, or the schema needs `npm run docs:reference` in the same commit.
  The suite also fails when a variable the plugin reference lists is missing from
  [the environment variable reference](docs/ENVIRONMENT_VARIABLES.md).

They run in the `contract` policy group, apart from `test_manifest_identity.js`, which is in
`integrity`, so they run at push and not at commit. Prettier formats Markdown as well, so the
push-stage `format` check, `npm run format:check`, covers every page. To run one alone, use
`node testing/<suite>.js`; the AMQP and manifest suites read `dist-ts/`, so run `npm run build:ts`
first, and the reference suite boots the built server and plugins, so run `npm run build` first.

## Security

Do not report security vulnerabilities through public issues or pull requests. See
[SECURITY.md](SECURITY.md) for the private disclosure process.

## Developer Certificate of Origin

Every commit in a pull request must be signed off under the
[Developer Certificate of Origin 1.1](https://developercertificate.org/): a statement
that you wrote the change, or otherwise have the right to submit it under this project's
license. Sign off by adding a trailer to each commit message, which `git commit -s` does
for you:

```text
Signed-off-by: Your Name <you@example.com>
```

Use your real name and an address you can be reached at. Maintainers do not merge a pull
request whose commits are not all signed off. No merge-bar check or CI job verifies the
sign-off, so it is checked in review. To sign off commits already made, run
`git rebase --signoff main` and force-push your branch.

## License

By contributing, you agree that your contributions are licensed under the project's
[MPL-2.0](LICENSE) license. Licensing for every file is declared in
[`REUSE.toml`](REUSE.toml); keep it accurate if you add third-party material.
