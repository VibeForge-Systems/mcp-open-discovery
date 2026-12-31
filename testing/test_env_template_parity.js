'use strict';

// Guards scripts/server.env.template against drifting from the runtime.
//
// docs/ENVIRONMENT_VARIABLES.md is already checked by test_env_docs_parity, but
// that is the reference doc. This checks the file an operator actually edits:
// /etc/mcp-open-discovery/server.env is rendered from this template, so a
// setting absent here is a setting they will never see.
//
// It shipped that way twice. NODE_ENV once decided whether OAuth required HTTPS
// and appeared in neither the template nor the installer, so HTTPS enforcement
// was silently off on every deployment. OAUTH_REQUIRE_HTTPS decides it now. And the
// plugin trust gates below — two of which test_env_docs_parity already treats as
// security-sensitive, forcing them into the docs — were missing from the
// template, so an operator hardening a host could not find them where they were
// configuring everything else.
//
// Deliberately NOT "every variable the runtime reads": ~67 qualify, most of them
// environment detection, aliases, or plugin internals, and listing all of them
// would bury the settings that matter. The rule is narrower — anything that
// grants or removes a security guarantee must be present, at minimum as a
// commented default with an explanation.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const REPO = path.join(__dirname, '..');
const TEMPLATE = path.join(REPO, 'scripts', 'server.env.template');

// Each of these turns a protection on or off, or bounds an attack surface.
// A deployment that cannot discover them cannot make an informed choice.
const SECURITY_RELEVANT = [
  'OAUTH_ENABLED',
  'OAUTH_ALLOW_DEV_TOKENS',
  'OAUTH_AUDIENCE',
  'OAUTH_ALLOW_ANY_AUDIENCE',
  'OAUTH_VALIDATE_ISSUER',
  'OAUTH_ALLOW_MISSING_ISSUER',
  'OAUTH_REQUIRE_HTTPS',
  'HTTP_ALLOW_UNAUTHENTICATED',
  'AMQP_ALLOW_GUEST_LOGIN',
  'MCP_CREDS_KEY',
  'MCP_CREDS_ALLOW_REVEAL',
  // What the network tools may reach and how much of a network one scan may cover.
  'MCP_OD_FETCH_PUBLIC_ONLY',
  'MCP_OD_MAX_SCAN_ADDRESSES',
  'MCP_OD_NMAP_ALLOW_T5',
  'MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES',
  'MCP_OD_MAX_RESULT_BYTES',
  'CLAIMS_ALLOW_INSECURE_HTTP',
  'CLAIMS_OTLP_HEADERS',
  'CLAIMS_ALLOW_CALLER_SOURCES',
  // How much a caller can store in the CMDB memory, which shares its disk with the credential store.
  'MEMORY_MAX_VALUE_BYTES',
  'MEMORY_MAX_ITEMS',
  'MEMORY_MAX_TOTAL_BYTES',
  'REQUIRE_SIGNATURES',
  'MCP_ALLOW_RUNTIME_TRUST_ANCHOR',
  // The out-of-band trust anchor and the id it is trusted under. The id is what a signature must name,
  // so a deployment that can find the PEM but not the id provisions a key that verifies nothing.
  'VIBEFORGE_PUBLIC_KEY_PEM',
  'VIBEFORGE_PUBLIC_KEY_ID',
  'PLUGIN_ALLOW_UNSIGNED_NETWORK',
  'PLUGIN_ALLOW_NETWORK_AUTOACTIVATE',
  'PLUGIN_ALLOW_RUNTIME_DEPS',
  'PLUGIN_MAX_DOWNLOAD_BYTES',
  // The four archive-expansion limits. PLUGIN_MAX_DOWNLOAD_BYTES above bounds only the
  // COMPRESSED bundle; these bound what it expands to, and they are enforced BEFORE signature
  // verification, which makes them the outermost control an operator has over a hostile archive.
  // They shipped in no doc, no template and no example — the same way NODE_ENV and the trust
  // gates above did, and for the same reason: this list is hand-curated, so a limit that nobody
  // adds here is a limit nobody can discover. The rule this file states is "anything which grants
  // or removes a security guarantee"; a knob whose value decides whether a 16 KB request can
  // exhaust the host qualifies.
  'PLUGIN_MAX_ARCHIVE_ENTRY_BYTES',
  'PLUGIN_MAX_ARCHIVE_TOTAL_BYTES',
  'PLUGIN_MAX_ARCHIVE_ENTRIES',
  'PLUGIN_MAX_MANIFEST_BYTES',
  // The three entry-NAME shape limits. They belong on this list for the same reason as the four
  // above and one more: the entry-COUNT limit is bypassable from inside adm-zip, which allocates
  // one hidden entry object per distinct path prefix AFTER its bounded loop and reports none of
  // them. These are the only bound on that, they are enforced pre-authentication, and an operator
  // whose legitimate plugin has an unusually wide directory tree needs to be able to find them.
  'PLUGIN_MAX_ARCHIVE_PATH_DEPTH',
  'PLUGIN_MAX_ARCHIVE_PATH_PREFIXES',
  'PLUGIN_MAX_ARCHIVE_PATH_WORK',
  // Where archives unpack. Security-relevant because it decides whether transient plugin bytes
  // land on a bounded, visible disk volume or in PrivateTmp's tmpfs (RAM) on a unit with a
  // MemoryMax.
  'PLUGIN_STAGING_DIR',
  'TRUST_PROXY',
  'HTTP_HOST',
  // The Host and Origin checks. `*` in either turns a DNS-rebinding protection off, and a loopback
  // bind behind cloudflared answers every tunnelled request 403 until the public hostname is listed.
  'HTTP_ALLOWED_HOSTS',
  'HTTP_ALLOWED_ORIGINS',
  // What bounds the memory a client can hold by opening sessions. 0 in either removes the bound.
  'HTTP_SESSION_IDLE_TIMEOUT_MS',
  'HTTP_MAX_SESSIONS',
  'HTTP_MAX_BODY_BYTES',
  'HTTP_MAX_CONCURRENT_REQUESTS',
  'HTTP_MAX_STATELESS_REQUESTS',
  'OAUTH_INTROSPECTION_TIMEOUT_MS',
];

function main() {
  const template = fs.readFileSync(TEMPLATE, 'utf8');

  // Present = set as a value, or documented as a commented default. Both are
  // discoverable by someone reading the file; prose alone is not enough.
  const present = new Set([...template.matchAll(/^\s*#?\s*([A-Z_][A-Z0-9_]*)=/gm)].map((m) => m[1]));

  const missing = SECURITY_RELEVANT.filter((name) => !present.has(name));

  assert.deepStrictEqual(
    missing,
    [],
    'these grant or remove a security guarantee but do not appear in ' +
      'scripts/server.env.template, so a deployment cannot discover them:\n  ' +
      missing.join('\n  '),
  );

  console.log(`PASS test_env_template_parity (${SECURITY_RELEVANT.length} security-relevant settings present)`);
}

main();
