'use strict';

// Guards ENVIRONMENT_VARIABLES.md against drift with the actual code (launch-readiness audit):
// (a) no var is documented that no code reads (minus an explicit reserved allowlist), and
// (b) all security-sensitive vars are documented.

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
 */
function computedEnvReads(text) {
  const literals = new Map();
  for (const m of text.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*['"]([A-Z][A-Z0-9_]+)['"]/g)) {
    literals.set(m[1], m[2]);
  }
  const found = [];
  for (const m of text.matchAll(/process\.env\[\s*(?:['"]([A-Z][A-Z0-9_]+)['"]|([A-Za-z_$][\w$]*))\s*\]/g)) {
    if (m[1]) {
      found.push(m[1]);
      continue;
    }
    const resolved = literals.get(m[2]);
    if (resolved) found.push(resolved);
  }
  return found;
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
    }
  }
  return vars;
}

function collectDocumentedVars() {
  const doc = fs.readFileSync(path.join(REPO, 'docs', 'ENVIRONMENT_VARIABLES.md'), 'utf8');
  const vars = new Set();
  for (const m of doc.matchAll(/\b([A-Z][A-Z0-9_]{3,})\b/g)) {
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
  'REQUIRE_SIGNATURES',
  'MCP_ALLOW_RUNTIME_TRUST_ANCHOR',
  'PLUGIN_ALLOW_UNSIGNED_NETWORK',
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

  console.log(
    `PASS test_env_docs_parity (${read.size} read vars, ${SECURITY_SENSITIVE.length} security vars documented)`,
  );
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
