# Contributing to MCP Open Discovery

Thanks for your interest in contributing. This document covers how to build, test, and
propose changes.

## Development setup

Requirements: Node.js `^22.15.0 || >=24` — the range `engines.node` in `package.json` declares.
Node 23 satisfies neither arm and npm reports `EBADENGINE` on it, which is a hard failure under
`engine-strict`. The 22.15.0 floor is the systemd unit's `node --use-system-ca`, a flag that only
reached the 22.x line in 22.15.0; the `>=24` arm is the LTS line the `docker/Dockerfile` image
pins.

```bash
npm install
npm run build        # compiles the typed runtime AND the built-in plugins
npm run typecheck    # type-only check
npm test             # transport smoke + OAuth enforcement + typed policy suites
```

`npm run build` runs both `build:ts` (the `src/` runtime into `dist-ts/`) and
`build:plugins` (each package under `plugins/src/*` into its own `dist/`). The server
loads built-in plugins from `plugins/src/*/dist`, so a build must produce those before
the server will start.

## Making changes

- Match the existing TypeScript style and structure. Run `npm run lint` before submitting; the
  merge bar blocks on it at commit stage.
- Formatting is enforced: `npm run format:check` must be clean, and the merge bar blocks
  on it. Run `npm run format` (or `npx prettier --write` on the files you touched) before
  committing. The tree was normalised in one sweep commit; run
  `git config blame.ignoreRevsFile .git-blame-ignore-revs` once so `git blame` skips it
  (GitHub's blame view reads that file automatically).
- Keep runtime configuration driven by environment variables (see
  `docs/ENVIRONMENT_VARIABLES.md`); do not hardcode secrets or hostnames.
- Add or update tests under `testing/` for behavior changes. Security-relevant changes
  (auth, plugin integrity, transports) must include a regression test, and that test must fail
  with the fix reverted: a guard whose suite stays green without it is not covered. A fix that
  closes only part of a reported problem says what remains open, rather than calling it fixed.
- Wire a new policy suite by **appending one line** to the right list in
  `testing/suites/` (`integrity`, `sandbox`, `capabilities`, `plugins`, `contract`) —
  not to a `test:policy:*` line in `package.json`, which is where concurrent branches
  used to collide. Those lists are `merge=union` in `.gitattributes`, so two branches
  adding different suites merge without a conflict. Run one group with
  `npm run test:policy:<group>`.
- Update the relevant docs under `docs/` when behavior changes.

## Dependencies and pins

`@modelcontextprotocol/sdk` is pinned to an exact version in `package.json`, with no range. Its
minor releases have changed behavior this server depends on, such as how the HTTP transport
converts Node requests and what `registerTool` accepts as an input schema, so moving it is a
reviewed change rather than a lockfile refresh. `amqp-mcp-transport` is pinned to a release
tarball; see [AMQP](docs/TRANSPORT_ARCHITECTURE.md#amqp).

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

The merge bar's `vuln-scan` check runs `npm audit --audit-level=high`. An advisory of high severity
or above fails it, and a moderate one leaves it green by design.

## Tests that need a live service

`testing/test_amqp_broker_smoke.js` sends `initialize` and `tools/list` through a real RabbitMQ
broker to a server attached to it. It cannot run on a bare checkout, and no merge-bar check starts a
broker, so `testing/test_suite_coverage.js` lists it under `NOT_GATED`. Run it by hand when you
change the AMQP adapter or move the `amqp-mcp-transport` pin:

```bash
TRANSPORT_MODE=http,amqp npm run docker:up:amqp
node testing/test_amqp_broker_smoke.js
```

The first command starts the lab broker and a server on AMQP. The suite connects with `AMQP_URL`,
which defaults to that broker on `localhost:5672`. It is also where the AMQP contract clauses that
no pinned assertion reaches become testable; see item 4 under
[§7 of AMQP_SESSION_MODEL.md](docs/AMQP_SESSION_MODEL.md#7-what-must-be-true--status-and-where-each-clause-is-now-pinned).

## Pull requests

1. Fork and create a feature branch.
2. Ensure `npm run build`, `npm run typecheck`, and `npm test` pass.
3. Describe the change and its motivation; link any related issue.
4. Do not commit build output (`dist-ts/`, `plugins/src/*/dist/`), `.env`, or `data/`.

## Writing documentation

### Where pages go

- `docs/` is flat: one page per topic. The exceptions are `docs/adr/` for architecture decision
  records (see [the ADR index](docs/adr/README.md)), `docs/archive/` for historical records, and
  `docs/mcp-od-marketplace/specs/schemas/` for the plugin manifest schema.
- Project policy files live at the repository root, where GitHub looks for them: `SECURITY.md`,
  `CODE_OF_CONDUCT.md`, `CHANGELOG.md`, this file, and any new one such as a support policy.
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

Seven suites read documentation. The merge bar fails when a path, heading or sentence they pin
moves, so a doc move or rewrite lands in the same commit as the test change it needs.

- `testing/test_doc_links_resolve.js`: every relative link in every Markdown file outside `plugins/`
  and the archived records resolves, and every `#anchor` into a Markdown page matches one of its
  headings or an `id`, so renaming a heading means updating the links to it; issue and pull request
  templates carry no relative links. A file git ignores is not checked and counts as missing when
  a page links to it. `docs/README.md` links, exactly once, every page and JSON file under `docs/`
  except the individual ADRs and the archive, plus `SECURITY.md`, `CONTRIBUTING.md`,
  `CHANGELOG.md`, `CODE_OF_CONDUCT.md` and, once it exists, `SUPPORT.md`; `docs/adr/README.md` links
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
  line names. Edit the source and the copies together; any other file carrying the markers fails,
  archived copies included.
- `testing/test_sandbox_memory_figures_cited_once.js`: the measured sandbox memory figures appear
  only in the measured-figures block of `docs/PLUGIN_SANDBOXING.md`, at most 60 lines with at least
  five table rows. Restating one in any other `.md`, `.ts` or `.js` file, or elsewhere on that page,
  fails. Its `NAMED_FILES` list names both sandbox design docs, so moving one changes the test.
- `testing/test_env_docs_parity.js`: every upper-snake-case name with an underscore in
  `docs/ENVIRONMENT_VARIABLES.md` is a variable the code reads or one the test exempts, and the page
  documents each variable on the test's `SECURITY_SENSITIVE` list that the code reads, and every
  boolean the boot gate checks.
- `testing/test_authoring_doc_sandbox_contract.js`: `docs/PLUGIN_AUTHORING.md` keeps its H1,
  `# Plugin Authoring And Packaging`, and the phrases "child process", "co-tenant",
  `ERR_ACCESS_DENIED` and `MCPOD_SANDBOX_TIER`.
- `testing/test_manifest_identity.js`: the manifest schema keeps its path, and its name and version
  patterns and length limits match `src/plugins/manifest-identity.ts`. `package.json` `files`,
  `docker/Dockerfile` and `scripts/server.env.template` also depend on that path.

They run in the `contract` and `integrity` policy groups. To run one alone, use
`node testing/<suite>.js`; the AMQP and manifest suites read `dist-ts/`, so run `npm run build:ts`
first.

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

Use your real name and an address you can be reached at. A pull request whose commits are
not all signed off will not be merged; amend them with `git rebase --signoff main` and
force-push your branch.

## License

By contributing, you agree that your contributions are licensed under the project's
[MPL-2.0](LICENSE) license. Licensing for every file is declared in
[`REUSE.toml`](REUSE.toml); keep it accurate if you add third-party material.
