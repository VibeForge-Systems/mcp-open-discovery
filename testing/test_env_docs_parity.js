'use strict';

// Guards ENVIRONMENT_VARIABLES.md against drift with the actual code (launch-readiness audit):
// (a) no var is documented that no code reads (minus an explicit reserved allowlist),
// (b) all security-sensitive vars are documented, and
// (c) every boolean the boot gate checks is documented — any of them can now refuse a boot.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', 'dist-ts'].includes(entry.name)) continue;
      walk(full, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Env vars read through a NAMED CONSTANT rather than a dotted property.
 *
 * `process.env.FOO` is the shape the scan below was written for, and it is not the only shape in
 * this repository: `plugin-tier.ts` reads `process.env[TIER_ENV_VAR]` with
 * `const TIER_ENV_VAR = 'MCPOD_SANDBOX_TIER'` beside it. That variable decides which plugins run
 * inside the sandbox child and which run in the server process, and it was invisible to this file
 * in BOTH directions: undocumented and unnoticed, and — the way it was actually found —
 * impossible to document, because documenting it made the ghost check fail.
 *
 * So a computed read counts too, resolved from a string-literal constant in the SAME file. That is
 * deliberately the whole of the resolution: no cross-module tracking, no expression evaluation. A
 * name assembled at runtime is out of reach of any static scan and would need its own answer.
 *
 * Two more shapes resolve the same way, both still from literals in the same file. A constant array
 * of literals walked by a for-of loop (`const KEYS = ['A', 'B']` and `for (const key of KEYS)
 * process.env[key]`, how the SNMP plugin reads its two container-name variables) counts each
 * element. And the environment read through an object that holds it under `env`
 * (`probes.env[CONTAINER_OVERRIDE_ENV_KEY]`, the SNMP container override) counts like
 * `process.env[...]`. Over-counting only weakens the ghost check for that one name; missing a read
 * makes its variable impossible to document.
 */
function computedEnvReads(text) {
  const literals = new Map();
  for (const m of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*['"]([A-Z][A-Z0-9_]+)['"]/g)) {
    literals.set(m[1], [m[2]]);
  }
  const lists = new Map();
  for (const m of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[([^\]]*)\]/g)) {
    const elements = m[2]
      .split(',')
      .map((element) => element.trim())
      .filter(Boolean);
    const names = elements.map((element) => /^['"]([A-Z][A-Z0-9_]+)['"]$/.exec(element)?.[1]);
    if (names.length > 0 && names.every(Boolean)) lists.set(m[1], names);
  }
  for (const m of text.matchAll(/for\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+([A-Za-z_$][\w$]*)\s*\)/g)) {
    if (lists.has(m[2])) literals.set(m[1], lists.get(m[2]));
  }
  const found = [];
  for (const m of text.matchAll(/\.env\[\s*(?:['"]([A-Z][A-Z0-9_]+)['"]|([A-Za-z_$][\w$]*))\s*\]/g)) {
    if (m[1]) {
      found.push(m[1]);
      continue;
    }
    found.push(...(literals.get(m[2]) ?? []));
  }
  return found;
}

/**
 * Boolean variables are read through ONE TABLE, src/runtime/boolean-env.ts, and host code names a
 * flag rather than spelling the read: `booleanEnv('OAUTH_ENABLED')`. Plugins call their vendored
 * `parseEnvFlag('NAME', process.env.NAME, default)`.
 *
 * The table spells every read as a literal `process.env.NAME`, so the dotted-property scan already
 * sees it; this is deliberate and testing/test_env_flag_parsing.js pins it. The helper's argument is
 * counted here as well, so that if the table were ever rewritten to `process.env[name]` this file
 * would not start reporting every documented boolean as a ghost. Losing the literal reads is then
 * caught by the test that owns them, not mistaken here for a documentation problem.
 */
function helperEnvReads(text) {
  return [...text.matchAll(/\b(?:booleanEnv|optionalBooleanEnv|parseEnvFlag)\(\s*'([A-Z][A-Z0-9_]+)'/g)].map(
    (m) => m[1],
  );
}

/** The rows of the boolean boot table, read from source so this test needs no build. */
function bootGateFlags() {
  const text = fs.readFileSync(path.join(REPO, 'src', 'runtime', 'boolean-env.ts'), 'utf8');
  const table = text.slice(text.indexOf('export const BOOLEAN_ENV_FLAGS'), text.indexOf('} as const satisfies'));
  const names = [...table.matchAll(/^\s+([A-Z][A-Z0-9_]+): \{/gm)].map((m) => m[1]);
  assert.ok(names.length > 0, 'found no rows in BOOLEAN_ENV_FLAGS; the scan is broken');
  return names;
}

function collectReadVars() {
  const vars = new Set();
  for (const dir of ['src', path.join('plugins', 'src')]) {
    for (const file of walk(path.join(REPO, dir))) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) {
        vars.add(m[1]);
      }
      for (const name of computedEnvReads(text)) {
        vars.add(name);
      }
      for (const name of helperEnvReads(text)) {
        vars.add(name);
      }
    }
  }
  return vars;
}

function collectDocumentedVars() {
  const doc = fs.readFileSync(path.join(REPO, 'docs', 'ENVIRONMENT_VARIABLES.md'), 'utf8');
  const vars = new Set();
  // A name followed by `.md`, such as OAUTH_DEPLOYMENT.md in a link, is a page, not a variable.
  for (const m of doc.matchAll(/\b([A-Z][A-Z0-9_]{3,})\b(?!\.md\b)/g)) {
    vars.add(m[1]);
  }
  return vars;
}

// Vars that appear in the doc as words but are not env vars, or are intentionally reserved.
const DOC_NON_VARS = new Set([
  'NOTE',
  'HTTP',
  'AMQP',
  'SNMP',
  'OAUTH',
  'JSON',
  'HTTPS',
  'TODO',
  'MCP',
  'SBOM',
  'TTL',
  'URL',
  'CMDB',
  'BASE',
  'YAML',
]);
// Documented as explicitly reserved (declared historically, not read by the current runtime).
const RESERVED_VARS = new Set(['DEBUG_REGISTRY', 'PLUGIN_TRUSTED_KEY_IDS']);

const SECURITY_SENSITIVE = [
  'OAUTH_ALLOW_DEV_TOKENS',
  'MCP_CREDS_KEY',
  'MCP_CREDS_ALLOW_REVEAL',
  'MCP_OD_FETCH_PUBLIC_ONLY',
  'MCP_OD_MAX_SCAN_ADDRESSES',
  'MCP_OD_NMAP_ALLOW_T5',
  'MCP_OD_MAX_SNMP_DISCOVERY_ADDRESSES',
  'MCP_OD_MAX_RESULT_BYTES',
  'CLAIMS_ALLOW_INSECURE_HTTP',
  'CLAIMS_OTLP_HEADERS',
  'CLAIMS_ALLOW_CALLER_SOURCES',
  'MEMORY_MAX_VALUE_BYTES',
  'MEMORY_MAX_ITEMS',
  'MEMORY_MAX_TOTAL_BYTES',
  'REQUIRE_SIGNATURES',
  'MCP_ALLOW_RUNTIME_TRUST_ANCHOR',
  'PLUGIN_ALLOW_UNSIGNED_NETWORK',
  'PLUGIN_REVERIFY_AT_ACTIVATION',
  'PLUGIN_ALLOW_INSECURE_DOWNLOAD',
  'PLUGIN_DOWNLOAD_PRIVATE_HOSTS',
  'PLUGIN_DOWNLOAD_USE_PROXY',
  'PLUGIN_INSTALL_SOURCE_ROOTS',
  'VIBEFORGE_PUBLIC_KEY_PEM',
  'VIBEFORGE_PUBLIC_KEY_ID',
];

function main() {
  const read = collectReadVars();
  const documented = collectDocumentedVars();

  // (a) Security-sensitive vars must be documented.
  const missingSecurity = SECURITY_SENSITIVE.filter((v) => read.has(v) && !documented.has(v));
  assert.equal(missingSecurity.length, 0, `security-sensitive vars missing from docs: ${missingSecurity.join(', ')}`);

  // (b) A var documented as a real env var (matches VAR_NAME convention with an underscore and
  //     is not obviously prose) but never read anywhere is drift. Only flag names that look like
  //     real env vars (contain an underscore) to avoid false positives on doc words.
  const ghosts = [...documented].filter(
    (v) =>
      v.includes('_') && !DOC_NON_VARS.has(v) && !RESERVED_VARS.has(v) && !read.has(v) && /^[A-Z][A-Z0-9_]+$/.test(v),
  );
  assert.equal(ghosts.length, 0, `documented vars that no code reads (ghosts): ${ghosts.join(', ')}`);

  // (c) A boolean the boot gate checks can stop the server from starting. An operator whose boot
  //     was refused over a variable must be able to find that variable in the reference.
  const booleans = bootGateFlags();
  const undocumentedBooleans = booleans.filter((v) => !documented.has(v));
  assert.equal(
    undocumentedBooleans.length,
    0,
    `boolean flags the boot gate checks but the docs never mention: ${undocumentedBooleans.join(', ')}`,
  );

  console.log(
    `PASS test_env_docs_parity (${read.size} read vars, ${SECURITY_SENSITIVE.length} security vars and ` +
      `${booleans.length} boot-gated booleans documented)`,
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
