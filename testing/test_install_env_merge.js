'use strict';

// Guards the one property that makes `scripts/install_ubuntu.sh` safe to re-run:
// an operator edit in /etc/mcp-open-discovery/server.env must survive the next
// redeploy.
//
// It did not. The installer rendered scripts/server.env.template and wrote it
// with a TRUNCATING `> "$ENV_FILE"`, recovering exactly three keys by name
// beforehand — the AMQP password, OAUTH_CLIENT_SECRET and MCP_CREDS_KEY.
// Everything else went back to the template default. REQUIRE_SIGNATURES is the
// one that hurt: the template ships it `false`, nothing ever read it back, so a
// host where plugin signature enforcement had been turned ON came back after a
// redeploy accepting unsigned plugins, silently and with no diff to notice.
//
// The fix is scripts/lib/env_merge.sh: the template supplies DEFAULTS and any
// key already in the env file wins. This test drives that function directly —
// it is bash, so it is exercised as bash — rather than running the installer,
// which needs root, apt and a systemd host.
//
// Deliberately NOT a list of keys worth preserving. A curated list is what
// produced the bug, and a test written as one would grow the same blind spot,
// so the central assertion is the general rule: EVERY key set in the previous
// file still holds its previous value afterwards.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const TEMPLATE = path.join(REPO, 'scripts', 'server.env.template');
const MERGE_LIB = path.join(REPO, 'scripts', 'lib', 'env_merge.sh');
const INSTALLER = path.join(REPO, 'scripts', 'install_ubuntu.sh');

// Synthetic throughout: this repo is public. Nothing below is a real host,
// credential or key — the base64-shaped values exist only to prove that `+`,
// `/`, `=`, `&` and `\` survive the merge unmangled, since those are exactly
// the characters a sed- or awk-substitution implementation would eat.
const PLACEHOLDERS = {
  TRANSPORT_MODE: 'http,amqp',
  NODE_ENV: 'development',
  HTTP_PORT: '6270',
  HTTP_BIND: '127.0.0.1',
  DATA_DIR: '/var/lib/mcp-open-discovery',
  APP_DIR: '/opt/mcp-open-discovery',
  MCP_CREDS_KEY: 'SYNTHETIC-NOT-A-REAL-KEY+aa/bb==',
  AMQP_ENABLED: 'true',
  AMQP_URL: 'amqp://mcp:synthetic&pass\\word@127.0.0.1:5672',
  OAUTH_ENABLED: 'false',
  OAUTH_RESOURCE_SERVER_URI: 'http://127.0.0.1:6270',
  OAUTH_AUDIENCE: '',
  OAUTH_VALIDATE_ISSUER: 'true',
  OAUTH_AUTHORIZATION_SERVER: '',
  OAUTH_INTROSPECTION_ENDPOINT: '',
  OAUTH_CLIENT_ID: '',
  OAUTH_CLIENT_SECRET: '',
};

function render(overrides = {}) {
  const values = { ...PLACEHOLDERS, ...overrides };
  let text = fs.readFileSync(TEMPLATE, 'utf8');
  for (const [name, value] of Object.entries(values)) {
    text = text.split(`{{${name}}}`).join(value);
  }
  assert.ok(
    !/\{\{[A-Z_]+\}\}/.test(text),
    'test fixture left a placeholder unsubstituted: ' +
      String((text.match(/\{\{[A-Z_]+\}\}/g) || [])[0]) +
      ' — add it to PLACEHOLDERS above',
  );
  return text;
}

// Same rule the shell and systemd use: last assignment of a key wins, a leading
// '#' is a comment and never an assignment.
function parseEnv(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    const m = /^[ \t]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m) map.set(m[1], m[2]);
  }
  return map;
}

// Drive the bash function the installer actually calls. Anything less — a
// JavaScript reimplementation of the merge — would test a copy, not the code
// that runs on the box.
function mergeInBash(dir, renderedText, existingText) {
  const renderedFile = path.join(dir, 'rendered');
  const existingFile = path.join(dir, 'existing');
  const outFile = path.join(dir, 'merged');

  fs.writeFileSync(renderedFile, renderedText);
  if (existingText === null) {
    if (fs.existsSync(existingFile)) fs.unlinkSync(existingFile);
  } else {
    fs.writeFileSync(existingFile, existingText);
  }

  const result = spawnSync(
    'bash',
    [
      '-c',
      'set -euo pipefail; . "$1"; env_merge_write "$2" "$3" "$4"',
      'bash',
      MERGE_LIB,
      renderedFile,
      existingFile,
      outFile,
    ],
    { encoding: 'utf8' },
  );

  assert.strictEqual(
    result.status,
    0,
    `env_merge_write exited ${result.status}: ${result.stderr}`,
  );

  return { merged: fs.readFileSync(outFile, 'utf8'), notes: result.stdout };
}

function notesByKind(notes) {
  const byKind = { kept: [], extra: [], dup: [] };
  for (const line of notes.split('\n')) {
    if (line === '') continue;
    // Structural, not incidental: this stream is printed to the installer's
    // console, and the env file holds MCP_CREDS_KEY, the OAuth client secret
    // and the AMQP password. A record may carry a key NAME and nothing else.
    const m = /^(kept|extra|dup) ([A-Z_][A-Z0-9_]*)$/.exec(line);
    assert.ok(
      m,
      `env_merge_write printed a record that is not "<kind> <KEY>": ${JSON.stringify(line)} ` +
        '— values from the env file must never reach stdout',
    );
    byKind[m[1]].push(m[2]);
  }
  return byKind;
}

function testFirstInstallPassesThrough(dir) {
  const rendered = render();
  const { merged, notes } = mergeInBash(dir, rendered, null);

  assert.strictEqual(
    merged,
    rendered,
    'with no existing env file the rendered template must pass through byte for byte',
  );
  assert.strictEqual(notes, '', 'a first install has nothing to report as preserved');
}

function testOperatorEditsSurviveRerun(dir) {
  // What the previous install left on disk, then edited by hand.
  const previous = render()
    // The security setting at the heart of this bug: enforcement turned ON.
    .replace(/^REQUIRE_SIGNATURES=false$/m, 'REQUIRE_SIGNATURES=true')
    // A plain non-secret the three-key read-back list knows nothing about.
    .replace(/^LOG_LEVEL=info$/m, 'LOG_LEVEL=debug')
    // Two edits made the way operators actually make them: appended at the
    // bottom. SANDBOX_AVAILABLE ships commented out, so the template never
    // assigns it; TRUST_PROXY is assigned above, and systemd takes the last.
    .concat(['', 'SANDBOX_AVAILABLE=true', 'TRUST_PROXY=false', ''].join('\n'));

  // A fresh run of a NEWER installer: same host, but the template has since
  // gained a key, and this run rendered a different port.
  const rendered = render({ HTTP_PORT: '6280' }).concat(
    ['', 'NEWLY_ADDED_SETTING=from-template', ''].join('\n'),
  );

  const { merged, notes } = mergeInBash(dir, rendered, previous);
  const before = parseEnv(previous);
  const after = parseEnv(merged);
  const kinds = notesByKind(notes);

  // The general rule, stated once and checked over every key rather than a
  // curated list of the ones somebody remembered.
  const reverted = [];
  for (const [key, value] of before) {
    if (after.get(key) !== value) reverted.push(key);
  }
  assert.deepStrictEqual(
    reverted,
    [],
    'a re-run must not change any key already set in server.env; these were ' +
      `reverted or dropped: ${reverted.join(', ')}`,
  );

  // Spelled out for the settings whose loss was the actual incident, so a
  // failure names them instead of pointing at a set difference.
  assert.strictEqual(
    after.get('REQUIRE_SIGNATURES'),
    'true',
    'REQUIRE_SIGNATURES=true was reverted to the template default by a re-run: ' +
      'the server would come back accepting unsigned plugins',
  );
  assert.strictEqual(
    after.get('LOG_LEVEL'),
    'debug',
    'a non-secret operator edit (LOG_LEVEL) did not survive the re-run',
  );
  assert.strictEqual(
    after.get('SANDBOX_AVAILABLE'),
    'true',
    'a key the template does not assign was dropped instead of carried over',
  );
  assert.strictEqual(
    after.get('TRUST_PROXY'),
    'false',
    'an override appended below the template default was lost; systemd was ' +
      'using that last assignment, so it is the operator value',
  );
  assert.strictEqual(
    after.get('MCP_CREDS_KEY'),
    PLACEHOLDERS.MCP_CREDS_KEY,
    'the credentials key was mangled: base64 +, / and = must survive verbatim, ' +
      'or every secret already in the store becomes unreadable',
  );
  assert.strictEqual(
    after.get('AMQP_URL'),
    PLACEHOLDERS.AMQP_URL,
    'the AMQP URL was mangled: & and \\ must survive verbatim',
  );

  // The template is still a source of defaults, not just a shape to overwrite.
  assert.strictEqual(
    after.get('NEWLY_ADDED_SETTING'),
    'from-template',
    'a key added to the template did not reach the merged file, so new ' +
      'settings would never appear on an upgraded host',
  );

  // Exactly one assignment per key: a merge that appends its overrides instead
  // of substituting them would leave REQUIRE_SIGNATURES=false above the true.
  const occurrences = (merged.match(/^REQUIRE_SIGNATURES=/gm) || []).length;
  assert.strictEqual(
    occurrences,
    1,
    `REQUIRE_SIGNATURES is assigned ${occurrences} times in the merged file; ` +
      'a stale duplicate makes the effective value depend on read order',
  );

  // Comments and ordering come from the template, so the file an operator opens
  // still explains itself.
  assert.ok(
    merged.includes('# Require every plugin to be signed and verified against a trusted key.'),
    "the template's explanation of REQUIRE_SIGNATURES was dropped from the merged file",
  );
  assert.ok(
    merged.indexOf('\nTRANSPORT_MODE=') < merged.indexOf('\nMCP_CREDS_KEY='),
    'template ordering was not preserved',
  );
  assert.ok(
    !/\{\{[A-Z_]+\}\}/.test(merged),
    'an unsubstituted placeholder reached the merged file',
  );

  // The installer prints these, and an operator whose flag was ignored needs to
  // be told which setting ignored it.
  for (const key of ['REQUIRE_SIGNATURES', 'LOG_LEVEL', 'HTTP_PORT']) {
    assert.ok(
      kinds.kept.includes(key),
      `${key} differs from what this run rendered but was not reported as kept; ` +
        'the operator gets no warning that the value they passed was not applied',
    );
  }
  assert.ok(
    kinds.extra.includes('SANDBOX_AVAILABLE'),
    'a carried-over key was not reported',
  );
  assert.ok(
    kinds.dup.includes('TRUST_PROXY'),
    'a key assigned twice in the previous file was not reported as a duplicate',
  );
  assert.ok(
    !kinds.kept.includes('MCP_CREDS_KEY'),
    'MCP_CREDS_KEY was read back and re-rendered identically, so reporting it ' +
      'as changed means the read-back path broke',
  );
}

function testUnchangedRerunIsIdentical(dir) {
  const rendered = render();
  const { merged, notes } = mergeInBash(dir, rendered, rendered);

  assert.strictEqual(
    merged,
    rendered,
    'merging a file over an identical render must be a no-op; anything else ' +
      'means the merge rewrites the file on every deploy',
  );
  assert.strictEqual(
    notes,
    '',
    'an untouched host must report nothing preserved, or the warning becomes noise',
  );
}

// The three cases above prove the merge function behaves. This proves the
// installer still uses it — the bug was one redirect, and it can come back as
// one redirect without touching env_merge.sh at all.
function testInstallerUsesTheMerge() {
  const installer = fs.readFileSync(INSTALLER, 'utf8');

  assert.ok(
    /\.\s+"\$env_merge_lib"/.test(installer),
    'install_ubuntu.sh no longer sources scripts/lib/env_merge.sh',
  );
  assert.ok(
    /env_merge_write\s/.test(installer),
    'install_ubuntu.sh no longer calls env_merge_write, so nothing preserves ' +
      'operator edits however well the function itself behaves',
  );

  const truncating = installer
    .split('\n')
    .filter((line) => /(^|[^>])>\s*"?\$\{?ENV_FILE\}?"?/.test(line));
  assert.deepStrictEqual(
    truncating,
    [],
    'install_ubuntu.sh truncates $ENV_FILE with a redirect again; that is the ' +
      'original bug — the merged file must be staged and moved into place:\n  ' +
      truncating.join('\n  '),
  );
}

function main() {
  assert.ok(fs.existsSync(MERGE_LIB), `missing ${MERGE_LIB}`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-env-merge-'));
  try {
    testFirstInstallPassesThrough(dir);
    testOperatorEditsSurviveRerun(dir);
    testUnchangedRerunIsIdentical(dir);
    testInstallerUsesTheMerge();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('PASS test_install_env_merge (operator edits survive a re-run of install_ubuntu.sh)');
}

main();
