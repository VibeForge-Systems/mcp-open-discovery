# Security Policy

## Supported Versions

MCP Open Discovery is in the 1.0 pre-release line. The current version is `1.0.0-beta.1`, the first
public release, and no stable 1.0.x has been released yet. Security fixes land on `main` and ship in
the next 1.0 pre-release. Earlier pre-releases are not patched.

| Version                         | Supported          |
| ------------------------------- | ------------------ |
| 1.0 pre-release (latest)        | :white_check_mark: |
| earlier pre-releases            | :x:                |
| `3.0.0-alpha.1` (private build) | :x:                |

`3.0.0-alpha.1` is the version the server carried before it was published, and no public release
ever carried it. Upgrade a deployment still reporting it to the current 1.0 pre-release.

## Reporting a Vulnerability

Please report security vulnerabilities **privately** — do not open a public issue
for a security problem.

- Preferred: open a private report via GitHub Security Advisories at
  https://github.com/VibeForge-Systems/mcp-open-discovery/security/advisories/new
- If you cannot use GitHub advisories, contact the maintainers privately through the
  security contact listed on https://vibeforgesystems.com/.

When reporting, please include:

- a description of the vulnerability and its impact,
- the affected version or commit,
- steps to reproduce (a minimal proof of concept is ideal),
- any suggested remediation if you have one.

### Response expectations

- We aim to acknowledge a report within **3 business days**.
- We aim to provide an initial assessment and remediation plan within **10 business days**.
- We will coordinate a disclosure timeline with you and credit you in the release notes
  unless you prefer to remain anonymous.

## Security Model and Operator Responsibilities

MCP Open Discovery exposes infrastructure-discovery tooling and a credentials store, so
deployment security is a shared responsibility. Operators should:

- Know the default: the HTTP transport binds every interface (`HTTP_HOST` defaults to
  `0.0.0.0`, and `.env.example` and `docker/` set the same) and OAuth is off, so out of the box
  `/mcp` — every tool, plugin install and `mcp_od_credentials_get` with `reveal=true` included —
  is served to anyone who can reach the port. Before the server is reachable from a network you
  do not fully control, either bind it to loopback (`HTTP_HOST=127.0.0.1`) or enable OAuth
  (`OAUTH_ENABLED=true`; `1`, `yes` and `on` work too, and an unrecognised value stops the server
  from starting rather than leaving OAuth off) with a real `OAUTH_INTROSPECTION_ENDPOINT`, and
  set `OAUTH_AUDIENCE`, or tokens the same authorization server minted for other resources are
  accepted. A token carrying `mcp:read` reaches every tool. OAuth covers the HTTP `/mcp` route
  only: the AMQP transport has no token check, so whoever can publish to its broker can call
  every tool. The `mcp_` development-token shortcut is consulted only when no introspection
  endpoint is set, and is disabled unless `OAUTH_ALLOW_DEV_TOKENS` is on (`1`, `true`, `yes` or
  `on`) — never set it in an exposed or production environment.
- Know that loopback does not keep browsers out. The HTTP transport validates neither the `Origin`
  nor the `Host` header and answers CORS with `Access-Control-Allow-Origin: *`, so with OAuth off a
  web page open in a browser that can reach the port can call tools on `/mcp` and read the results.
  Binding to `127.0.0.1` does not prevent that when the browser runs on the same host. Wherever such
  a browser may open pages you do not trust, enable OAuth, or put the server behind a reverse proxy
  that rejects any request whose `Origin` is not on an allowlist.
  [TRANSPORT_ARCHITECTURE.md](docs/TRANSPORT_ARCHITECTURE.md#not-provided) lists what the transport
  does not check.
- Keep real secrets out of version control. `.env` and `data/` are gitignored; the
  committed `.env.example` and `docker/` files contain placeholders only.
- Provision plugin signing trust anchors out of band. The MCP tools that add and revoke trust
  anchors, `mcp_od_registry_add_signing_key` and `mcp_od_registry_revoke_signing_key`, are
  always listed but refuse to act unless `MCP_ALLOW_RUNTIME_TRUST_ANCHOR` is on (`1`, `true`,
  `yes` or `on`); `scripts/revoke-signing-key.js` withdraws a key on the host without it. The read-only
  `mcp_od_registry_list_signing_keys` shows what the store holds, revoked keys included. It
  needs no opt-in.
- Treat that trust-anchor store as a security boundary in its own right, because **every
  non-builtin install must verify against it** — the one exception being a URL install on a
  deployment that set `PLUGIN_ALLOW_UNSIGNED_NETWORK` without `REQUIRE_SIGNATURES`/
  `PLUGIN_REQUIRE_SIGNED`, which needs no signature at all — and whoever can add a key to it
  decides what installs. Outside that exception, a store holding no active key refuses every
  third-party install rather than waving it through
  (`src/plugins/integrity/signature-verifier.ts:34-82`, `src/plugins/plugin-manager.ts:1113-1119`).
  `REQUIRE_SIGNATURES=true` is not the switch that turns that on — it is narrower than its
  name, and what it does is set out under "whether an MCP client can reach any of this"
  below. Treat install-from-URL sources as untrusted, and know what a signature buys either
  way, because it is narrower than it sounds: **a signature covers the `dist/` hash string
  and nothing else.** It attests the code bytes and attests nothing about the manifest
  sitting beside them, so `permissions`, `entry`, `capabilities`, `name` and `version` can
  all be rewritten on a genuinely signed, genuinely trusted plugin without invalidating the
  signature. See "a signature does not attest it" below.
- Run the Docker lab profiles (AMQP, OAuth, SNMP, Zabbix) on trusted networks only; the
  bundled realm/compose credentials are placeholders and must be replaced. The `amqp` profile
  publishes the broker's port `5672` on every host interface with the compose default login, so
  once the server runs AMQP, anyone who reaches that port can call every tool. Before starting it,
  set `RABBITMQ_DEFAULT_USER` and `RABBITMQ_DEFAULT_PASS`, and `AMQP_URL` to match, or publish the
  port on loopback from a local compose override.

## Known limitations

Each of these is a gap the server does not close today, with what an operator does about it. The
operator responsibilities above mitigate most of them.

- **Installs of different plugins are not bounded as a group.** Each install is held to the
  [archive expansion limits](docs/ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits), and an
  install of a plugin id is refused while another operation on that id is in flight. Installs of
  different plugins run side by side, each with its own staging disk and memory, so many at once
  cost many times one. Restrict who can call `mcp_od_registry_install` and `mcp_od_store_install`
  (OAuth, network position), and keep a memory limit on the server process; the notes under those
  limits give the peak memory of one install.
- **HTTP sessions have no idle timeout and no cap.** A session lasts until the client deletes it or
  the server stops, and nothing limits how many are open, so a client that keeps opening sessions
  keeps growing the server's memory. A session that sets its log level also leaves an entry behind
  that is not removed when the session ends. With OAuth on, opening a session needs a valid token. Enable
  OAuth, or keep the port on loopback or behind a proxy that limits connections per client.
  [Not provided](docs/TRANSPORT_ARCHITECTURE.md#not-provided) lists what else the HTTP transport
  leaves out.
- **Any client can change the log notification level for every client.** A `logging/setLevel`
  request replaces the process-wide default that `LOG_LEVEL` seeds, as well as the caller's own
  level, so one client can silence or flood the log notifications every other client receives. The
  server's stderr log is unaffected. Restrict who can connect.
- **SNMP secrets are visible in the process table.** The snmp plugin passes community strings and
  SNMPv3 authentication and privacy keys to the Net-SNMP commands as arguments, so a local user can
  read them with `ps` while a request runs. Run the server on a host without untrusted local users.
  Hiding other users' processes (`ProtectProc=invisible`, or `/proc` mounted with `hidepid`) closes
  this, but it also hides `/proc` entries the snmp and net-utils plugins read, which is why the
  bundled systemd unit does not set it.
- **Tool errors pass the underlying message through.** A failed command's stderr (net-utils, nmap)
  or an exception's message reaches the client as the tool error, and can name filesystem paths and
  internal hosts. The failure reasons `mcp_od_registry_audit_log` returns carry the same messages.
  Give a tool error the same trust as a tool result, and restrict who can connect.
- **A Proxmox credential's notes can turn off TLS verification.** A Proxmox credential has explicit
  `verify_ssl` and `realm` fields. When `verify_ssl` is unset, notes containing `verify_ssl:false`
  still disable certificate verification, so that credentials written before the field existed keep
  working; `realm` falls back to `realm:<name>` in the notes the same way, and then to `pam`. Set
  `verify_ssl` explicitly on every Proxmox credential, and restrict who can call
  `mcp_od_credentials_add` and `mcp_od_credentials_update`.

## Plugin execution: what the permission model does and does not do

**Installing a plugin is equivalent to running its code as the server's user account.**
Treat it exactly as you would `npm install` of an unaudited package, or a shell script
handed to you by its author.

A plugin's `dist/` is `require()`d into the **same process** as the server. It therefore
has, by construction, everything that process has: the data directory holding the encrypted
credential store **and the key that decrypts it** (`MCP_CREDS_KEY` in the process environment, or
`mcp_creds_key` beside the store when that is unset), the plugin database, the network, and whatever the service
account (`User=mcpod` in the bundled systemd unit) can reach.

### `permissions` in the manifest is a DECLARATION, not a sandbox

The manifest's `permissions` block (`network`, `fsRead`, `exec`) is best understood as
**the author telling you what the plugin intends to do**. It is useful for review. It is
not enforced by a security boundary.

**There is one filesystem permission, and reviewing it as "read-only" is a mistake.**
`fsRead` admits the `fs` **module**, which carries `writeFileSync`, `appendFileSync`,
`mkdirSync` and `rmSync`. A plugin declaring it can write, including into the data
directory holding the encrypted credential store — in the host tier that is the server's
own process running as the server's own user, and there is no read-only `fs` to hand it.
A fourth boolean, `fsWrite`, used to sit beside it; both were ORed into the same single
`fs` allowlist entry, so either one alone admitted the whole module and a manifest reading
`{ fsRead: true, fsWrite: false }` told a reviewer something false. It has been removed
rather than made real, because nothing on this path could make it real — from the loader,
`PluginPermissions`, every shipped manifest and archive, and the manifest schema, which now
refuses it. A manifest that carries it anyway grants nothing: no runtime code reads the key.
`testing/test_plugin_fs_permission_semantics.js` pins both directions, and that no shipped
manifest or archive still declares it.

**`network` is not egress, and nothing in the block grants `dgram`.** `network` gates the
import of five modules — `net`, `dns`, `http`, `https`, `tls` — while the plugin registers,
and constrains no outbound traffic at all: global `fetch` is not a module, never reaches
the guard, and works with `network` unset. The shipped `zabbix` plugin declares `network`,
imports none of the five, and reaches its API through `fetch`, so even in the first-party
case the declaration is unrelated to the egress that happens. In the other direction,
`dgram` is on the restricted list and **no field can admit it** — with every boolean set
true a plugin that requires `dgram` while registering is still refused, and UDP is simply
not expressible in this vocabulary. The shipped `snmp` plugin spawns `snmpget`/`snmpwalk` and
so declares `exec`, a strictly larger permission than opening a socket would have needed; nothing
in the tree records whether the missing UDP field is why it shells out. Read a `permissions` block as intent stated in a
vocabulary that cannot express everything a plugin might do.

**And a signature does not attest it.** `verifySignature` verifies over
`Buffer.from(distHash, 'utf8')` and over nothing else
(`src/plugins/integrity/signature-verifier.ts:12`), where `distHash` is `computeDistHash`
walking the bundle's `dist/` tree and only that tree
(`src/plugins/integrity/hash-utils.ts:136`, over the file list `collectOrderedFiles`
collects at `:63-99`). `mcp-plugin.json` is a **sibling** of `dist/`, not a member of it,
so `permissions`, `entry`, `capabilities`, `name` and `version` are outside the hash and
therefore outside the signature. That is measured, not inferred: flipping every permission
boolean leaves the dist hash byte-identical and leaves the signature verifying, which is
what `testing/test_signature_covers_dist_hash_only.js` does on every gated run. A signature
tells you who vouched for the CODE. It tells you nothing about what the manifest beside
that code claims the code may do.

Two mechanisms look at it while a plugin loads in-process:

- a **static scan** of the shipped JavaScript for imports of restricted core modules, and
- a **module-load guard** that intercepts `require()` while the plugin is being registered.

**Both are advisory author-time lint. Neither is a security control, and this document does
not treat either as one.** They catch a careless import and say so early, which is worth
having; they do not stop a plugin that does not want to be stopped, and the load guard is not
on the sandbox's activation path at all. The host still runs the static scan, with the dist-hash
and dependency-policy checks, before it hands the child a bundle path (`verifyPluginBundle`,
`src/plugins/plugin-loader.ts:764`), and the child then `require()`s the bundle with no load
guard, because containment there is the operating system's job rather than a regex's.

The limits are demonstrable rather than theoretical. `npm run test:sandbox-escapes` installs
inert hostile fixtures that each attempt one concrete escape, and **eleven of them succeed
against an in-process plugin**:

- The load guard is active only while the plugin **registers**. Code inside a tool handler
  runs later, after the guard has been removed.
- Dynamic `import()` of a built-in module does not go through the guard at all.
- `worker_threads` is not on the restricted list, and a worker runs in an isolate the guard
  does not exist in.
- The static scan matches quoted specifiers in ordinary source. Comments, string
  concatenation, escapes, and some minified output are not matched.
- Only files with a `.js`/`.cjs`/`.mjs` extension are scanned, while `require()` will
  execute a file with any extension.

**Whether an MCP client can reach any of this turns on where the bundle came from.**
`mcp_od_registry_install` is an ordinary MCP tool, and its `source` is documented as "a
marketplace URL or local file path" (`plugins/src/registry-tools/src/index.ts:305`), where "local
path" means any bundle this process can read — the argument is an unvalidated string. Both source
types run through the same signature check, and there is exactly one way to install a bundle that
does not verify. `performInstall` computes it in two lines
(`src/plugins/plugin-manager.ts:1113-1114`):

```ts
const unsignedInstallPermitted = isNetwork && allowUnsignedNetwork && !envRequireSignatures;
const requireSignatures = !options.isBuiltin && !unsignedInstallPermitted;
```

- **A local path is verified unconditionally.** `isNetwork &&` guards the whole exemption
  (`:1113`; `isNetwork` is defined at `:1094`), so `unsignedInstallPermitted` is false for a directory or an archive whatever the
  environment says: `REQUIRE_SIGNATURES`, `PLUGIN_REQUIRE_SIGNED` and
  `PLUGIN_ALLOW_UNSIGNED_NETWORK` all leave a local install requiring a verified signature.
  It used to be the other way round — a local path was checked only when `REQUIRE_SIGNATURES`
  was set, and `.env.example` ships `REQUIRE_SIGNATURES=false`, so the check was off on every
  deployment that had never heard of the flag. What changed is a **removal**, not a flipped
  default, because a default is off wherever nobody set it.
  `testing/test_local_install_requires_signature.js` pins that with the whole signature
  environment stripped from the child, and asserts inside the child that it really was stripped
  before drawing any conclusion from a refusal.
- **Built-in first-party plugins are exempt on every path** (`!options.isBuiltin`): they are
  compiled from in-repo source, enforcement must not brick their bootstrap, and all eleven
  built-ins install unsigned on first boot and activate unsigned on every boot. `isBuiltin` is set
  only by `plugin-registry.ts`; no install-tool argument or bundle content can set it.
- **The one remaining unsigned door is a NETWORK source** on a deployment that explicitly set
  `PLUGIN_ALLOW_UNSIGNED_NETWORK` and did not set `REQUIRE_SIGNATURES` (or its alternate
  `PLUGIN_REQUIRE_SIGNED`) over the top of it. That is now the whole of what
  `REQUIRE_SIGNATURES` does: it overrides that opt-out. With the opt-out off — the default —
  network installs already require a verified signature and setting it changes nothing.

So the preconditions for code execution in the host process are precise, and narrower than the
shape of the tool call. **A client that can call an install tool (`mcp_od_registry_install` or
`mcp_od_store_install`) gets code execution in the host process (a) with a URL, on a deployment
that has turned `PLUGIN_ALLOW_UNSIGNED_NETWORK` on; (b) with any bundle signed by a key active in
the trust store; or (c) on a deployment that set `MCP_ALLOW_RUNTIME_TRUST_ANCHOR`, by adding its
own key with `mcp_od_registry_add_signing_key` and then installing a bundle it signed itself.** An
installed bundle is demoted to the host tier (`src/plugins/plugin-tier.ts:264`) whichever door it
came through, and at that point the five gaps listed above are beside the point: they are limits
of an advisory check, and what an installed plugin has already been given is the process itself.

Do not read the closed door as more reassuring than it is. Verification narrows installs to
whoever holds a trusted key, and no further. The signature covers the `dist/` hash string, so the
manifest is unattested: a signed bundle's `permissions`, `entry` and `capabilities` can be
rewritten without invalidating it, as above. And "a trusted key" means an **active key in this
server's own signing-key store** — `verifySignatures` skips any key that is absent or inactive
there and vouches for nothing else (`src/plugins/integrity/signature-verifier.ts:52-56`), so that
store is itself a security
boundary: whoever can add a key to it decides what installs. None of this affects a deployment
running only the built-in plugins shipped in this repository — their source is here and
reviewable. It matters the moment you install a plugin you did not write and do not trust.

### Before the signature is checked

An install reads the manifest, hashes `dist/` and extracts the archive before it verifies the
signature. Those steps run on bytes nobody has vouched for yet, chosen by whoever can reach an
install tool, so each one is bounded. The archive and manifest checks are listed under
[What The Installer Refuses](docs/PLUGIN_AUTHORING.md#what-the-installer-refuses), and the
decompression bounds under
[Plugin archive expansion limits](docs/ENVIRONMENT_VARIABLES.md#plugin-archive-expansion-limits).
The suites that pin them are in `testing/suites/integrity.txt`, which the merge bar runs.

### The sandbox: built, measured, and now on two plugins' path

A containment layer now exists in `src/sandbox/`: a child process spawned under Node's
`--permission` model with one `--allow-fs-read` per plugin bundle directory, hosting plugins
over an MCP-shaped IPC channel.

The child also has to be able to load _itself_, so it is granted the host build under
`dist-ts/src` and the **nine** packages its import graph was measured to contain — not the
whole of `node_modules`, which was 263 installed packages readable by every tenant until
`testing/test_sandbox_runtime_packages.js` started re-taking that measurement and diffing it
both ways. Every tenant of the shared tier can still read those nine and each other's bundle
directories; that is what "co-tenants are not isolated from each other" means below.

That narrowing is a property of how `node_modules` was **installed**, and it holds on the shape
this ships on — `npm ci`, and the Dockerfile. Where the packages are linked into a store
(**pnpm**, `npm link`) it does **not** hold: no grant derived from package names reaches what
the resolver opens there, so the grant falls back to the whole of `node_modules` and says so in
`SandboxGrantSet.runtimeAliasSubtrees`. An operator reading that field empty has a narrowed
child; reading it non-empty has the old wide grant, named.

**What it holds, measured rather than predicted.**
`testing/test_sandbox_escape_containment.js` runs the _same eleven hostile fixtures_ inside
that child and every one of them is refused **by Node, at the syscall** — `ERR_ACCESS_DENIED`
for the filesystem cases, `Access to this API has been restricted` for exec and for worker
creation. That suite is part of `npm run test:policy` and it **fails the build** if any
fixture stops being refused. The eleven are no longer a standing disclosure; they are a
gated assertion.

**What it now covers, and what it does not.** Activation is routed. On a server that
configures nothing, **`prompts` and `openapi-bridge` run inside that child** and the eleven
escapes are closed against them. The other nine built-ins — including the other three
shared-tier plugins — still load in-process exactly as described above, and the eleven
escapes are open against them and against any plugin you install.

Of those three, `zabbix` is opt-in — `MCPOD_SANDBOX_TIER=prompts,openapi-bridge,zabbix`, or
`all`, which routes those three and logs that it withheld `credentials` and `proxmox`. The variable
is a replacement list, not an addition: `MCPOD_SANDBOX_TIER=zabbix` alone routes zabbix and puts
`prompts` and `openapi-bridge` back in-process. Its TLS behaviour under the child is
**unmeasured**: the child does not inherit the host's `--use-system-ca`, so an internal CA the host
trusts may be refused, and that surfaces at first tool call. The same applies to `openapi-bridge`,
which is routed by default: the child gets neither the host's `--use-system-ca` nor
`NODE_EXTRA_CA_CERTS`/`SSL_CERT_FILE`/`SSL_CERT_DIR`, so a spec URL or upstream API behind an
internal CA the host trusts can fail TLS inside the child. The other two
are refused by code rather than merely defaulted off, and the reason is not the one it is
easiest to assume:

<!-- replicated-block: datadir-refusal -->

**`credentials` and `proxmox` are refused by code, and a missing write grant is not the reason.**
`buildNodeArgs` emits one `--allow-fs-write=` per computed write path (`src/sandbox/grants.ts:979`)
and `ComputeGrantsOptions.writePaths` is where a `$DATA_DIR` grant would go, so the write component
exists and is measured by `testing/test_sandbox_write_grant.js`. The criterion this refusal used to
carry — "when a write-grant component lands in `buildNodeArgs` and is measured" — has been MET, and
it unblocked neither plugin. Issuing a `$DATA_DIR` write path would not change the answer.

**Two properties of the tier block them, and neither is a flag.** The shared tier is ONE process
with no isolation between co-tenants (§9 of `docs/PLUGIN_SANDBOX_DESIGN.md`), so routing
`credentials` would put the decrypted credential store in the same heap as `openapi-bridge`, whose
job is parsing specifications somebody else wrote. And the child is never given `MCP_CREDS_KEY`:
`SANDBOX_ENV_WITHHELD` (`src/sandbox/grants.ts:473`) subtracts it from the whole union, for exactly
that reason — so a routed `credentials` could not decrypt a stored secret even with a write path,
and the only way to hand it the key is the thing the first property forbids.

**The remaining criterion is per-tenant isolation — the per-plugin process that is specified and not
built — and no grant, flag or env var inside the shared tier can stand in for it**
(`src/plugins/plugin-tier.ts:43-56`). Until then, naming either in `MCPOD_SANDBOX_TIER` throws a
named `SandboxTierUnsupportedError`, and `all` withholds both with a logged warning, rather than
defaulting them off, because a default-off flag still lets one
env-var typo take out credential storage on a live server. The measured outage is real and stands on
its own: under the shipped grant set a child returns `ERR_ACCESS_DENIED` for `mkdirSync`, for
`writeFileSync`, for reading `mcp_creds_store.json` and even for `existsSync($DATA_DIR)` — on node
v22.22.1 all four throw rather than returning a falsy answer — and both plugins touch that directory
on the CALL path, so it lands at first tool call rather than at a healthy-looking boot.

<!-- end replicated-block: datadir-refusal -->

Replicated verbatim from `docs/PLUGIN_SANDBOX_DESIGN.md`, which owns this paragraph and declares
this copy. Do not edit it here alone — `testing/test_doc_replica_parity.js` compares every copy
byte for byte and names the one that moved. It is carried here in full, rather than summarised,
because the summary is what was wrong: this document said the blocker was a missing write grant,
which is the reading a maintainer "fixes" by issuing the write path.

`MCPOD_SANDBOX_TIER=off` restores the previous all-in-process behaviour.

**The child's environment is an allowlist, not the server's.** `supervisor.ts` builds it with
`selectChildEnv()` from a computed set rather than passing `process.env` through: the union of
`SANDBOX_ENV_ALLOWLIST` (the four names Node itself reads — `LANG`, `LC_ALL`,
`NODE_TLS_REJECT_UNAUTHORIZED`, `TZ`), `SHARED_TIER_PLUGIN_ENV_READS` for the plugins this
deployment routes (measured from the bundles and re-checked by `testing/test_sandbox_child_env.js`),
and the operator's own `upstreamAuth` names — minus `SANDBOX_ENV_WITHHELD`, which is subtracted
from the whole union and removes `MCP_CREDS_KEY`, `DATA_DIR`, `NODE_OPTIONS`, `NODE_V8_COVERAGE`,
`FORCE_COLOR`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and `SSL_CERT_DIR`. So the credential master
key does not reach a routed cell, and `NODE_OPTIONS` cannot widen the very permission model the
argv sets. `testing/test_sandbox_child_env.js` asserts those absences against a real cell, with
controls that the same cell still receives what it legitimately needs. This narrows the
environment; it does not close every route to the parent's — see the symlink item below, where a
link to `/proc/<ppid>/environ` reads the environment the server was started with.

Four things stay open even for a plugin that is routed through the sandbox. Three are asserted
still open by a suite on the merge bar — co-tenant reads and `--allow-child-process` by
`testing/test_sandbox_escape_containment.js`, the symlink read-through by
`testing/test_sandbox_grant_reachability.js`. The fourth, network, has no fixture, because on
Node 22 there is no flag whose absence could be measured:

- **Co-tenants in the shared sandbox are not isolated from each other.** They share one JS
  heap and one union grant, so one plugin can monkey-patch another's functions and read the
  others' bundle directories. Measured, not assumed. See the note at the end of this
  section.
- **`--allow-child-process` invalidates the model.** A child holding that flag spawns
  processes the model does not constrain, which is why the exec three cannot be in this tier.
- **Network is enforced by no flag in any tier.** Node 22 has no network permission.
- **A symlink inside a granted directory reads through it.** Node matches the path a syscall
  asks for against the grant _lexically_, and resolves neither side. A link placed inside a
  granted bundle is therefore a read grant on whatever it points at — `/etc/passwd`, the
  plugin database, or `/proc/<ppid>/environ` and with it every credential the server was
  started with — while those same files are refused at their real paths. Measured on
  v22.22.1. No grant computation can prevent it, because the permission model never sees the
  link. What keeps it out of reach of an installed plugin today is that no installed tree is
  granted at all: an installed bundle runs in the host tier (`src/plugins/plugin-tier.ts:264`),
  where it already has the whole filesystem. The install path also keeps links out of copied
  trees: an archive entry marked as a symlink is extracted as a regular file holding the target
  text, and `copyDirectory` refuses, by `lstat`, any link that appears in the staging tree before
  the copy (`SYMLINK_IN_BUNDLE`). A plugin installed from a directory is never copied, so a link
  in that directory is never seen. Separately, every gated test run walks the trees the sandbox
  grants — the first-party trees must hold no symlink at all, and
  neither must any other granted subtree, save a `node_modules` that had to be granted _whole_
  because the per-package narrowing could not hold on the layout. That one is a package
  manager's entire output and carries `.bin` shims by construction, so it is held to the weaker
  property instead: no link inside it leaves the granted set. The server itself does not walk them
  at start-up. The refusal is driven end to end
  by `testing/test_plugin_install_symlink_refusal.js`; the walks are in
  `testing/test_sandbox_grant_reachability.js`, which also asserts the leak itself still works
  rather than pretending it is closed. This is a limit of granting a _directory_; it is
  the main reason a grant derived per _file_ is the direction for anything not first-party.

### What to do about it

- Install only plugins you would be willing to run as the service account.
- Provision your own trusted signing keys before installing anything third-party. Every
  non-builtin install verifies against that store and an empty store refuses them all — unless
  `PLUGIN_ALLOW_UNSIGNED_NETWORK` is on, in which case URL installs skip it entirely — so this
  is the control, not `REQUIRE_SIGNATURES` — set that only to override
  `PLUGIN_ALLOW_UNSIGNED_NETWORK` on a deployment that turned it on. Review `dist/` before
  installing from a URL either way: a signature says who vouched for the code, not what it does.
- Run the server as an unprivileged, dedicated user with the narrowest filesystem and
  network reach the deployment allows. The bundled unit does this; keep it that way.

### Where the boundary is, per plugin tier

The eleven built-in plugins were measured against Node's `--permission` model to find out
what a non-advisory sandbox would actually be able to hold. The answer splits them into four
tiers with four different boundaries; the full per-plugin table, the measurements and the
design are in [docs/PLUGIN_SANDBOXING.md](docs/PLUGIN_SANDBOXING.md).

**Read the "Enforced today?" column before the others.** It is the difference between a
boundary that exists in this repository and a boundary that is holding your deployment.

| Tier                   | Plugins                                                         | The enforcement boundary                                                                                                                                                                                                                                                                                           | Enforced today?                                                                                                                                                                                                                                    |
| ---------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared sandbox (5)     | `credentials`, `openapi-bridge`, `prompts`, `proxmox`, `zabbix` | One child under `--permission` with an `--allow-fs-read` per bundle root. Holds all eleven escape fixtures, at the syscall. Co-tenants are **not** isolated from each other, and a symlink inside a granted directory reads through to its target.                                                                 | **Two of five: `prompts` and `openapi-bridge`, by default.** `zabbix` opt-in; `credentials` and `proxmox` refused by code — one heap and a withheld `MCP_CREDS_KEY`, **not** a missing write grant. The full reason is under "The sandbox", above. |
| Host, by necessity (2) | `marketplace`, `registry-tools`                                 | **None, by design.** They take the plugin manager and plugin database _by reference_, which cannot cross a process boundary, and proxying install/activate into a sandbox would let a contained plugin escape by installing an uncontained one. First-party and reviewable; that is the whole of their protection. | No, and no plan to. Never sandbox-able as written.                                                                                                                                                                                                 |
| Native addon (1)       | `memory-cmdb`                                                   | Needs `--allow-addons`; native code is machine code in the process, outside the permission model. The process/OS is the boundary.                                                                                                                                                                                  | No. Not a sandbox candidate.                                                                                                                                                                                                                       |
| External binaries (3)  | `net-utils`, `nmap`, `snmp`                                     | **No Node flag, ever.** `--allow-child-process` invalidates the model, so the OS unit the server runs in is the boundary — container or systemd, per deployment.                                                                                                                                                   | Only if the server runs inside `docker/compose.yml`'s container or `scripts/install_ubuntu.sh`'s unit (or your own equivalent) — enforced by that wrapper, not by Node. Run it any other way and the boundary is the account it runs as.           |

The first row is the one to be careful about, and it is now the row that is half true rather
than the row that is aspirational. `testing/test_sandbox_escape_containment.js` proves on
every gated run that the child refuses all eleven escapes;
`testing/test_sandbox_routing_end_to_end.js` proves on every gated run that a routed plugin
actually executes in that child — it reads back the pid of the process that ran the handler
and watches Node refuse that handler a file the host can read. **Two of the five are in the
shared-sandbox tier in fact. Three are in it on paper only.** The honest summary of a
running server is therefore: nine plugins in one process with advisory checks, and two
plugins behind a boundary Node enforces.

**`net-utils`, `nmap` and `snmp` cannot be constrained by Node at all.** Running external
binaries is their entire purpose, so they need `--allow-child-process`, and a spawned child
does not inherit the parent's permissions — Node itself warns that the flag "could
invalidate the permission model". For these three the boundary is whatever the deployment
wraps the server process in, and this project ships two deployment shapes:

- **Docker lab (`docker/compose.yml`)**: the container is the boundary. The `mcp-server`
  service runs non-root with a read-only root filesystem, every capability dropped except
  the three the file capabilities on `/usr/bin/nmap` require, and the runtime's default
  seccomp profile. The boundary still contains every installed binary (`nmap`,
  `net-snmp-tools`, `wget`, `curl`, `bash`), the mounted data volume, and every network the
  container joins. Size the container's networks and mounts accordingly.
- **Bare-host install (`scripts/install_ubuntu.sh`)**: there is no container — the systemd
  unit is the boundary. It runs the dedicated `mcpod` account under `ProtectSystem=strict`
  (writes only to `DATA_DIR`, plus the unit's private `/tmp`), a capability bounding set of exactly the three network
  capabilities `nmap` needs, restricted address families, and the other unit-level
  confinement documented in the unit file itself. Everything the `mcpod` account and those
  three capabilities can reach is inside the boundary.

On a bare-metal deployment, do not read "the container is the boundary" as reassurance:
there is no container there, and the unit's settings are the entire wall.

**`permissions.network` is enforced by nothing, for any plugin, in any tier.** Node has no
network permission on the 22 or 24 line, so no flag exists — not for the shared sandbox
either — that would bound a plugin's egress. A sandboxed plugin's filesystem is contained
and its network is not. In the manifest, `network` only widens the load-time
guard's list of core modules the plugin may `require()` while it registers. Egress is
bounded by the container's networks or the host's network position, and by nothing else.

**The operator's real lever for the exec three is per-capability disable** — see the next
section. Node offers them nothing; not serving the tool is the control that exists.

Seven of the eleven bundles are _constrainable_ — they load and register under `--permission`
with a read of their own directory, which is what `testing/test_bundle_self_containment.js`
measures. Only **five** of those seven can actually be moved into the shared sandbox:
`marketplace` and `registry-tools` receive the plugin manager and plugin database by
reference, and a live object reference does not cross a process boundary. Where a number
appears in this document it is five, not seven, and the two are not interchangeable.

### The control that exists today: the per-capability gate

For the three exec plugins in particular, the operator's real mitigation right now is
`mcp_od_registry_disable_capability`. It stops serving one named tool, prompt or fixed-URI
resource while the rest of its plugin keeps running: the capability disappears from `tools/list`,
calls to it are rejected on already-connected and on later sessions, and the decision is
persisted across restarts. A resource _template_ is the exception for any plugin running
in-process, which means every installed plugin: the SDK's `disable()` on a template removes it from
neither `resources/templates/list` nor `resources/read`, so disabling it there has no effect. Only
the two routed plugins get a host-side gate that covers templates. No built-in registers a template
today. `mcp_od_registry_enable_capability` reverses it, and
`mcp_od_registry_deactivate` stops a whole plugin. Use it to serve the discovery tooling you
want without serving the scan tools you do not.

It reduces what a client can reach. It is not a sandbox: it does not constrain plugin code
that is already loaded, and it does nothing about a plugin acting on its own initiative.

A redesign that makes the remaining guarantees real is **partly built**: the shared sandbox
process exists, is spawned under `--permission`, demonstrably holds every escape the
in-process path lets through, and **has tenants** — `prompts` and `openapi-bridge` are routed
into it on a server that configures nothing. What does not exist yet is the per-plugin process
for untrusted plugins, with its own list-changed reconciliation and shutdown ordering (the shared
tier's landed with the routing). So a
plugin installed from the marketplace still runs in the host with no boundary. Container
confinement for the exec three and the shared sandbox for those two routed plugins are the
parts of this picture currently defending a deployment.

<!-- replicated-block: co-tenant-isolation -->

**Co-tenants in the shared sandbox are not isolated from each other.** They share one JS heap and
one union grant, so a plugin in that child can monkey-patch another tenant's functions, read
whatever a co-tenant left in memory — including a secret `credentials` has just decrypted — and
read the others' bundle directories.

That is strictly weaker than one process per plugin, and it is accepted only because every tenant
is a first-party built-in whose source is in this repository. **It is not acceptable for anything
installed from the marketplace — and nothing installed is in this tier, for a reason that is not a
defence.** `PluginTierName` is exactly `'host' | 'shared-sandbox'`
(`src/plugins/plugin-tier.ts:67`) and `resolvePluginTier` demotes every non-builtin to the host
(`:264`), so **a plugin you install runs in the host process with no boundary at all** — every
escape the shared tier refuses is open to it. The per-plugin process that would give an untrusted
plugin its own heap is specified, not built, and is unrepresentable in the type until it is.

**Measured, and pinned in the direction that matters.**
`testing/test_sandbox_escape_containment.js` activates two synthetic plugins in one sandbox and has
the first read a file out of the second's bundle. It succeeds, and the suite ASSERTS that it
succeeds. An accepted weakness nobody re-measures is how a document starts lying about itself; this
way, isolating co-tenants reddens the build and names the files that then have to change.

<!-- end replicated-block: co-tenant-isolation -->

Replicated verbatim from `docs/PLUGIN_SANDBOX_DESIGN.md` §9, which is the binding contract for
the shared tier and declares this copy. Do not edit it here alone —
`testing/test_doc_replica_parity.js` compares the three copies byte for byte and names the one
that moved. Nothing you did not write belongs in that tier.

This section will be rewritten, not quietly deleted, as the remaining pieces land.
