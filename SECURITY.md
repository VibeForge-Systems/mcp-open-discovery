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
- Run the Docker lab profiles (AMQP, OAuth, SNMP, Zabbix) on trusted networks only; the
  bundled realm/compose credentials are placeholders and must be replaced.
