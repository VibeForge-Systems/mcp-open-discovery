# Security Policy

## Supported Versions

MCP Open Discovery is in the 3.0 line. Security fixes are provided for the latest
released 3.0.x version.

| Version        | Supported          |
| -------------- | ------------------ |
| 3.0.x          | :white_check_mark: |
| < 3.0          | :x:                |

## Reporting a Vulnerability

Please report security vulnerabilities **privately** — do not open a public issue
for a security problem.

- Preferred: open a private report via GitHub Security Advisories at
  https://github.com/vibeforgesystems/mcp-open-discovery-3.0/security/advisories/new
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

- Enable OAuth (`OAUTH_ENABLED=true`) and configure a real token introspection endpoint
  before exposing the HTTP transport beyond localhost. The `mcp_` development-token
  shortcut is disabled unless `OAUTH_ALLOW_DEV_TOKENS=true` is explicitly set — never set
  it in an exposed or production environment.
- Keep real secrets out of version control. `.env` and `data/` are gitignored; the
  committed `.env.example` and `docker/` files contain placeholders only.
- Provision plugin signing trust anchors out of band. Runtime trust-anchor insertion is
  not exposed as an MCP tool unless `MCP_ALLOW_RUNTIME_TRUST_ANCHOR=true` is set.
- Enable `REQUIRE_SIGNATURES=true` and configure trusted signing keys when installing
  third-party plugins, and treat install-from-URL sources as untrusted.

## Plugin execution: what the permission model does and does not do

**Installing a plugin is equivalent to running its code as the server's user account.**
Treat it exactly as you would `npm install` of an unaudited package, or a shell script
handed to you by its author.

A plugin's `dist/` is `require()`d into the **same process** as the server. It therefore
has, by construction, everything that process has: the data directory containing the
encrypted credential store, the plugin database, the network, and whatever the service
account (`User=mcpod` in the bundled systemd unit) can reach.

### `permissions` in the manifest is a DECLARATION, not a sandbox

The manifest's `permissions` block (`network`, `fsRead`, `fsWrite`, `exec`) is best
understood as **the author telling you what the plugin intends to do**. It is useful for
review. It is not enforced by a security boundary.

Two mechanisms check it today, and both are best-effort:

- a **static scan** of the shipped JavaScript for imports of restricted core modules, and
- a **module-load guard** that intercepts `require()` while the plugin is being registered.

Known limitations, stated so you can weigh them rather than discover them:

- The load guard is active only while the plugin **registers**. Code inside a tool handler
  runs later, after the guard has been removed.
- Dynamic `import()` of a built-in module does not go through the guard at all.
- `worker_threads` is not on the restricted list, and a worker runs in an isolate the guard
  does not exist in.
- The static scan matches quoted specifiers in ordinary source. Comments, string
  concatenation, escapes, and some minified output are not matched.
- Only files with a `.js`/`.cjs`/`.mjs` extension are scanned, while `require()` will
  execute a file with any extension.

None of this is exploitable by an MCP client, and it does not affect a deployment running
only the built-in plugins shipped in this repository — their source is here and reviewable.
It matters the moment you install a plugin you did not write and do not trust.

### What to do about it

- Install only plugins you would be willing to run as the service account.
- Keep `REQUIRE_SIGNATURES=true` with your own trusted keys for anything third-party, and
  review `dist/` before installing from a URL.
- Run the server as an unprivileged, dedicated user with the narrowest filesystem and
  network reach the deployment allows. The bundled unit does this; keep it that way.

A redesign that makes these guarantees real — running each plugin in its own process under
Node's permission model, which enforces at the syscall boundary rather than by inspecting
source — is planned. This section will be rewritten, not quietly deleted, when it lands.
- Run the Docker lab profiles (AMQP, OAuth, SNMP, Zabbix) on trusted networks only; the
  bundled realm/compose credentials are placeholders and must be replaced.
