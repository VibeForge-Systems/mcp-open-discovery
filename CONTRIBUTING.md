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
