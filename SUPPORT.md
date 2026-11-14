# Support

## Where to ask for help

- **Using or deploying the server.** Start with [the documentation index](docs/README.md), and with
  [Troubleshooting](docs/TROUBLESHOOTING.md) for an error message or a symptom.
- **A bug or a feature request.** Open a
  [GitHub issue](https://github.com/VibeForge-Systems/mcp-open-discovery/issues/new/choose) with the
  bug-report or feature-request template. Blank issues are turned off. A bug report names the
  version, the transport and how the server was installed, and leaves out credentials, tokens and
  internal host names.
- **A security vulnerability.** Report it privately, never in a public issue: through a
  [GitHub security advisory](https://github.com/VibeForge-Systems/mcp-open-discovery/security/advisories/new),
  or by email to security@vibeforgesystems.com. [SECURITY.md](SECURITY.md) describes the process.
- **Conduct.** Report behaviour that breaks the [code of conduct](CODE_OF_CONDUCT.md) to
  conduct@vibeforgesystems.com.
- **Commercial support.** [VibeForge Systems](https://vibeforgesystems.com/) offers commercial
  support and onboarding for MCP Open Discovery deployments.

## Support window

MCP Open Discovery is in the 1.0 pre-release line. Only the latest 1.0 pre-release is supported:
fixes land on `main` and ship in the next pre-release, and earlier pre-releases are not patched.
[Supported Versions](SECURITY.md#supported-versions) is the table that says which versions receive
security fixes.

## Versioning policy

MCP Open Discovery follows [Semantic Versioning](https://semver.org/), and its version is the
`version` field of `package.json`. A pre-release, such as `1.0.0-beta.1`, can contain breaking
changes. Each one is listed under Breaking changes in [CHANGELOG.md](CHANGELOG.md), and
[Upgrading](docs/UPGRADING.md) says what a deployment changes for it. [Versioning](README.md#versioning)
lists the names that are part of the wire and configuration contract.
