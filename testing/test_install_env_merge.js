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

// Two further things this guards, both from the follow-up to that fix:
//
//  1. A HALF-WRITTEN existing file. The old truncating write leaves one behind
//     whenever a run dies between the truncate and the write, and the shapes it
//     can leave are not all the same shape. A ZERO-BYTE one used to pass the
//     `[[ ! -f ]]` first-install guard and then get mis-split by awk's
//     `FNR == NR`, so the freshly rendered template was classified as the
//     operator's own file. Nothing was lost, but the file came back as bare
//     KEY=value lines with the template's comments and ordering gone.
//  2. That the merge rule, once it is right, is not silently SURPRISING. An
//     existing key wins unconditionally — so on a re-run `--port` does not move
//     an edited HTTP_PORT and `--with-oauth` does not flip an OAUTH_ENABLED
//     that was turned off, even though that run still installs Keycloak. That
//     precedence is deliberate and is NOT under test here. What is under test
//     is that the operator is told, by name and with both values — and only
//     about flags they actually typed. The first cut of that warning read the
//     divergence off a rendered DEFAULT, so a bare re-run of an OAuth-enabled
//     host announced `--with-oauth asked for 'false'` on a command line that
//     never mentioned it.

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
  HTTP_ALLOWED_HOSTS: '',
  HTTP_ALLOW_UNAUTHENTICATED: '',
  DATA_DIR: '/var/lib/mcp-open-discovery',
  APP_DIR: '/opt/mcp-open-discovery',
  MCP_CREDS_KEY: 'SYNTHETIC-NOT-A-REAL-KEY+aa/bb==',
  AMQP_ENABLED: 'true',
  AMQP_URL: 'amqp://mcp:synthetic&pass\\word@127.0.0.1:5672',
  OAUTH_ENABLED: 'false',
  OAUTH_RESOURCE_SERVER_URI: 'http://127.0.0.1:6270',
  OAUTH_AUDIENCE: '',
  OAUTH_SUPPORTED_SCOPES: 'mcp:read mcp:tools mcp:resources',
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

  assert.strictEqual(result.status, 0, `env_merge_write exited ${result.status}: ${result.stderr}`);

  return { merged: fs.readFileSync(outFile, 'utf8'), notes: result.stdout };
}

// Run env_merge_flag_report over the pair of files a merge just produced. Same
// reasoning as mergeInBash: the shell function is the thing that ships.
//
// `typed` is this run's command line reduced to its long options — '' for a
// re-run passing no flags at all, which is the ordinary upgrade path. It is a
// required argument here for the same reason it is required in the shell: the
// KEY:flag pair list is a constant and is no evidence of what was asked for.
function flagReportInBash(dir, typed, pairs) {
  assert.strictEqual(
    typeof typed,
    'string',
    'flagReportInBash takes (dir, typedFlags, pairs); a call that omits the ' +
      'typed flags would hand its first pair over as the flag list',
  );

  const result = spawnSync(
    'bash',
    [
      '-c',
      'set -euo pipefail; . "$1"; shift; env_merge_flag_report "$@"',
      'bash',
      MERGE_LIB,
      path.join(dir, 'rendered'),
      path.join(dir, 'merged'),
      typed,
      ...pairs,
    ],
    { encoding: 'utf8' },
  );

  assert.strictEqual(result.status, 0, `env_merge_flag_report exited ${result.status}: ${result.stderr}`);

  return result.stdout.split('\n').filter((line) => line !== '');
}

function notesByKind(notes) {
  const byKind = { kept: [], extra: [], dup: [], partial: [] };
  for (const line of notes.split('\n')) {
    if (line === '') continue;
    // Structural, not incidental: this stream is printed to the installer's
    // console, and the env file holds MCP_CREDS_KEY, the OAuth client secret
    // and the AMQP password. A record may carry a key NAME and nothing else.
    const m = /^(kept|extra|dup|partial) ([A-Z_][A-Z0-9_]*)$/.exec(line);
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

// A run killed between the old truncating `>` and its write leaves nothing on
// disk but an inode. `[[ ! -f ]]` calls that an existing file to merge, and awk
// cannot tell an empty first file from no first file: it reads no record from
// it, so the rendered template arrives with FNR == NR == 1 and is taken for the
// operator's own file. Measured result before the fix — the whole template came
// back as bare KEY=value lines under the "Preserved from the previous
// server.env" header with its comments and ordering gone, and every key
// reported `extra`.
function testZeroByteExistingFileIsAFirstInstall(dir) {
  const rendered = render();
  const { merged, notes } = mergeInBash(dir, rendered, '');
  const kinds = notesByKind(notes);

  assert.ok(
    !merged.includes('Preserved from the previous server.env'),
    'a zero-byte server.env was treated as an existing file to merge: the ' +
      "rendered template got classified as the operator's own settings and " +
      'came back under the "Preserved from the previous" header — the guard ' +
      'must be [[ ! -s ]], not [[ ! -f ]]',
  );
  assert.deepStrictEqual(
    kinds.extra,
    [],
    "a zero-byte server.env made the merge report the template's own keys as " +
      `carried over from a previous install: ${kinds.extra.join(', ')}`,
  );
  assert.strictEqual(
    merged,
    rendered,
    'a zero-byte server.env holds no operator value, so the rendered template ' +
      'must pass through byte for byte exactly as it does on a first install',
  );
  assert.strictEqual(notes, '', 'an empty server.env has nothing to report as preserved');
}

// The other shapes an interrupted write reaches. `! -s` does not cover any of
// them — each has at least one record, which is all awk's pass split needs — so
// this pins down that they were checked and are already right, rather than
// leaving the next reader to assume it.
function testOtherHalfWrittenShapesPassThrough(dir) {
  const rendered = render();
  const shapes = {
    'comments only': '# Generated by scripts/install_ubuntu.sh on 2026-01-01.\n',
    'whitespace only': '\n\n   \n',
    'a lone newline': '\n',
    // Cut before the `=`, so no assignment was ever completed and there is no
    // value to preserve. The fragment must not reach the merged file.
    'a key name cut short': '# Generated by the installer.\nTRANSPORT_MOD',
  };

  for (const [shape, existing] of Object.entries(shapes)) {
    const { merged, notes } = mergeInBash(dir, rendered, existing);
    assert.strictEqual(
      merged,
      rendered,
      `an existing server.env holding ${shape} assigns nothing, so the rendered ` +
        'template must pass through unchanged',
    );
    assert.strictEqual(
      notes,
      '',
      `an existing server.env holding ${shape} preserved nothing, so it must ` + 'report nothing',
    );
  }
}

// A file whose last line has no newline after it is the signature of a write
// that died mid-stream, and the value on that line may be a fragment — 6270 cut
// down to 62. It is kept anyway: a fragment and a deliberate short value are
// indistinguishable, and dropping an operator value is the bug this whole file
// exists to prevent. So the merge says which key to go and look at.
function testTruncatedFinalLineIsReported(dir) {
  const rendered = render();
  const existing = render()
    .replace(/^HTTP_PORT=.*$/m, 'HTTP_PORT=62')
    // Everything after the truncated assignment is gone, and so is its newline.
    .replace(/^HTTP_PORT=62\n[\s\S]*$/m, 'HTTP_PORT=62');

  assert.ok(
    !existing.endsWith('\n') && existing.endsWith('HTTP_PORT=62'),
    'fixture bug: this case is only meaningful if the file ends mid-assignment',
  );

  const { merged, notes } = mergeInBash(dir, rendered, existing);
  const kinds = notesByKind(notes);

  assert.ok(
    kinds.partial.includes('HTTP_PORT'),
    'server.env ended without a newline — an interrupted write — and the ' +
      'possibly-truncated value on that last line was preserved with no word ' +
      'to the operator about which key to check',
  );
  assert.strictEqual(
    parseEnv(merged).get('HTTP_PORT'),
    '62',
    'the value on the unterminated last line was dropped instead of kept; a ' +
      'short value an operator meant is indistinguishable from a truncated ' +
      'one, and dropping operator values is the original bug',
  );

  // The control, and it has to be the SAME bytes plus the newline: a fixture
  // whose last line is a comment would pass even if the detection were wired
  // permanently on, because there would be no key to name.
  const clean = mergeInBash(dir, rendered, existing + '\n');
  assert.deepStrictEqual(
    notesByKind(clean.notes).partial,
    [],
    'a server.env whose last line ends with a newline was reported as ' +
      'truncated; the warning would then fire on every healthy host and stop ' +
      'being read on the one host where it matters',
  );
}

// The precedence itself is NOT under test — existing values win, deliberately.
// What is under test is that a flag whose value lost says so, because an
// operator who types --port and silently gets the old port is the failure mode.
function testFlagDivergenceNamesKeyAndBothValues(dir) {
  const previous = render({ HTTP_PORT: '6270', OAUTH_ENABLED: 'false' });
  const thisRun = render({ HTTP_PORT: '6280', OAUTH_ENABLED: 'true' });
  mergeInBash(dir, thisRun, previous);

  const typed = '--port --with-oauth';
  const pairs = ['HTTP_PORT:--port', 'OAUTH_ENABLED:--with-oauth', 'LOG_LEVEL:--log-level'];
  const lines = flagReportInBash(dir, typed, pairs);

  const portLine = lines.find((line) => line.startsWith('HTTP_PORT:'));
  assert.ok(
    portLine,
    '--port asked for a port the existing server.env overrode, and the report ' +
      `named no key for it: ${JSON.stringify(lines)}`,
  );
  assert.ok(portLine.includes('--port'), `the report does not name the flag: ${portLine}`);
  assert.ok(portLine.includes('6280'), `the report does not show the value the flag asked for: ${portLine}`);
  assert.match(portLine, /KEPT '?6270/, `the report does not say which value won and what it is: ${portLine}`);

  assert.ok(
    lines.some((line) => line.startsWith('OAUTH_ENABLED:') && line.includes('--with-oauth')),
    '--with-oauth still installs and configures Keycloak on a re-run, but ' +
      'OAUTH_ENABLED stayed false and the operator was not told',
  );
  assert.ok(
    !lines.some((line) => line.startsWith('LOG_LEVEL:')),
    'a key this run did not change was reported as diverging, which turns the ' +
      'warning into noise operators learn to skip',
  );

  // ------------------------------------------------------------------------
  // THE NO-FLAG RE-RUN. This is the ordinary upgrade path — `sudo
  // ./install_ubuntu.sh` and nothing else — and it is the one nothing
  // exercised, which is why the warning shipped fabricating attribution.
  //
  // Every flag variable in the installer is a DEFAULT, so on a bare re-run of
  // an OAuth-enabled host this run renders OAUTH_ENABLED=false, diverges from
  // the true on disk, and the pair list still names --with-oauth. --with-oauth
  // is store-true: it can only ever ask for true, and it was not typed at all.
  // What the operator saw was
  //
  //     OAUTH_ENABLED: --with-oauth asked for 'false'
  //
  // on the highest-stakes line in server.env, printed by the warning whose one
  // job is to stop that setting moving unseen.
  // ------------------------------------------------------------------------
  const oauthHost = render({ OAUTH_ENABLED: 'true', OAUTH_CLIENT_ID: 'mcp-open-discovery' });
  const bareRerun = render({ OAUTH_ENABLED: 'false', OAUTH_CLIENT_ID: '' });
  mergeInBash(dir, bareRerun, oauthHost);

  const oauthPairs = ['HTTP_PORT:--port', 'OAUTH_ENABLED:--with-oauth', 'OAUTH_CLIENT_ID:--with-oauth'];
  const bare = flagReportInBash(dir, '', oauthPairs);
  assert.deepStrictEqual(
    bare,
    [],
    'a re-run that passed NO FLAGS AT ALL was told a flag asked for something. ' +
      'The divergence is real — this run rendered the default — but nobody ' +
      'requested it, and the report may only describe flags actually typed: ' +
      JSON.stringify(bare),
  );

  // The gate is per flag, not all-or-nothing: typing --port must not license a
  // sentence about --with-oauth, or the fabrication comes straight back for
  // every operator who passes any flag at all.
  const portOnly = flagReportInBash(dir, '--port', oauthPairs);
  assert.deepStrictEqual(
    portOnly.filter((line) => line.includes('--with-oauth')),
    [],
    '--with-oauth was not typed on this command line, and the report claimed ' +
      `it asked for the rendered default anyway: ${JSON.stringify(portOnly)}`,
  );

  // Whole-token matching. A substring test would let --portal speak for --port,
  // which is the same fabrication with a longer fuse.
  assert.deepStrictEqual(
    flagReportInBash(dir, '--portal --with-oauthx', oauthPairs),
    [],
    'a flag was reported because its name is a prefix of one the operator typed',
  );

  // And the gate must not become a blanket mute: a flag that WAS typed and lost
  // still has to be named, with both values.
  mergeInBash(dir, thisRun, previous);
  const oauthTyped = flagReportInBash(dir, '--with-oauth', pairs);
  assert.ok(
    oauthTyped.some(
      (line) => line.startsWith('OAUTH_ENABLED:') && line.includes('--with-oauth') && /KEPT '?false/.test(line),
    ),
    '--with-oauth was typed, this run rendered OAUTH_ENABLED=true, the file ' +
      'kept false, and the operator was told nothing — the attribution gate ' +
      `silenced the case it exists to make believable: ${JSON.stringify(oauthTyped)}`,
  );

  // Nothing to say when the run agrees with the file — including every first
  // install, where the merged file IS the rendered one.
  mergeInBash(dir, previous, previous);
  assert.deepStrictEqual(
    flagReportInBash(dir, typed, ['HTTP_PORT:--port', 'OAUTH_ENABLED:--with-oauth']),
    [],
    'an unchanged re-run printed a divergence warning',
  );
}

// This function is the one place in the merge that prints VALUES, so it fails
// closed: a key whose name carries a secret shape is still named, but neither
// value is shown, whatever the caller passed. Mapping one to a flag by mistake
// must stay a harmless mistake.
function testSecretValuesAreNeverPrinted(dir) {
  const previousSecret = 'SYNTHETIC-PREVIOUS-KEY+aa/bb==';
  const thisRunSecret = 'SYNTHETIC-THIS-RUN-KEY+cc/dd==';
  const amqpPrevious = 'amqp://mcp:synthetic-previous-pass@127.0.0.1:5672';
  const amqpThisRun = 'amqp://mcp:synthetic-this-run-pass@127.0.0.1:5672';

  mergeInBash(
    dir,
    render({ MCP_CREDS_KEY: thisRunSecret, AMQP_URL: amqpThisRun, OAUTH_CLIENT_SECRET: 'synthetic-new' }),
    render({ MCP_CREDS_KEY: previousSecret, AMQP_URL: amqpPrevious, OAUTH_CLIENT_SECRET: 'synthetic-old' }),
  );

  const lines = flagReportInBash(dir, '--creds-key --amqp-url --client-secret', [
    'MCP_CREDS_KEY:--creds-key',
    'AMQP_URL:--amqp-url',
    'OAUTH_CLIENT_SECRET:--client-secret',
  ]);
  const printed = lines.join('\n');

  for (const secret of [previousSecret, thisRunSecret, amqpPrevious, amqpThisRun, 'synthetic-old', 'synthetic-new']) {
    assert.ok(
      !printed.includes(secret),
      'env_merge_flag_report printed the value of a secret-bearing key to the ' +
        'installer console. It must name the key and withhold both values, ' +
        'however it was called.',
    );
  }
  for (const key of ['MCP_CREDS_KEY', 'AMQP_URL', 'OAUTH_CLIENT_SECRET']) {
    assert.ok(
      printed.includes(key),
      `${key} diverged and was not reported at all; withholding the value must ` + 'not mean withholding the fact',
    );
  }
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
  const rendered = render({ HTTP_PORT: '6280' }).concat(['', 'NEWLY_ADDED_SETTING=from-template', ''].join('\n'));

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
  assert.ok(!/\{\{[A-Z_]+\}\}/.test(merged), 'an unsubstituted placeholder reached the merged file');

  // The installer prints these, and an operator whose flag was ignored needs to
  // be told which setting ignored it.
  for (const key of ['REQUIRE_SIGNATURES', 'LOG_LEVEL', 'HTTP_PORT']) {
    assert.ok(
      kinds.kept.includes(key),
      `${key} differs from what this run rendered but was not reported as kept; ` +
        'the operator gets no warning that the value they passed was not applied',
    );
  }
  assert.ok(kinds.extra.includes('SANDBOX_AVAILABLE'), 'a carried-over key was not reported');
  assert.ok(
    kinds.dup.includes('TRUST_PROXY'),
    'a key assigned twice in the previous file was not reported as a duplicate',
  );
  assert.deepStrictEqual(
    kinds.partial,
    [],
    'an ordinary hand-edited server.env, newline-terminated like every one the ' +
      'installer writes, was reported as left half-written by an interrupted run',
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
  assert.strictEqual(notes, '', 'an untouched host must report nothing preserved, or the warning becomes noise');
}

// The three cases above prove the merge function behaves. This proves the
// installer still uses it — the bug was one redirect, and it can come back as
// one redirect without touching env_merge.sh at all.
function testInstallerUsesTheMerge() {
  const installer = fs.readFileSync(INSTALLER, 'utf8');

  assert.ok(/\.\s+"\$env_merge_lib"/.test(installer), 'install_ubuntu.sh no longer sources scripts/lib/env_merge.sh');
  assert.ok(
    /env_merge_write\s/.test(installer),
    'install_ubuntu.sh no longer calls env_merge_write, so nothing preserves ' +
      'operator edits however well the function itself behaves',
  );

  const truncating = installer.split('\n').filter((line) => /(^|[^>])>\s*"?\$\{?ENV_FILE\}?"?/.test(line));
  assert.deepStrictEqual(
    truncating,
    [],
    'install_ubuntu.sh truncates $ENV_FILE with a redirect again; that is the ' +
      'original bug — the merged file must be staged and moved into place:\n  ' +
      truncating.join('\n  '),
  );
}

// The flag report is only worth anything if the installer calls it, and only
// tells the truth if the keys it hands over are the keys the template actually
// assigns. A KEY:flag pair naming a shell variable instead of an env key —
// HTTP_BIND for HTTP_HOST is the live trap, since the installer's variable and
// the template's key genuinely differ — would never match anything and would
// stay silent forever.
function testInstallerNamesRealKeysForItsFlags() {
  const installer = fs.readFileSync(INSTALLER, 'utf8');
  const template = fs.readFileSync(TEMPLATE, 'utf8');

  assert.ok(
    /env_merge_flag_report\s/.test(installer),
    'install_ubuntu.sh no longer calls env_merge_flag_report, so an operator ' +
      'whose --port or --with-oauth was overridden by the existing server.env ' +
      'gets no warning naming the setting and the two values',
  );

  // Every pair sits alone on a continued line, last one included — a pair
  // sharing a line with the closing `)` would slip past this check, which is
  // how the first draft of it missed one.
  const pairs = [...installer.matchAll(/^\s*([A-Z][A-Z0-9_]*):(--[a-z][a-z-]*)\s*\\$/gm)];
  assert.ok(
    pairs.length >= 2,
    'install_ubuntu.sh maps no CLI flags to env keys, so the divergence ' + 'warning can never fire',
  );
  assert.strictEqual(
    (installer.match(/:--[a-z][a-z-]*/g) || []).length,
    pairs.length,
    'a KEY:flag pair in install_ubuntu.sh is not alone on its own continued ' +
      'line, so this check cannot see it and a typo in it would go unnoticed',
  );

  const assigned = new Set([...template.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)=/gm)].map((m) => m[1]));
  const unknown = pairs.map((m) => m[1]).filter((key) => !assigned.has(key));
  assert.deepStrictEqual(
    unknown,
    [],
    'install_ubuntu.sh maps a flag to a key scripts/server.env.template does ' +
      `not assign, so that flag can never be reported: ${unknown.join(', ')}`,
  );

  // The two the merge rule is most surprising for: --port cannot move an edited
  // HTTP_PORT, and --with-oauth cannot flip OAUTH_ENABLED even though the same
  // run goes and installs Keycloak.
  const mapped = new Map(pairs.map((m) => [m[1], m[2]]));
  assert.strictEqual(mapped.get('HTTP_PORT'), '--port', '--port is not mapped to HTTP_PORT');
  assert.strictEqual(
    mapped.get('OAUTH_ENABLED'),
    '--with-oauth',
    '--with-oauth is not mapped to OAUTH_ENABLED, and it is the flag that ' +
      'installs Keycloak while leaving OAuth off',
  );

  // That pair list is a CONSTANT — it says which flag owns which key, never
  // which flag was used. Whether it was used comes from the command line, and
  // env_merge_flag_report can only be told so by its caller. The unit case
  // above pins the function; this pins the wiring, because the fabrication
  // comes back in full the moment the installer stops passing the typed flags.
  assert.match(
    installer,
    /FLAGS_TYPED\+=\(/,
    'install_ubuntu.sh never records which long options were typed, so the ' +
      'divergence warning has nothing to check a flag against and is back to ' +
      'reading attribution off a rendered default',
  );

  // Comments stripped first, and this is not fussiness: the prose above the
  // call explains the gate and names FLAGS_TYPED, so a check run over the raw
  // file is satisfied by the explanation of the fix rather than the fix. It
  // passed with the argument deleted.
  const code = installer
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  const call = /env_merge_flag_report[\s\S]*?\n\s*\)/.exec(code);
  assert.ok(call, 'could not find the env_merge_flag_report call in install_ubuntu.sh');
  assert.ok(
    call[0].includes('FLAGS_TYPED'),
    'install_ubuntu.sh calls env_merge_flag_report without the flags the ' +
      'operator actually typed. Every pair is then reported off a rendered ' +
      'DEFAULT, and a bare re-run of an OAuth-enabled host prints "--with-oauth ' +
      "asked for 'false'\" on a command line that never mentioned it",
  );
  assert.ok(
    call[0].indexOf('FLAGS_TYPED') < call[0].indexOf(':--'),
    'the typed-flag list is not the third argument to env_merge_flag_report; ' +
      'anywhere else it is parsed as a KEY:flag pair and the gate is open',
  );
}

function allowedHostsInBash(bind, publicUrl) {
  const result = spawnSync(
    'bash',
    ['-c', 'set -euo pipefail; . "$1"; env_render_allowed_hosts "$2" "$3"', 'bash', MERGE_LIB, bind, publicUrl],
    { encoding: 'utf8' },
  );
  return { status: result.status, value: result.stdout.trim(), stderr: result.stderr };
}

// A loopback bind refuses a Host header other than localhost, 127.0.0.1 and
// [::1], and cloudflared forwards the public hostname. The installer's own
// advice for a tunnel is --bind 127.0.0.1, and its health wait probes
// 127.0.0.1, so before this a tunnelled install finished green while every
// request through the tunnel got 403. It now renders HTTP_ALLOWED_HOSTS from
// --public-url for a loopback bind, and the merge treats that key like any
// other: added to a server.env that lacks it, never over one the operator set.
function testLoopbackBindBehindAPublicUrlListsItsHostname(dir) {
  const expected = 'mcp.example.com,localhost,127.0.0.1';
  for (const [bind, publicUrl, want] of [
    ['127.0.0.1', 'https://mcp.example.com', expected],
    ['127.0.0.1', 'https://MCP.example.com:8443/mcp?x=1', expected],
    ['localhost', 'https://mcp.example.com/', expected],
    ['::1', 'https://mcp.example.com', expected],
    ['127.0.0.1', '', ''],
    ['0.0.0.0', 'https://mcp.example.com', ''],
    ['192.0.2.10', 'https://mcp.example.com', ''],
  ]) {
    const { status, value, stderr } = allowedHostsInBash(bind, publicUrl);
    assert.strictEqual(status, 0, `env_render_allowed_hosts ${bind} '${publicUrl}' exited ${status}: ${stderr}`);
    assert.strictEqual(value, want, `--bind ${bind} --public-url '${publicUrl}'`);
  }
  const unreadable = allowedHostsInBash('127.0.0.1', 'https://*.example.com');
  assert.strictEqual(unreadable.status, 1, 'a public URL with no usable hostname must be reported, not rendered');
  assert.strictEqual(unreadable.value, '');

  // What it renders is what the server accepts. The parser stops the boot on a
  // malformed entry, so a value it refused would trade a 403 for a dead unit.
  const { parseAllowedHosts } = require('../dist-ts/src/transports/core/http-request-validation.js');
  assert.deepStrictEqual(parseAllowedHosts(expected), ['mcp.example.com', 'localhost', '127.0.0.1']);
  assert.strictEqual(parseAllowedHosts(''), null, 'the empty value rendered for other binds must mean unset');

  const rendered = render({ HTTP_ALLOWED_HOSTS: expected });
  assert.strictEqual(parseEnv(mergeInBash(dir, rendered, null).merged).get('HTTP_ALLOWED_HOSTS'), expected);

  // A host installed before the key existed: the re-run adds it.
  const before = render()
    .split('\n')
    .filter((line) => !line.startsWith('HTTP_ALLOWED_HOSTS='))
    .join('\n');
  assert.strictEqual(parseEnv(mergeInBash(dir, rendered, before).merged).get('HTTP_ALLOWED_HOSTS'), expected);

  // The operator's own list wins, as every other key does.
  const edited = render({ HTTP_ALLOWED_HOSTS: 'proxy.example.net,localhost' });
  const kept = mergeInBash(dir, rendered, edited);
  assert.strictEqual(parseEnv(kept.merged).get('HTTP_ALLOWED_HOSTS'), 'proxy.example.net,localhost');
  assert.ok(notesByKind(kept.notes).kept.includes('HTTP_ALLOWED_HOSTS'), 'the kept value must be reported');

  const installer = fs.readFileSync(INSTALLER, 'utf8');
  assert.match(
    installer,
    /allowed_hosts="\$\(env_render_allowed_hosts "\$effective_bind" "\$PUBLIC_URL"\)"/,
    'install_ubuntu.sh no longer derives HTTP_ALLOWED_HOSTS from the bind and --public-url',
  );
  assert.match(
    installer,
    /rendered="\$\{rendered\/\/\\\{\\\{HTTP_ALLOWED_HOSTS\\\}\\\}\/\$allowed_hosts\}"/,
    'install_ubuntu.sh no longer substitutes {{HTTP_ALLOWED_HOSTS}}',
  );
}

/** Run a piece of the installer, cut out of the file so the test follows it, with these variables set. */
function installerSnippet(from, to, variables, print) {
  const installer = fs.readFileSync(INSTALLER, 'utf8');
  const start = installer.indexOf(from);
  assert.ok(start >= 0, `install_ubuntu.sh no longer contains: ${from}`);
  const end = installer.indexOf(to, start);
  assert.ok(end >= 0, `install_ubuntu.sh no longer contains: ${to}`);
  const result = spawnSync('bash', ['-s', MERGE_LIB], {
    encoding: 'utf8',
    env: { ...process.env, ...variables },
    input:
      `set -euo pipefail; . "$1"; warn() { :; }; hostname() { echo '192.0.2.10 192.0.2.11'; }\n` +
      // The installer's own reader of the existing file, on a file this test wrote.
      `existing_env_value() { env_merge_value_of "$ENV_FILE" "$1"; }\n` +
      `${installer.slice(start, end + to.length)}\necho "\${${print}}"`,
  });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// The server does not start on a bind wider than loopback with OAuth off unless
// HTTP_ALLOW_UNAUTHENTICATED is on. A fresh install therefore binds loopback
// unless it was given --with-oauth or --bind, and a host whose env file already
// holds an open bind keeps it, with the setting that says so written beside it.
function testOpenBindIsWrittenDown(dir) {
  const bind = (oauth, given = '') =>
    installerSnippet('if [[ -z "$HTTP_BIND" ]]; then', '\nfi', { WITH_OAUTH: oauth, HTTP_BIND: given }, 'HTTP_BIND');
  assert.strictEqual(bind('false'), '127.0.0.1', 'a fresh install without OAuth must bind loopback');
  assert.strictEqual(bind('true'), '0.0.0.0');
  assert.strictEqual(bind('false', '0.0.0.0'), '0.0.0.0', '--bind decides when it is given');
  assert.strictEqual(bind('true', '127.0.0.1'), '127.0.0.1');

  const acknowledged = (existing, thisRun) => {
    const file = path.join(dir, 'existing.env');
    fs.writeFileSync(file, existing);
    return installerSnippet(
      'effective_bind="$HTTP_BIND"',
      'allow_unauthenticated="$(env_render_allow_unauthenticated "$effective_bind" "$effective_oauth")"',
      { ENV_FILE: file, OVERWRITE_ENV: 'false', PUBLIC_URL: '', HTTP_BIND: thisRun.bind, oauth_enabled: thisRun.oauth },
      'allow_unauthenticated',
    );
  };
  for (const [existing, thisRun, want] of [
    ['', { bind: '127.0.0.1', oauth: 'false' }, ''],
    ['', { bind: 'localhost', oauth: 'false' }, ''],
    ['', { bind: '0.0.0.0', oauth: 'false' }, 'true'],
    ['', { bind: '0.0.0.0', oauth: 'true' }, ''],
    // A re-run of a host installed with the old default.
    ['HTTP_HOST=0.0.0.0\nOAUTH_ENABLED=false\n', { bind: '127.0.0.1', oauth: 'false' }, 'true'],
    ['HTTP_HOST=0.0.0.0\nOAUTH_ENABLED=true\n', { bind: '127.0.0.1', oauth: 'false' }, ''],
    // --with-oauth does not turn on an OAUTH_ENABLED the file holds as false.
    ['HTTP_HOST=0.0.0.0\nOAUTH_ENABLED=false\n', { bind: '0.0.0.0', oauth: 'true' }, 'true'],
  ]) {
    assert.strictEqual(acknowledged(existing, thisRun), want, `${JSON.stringify(existing)} ${JSON.stringify(thisRun)}`);
  }

  // The operator's own value wins, off included.
  const edited = render({ HTTP_ALLOW_UNAUTHENTICATED: 'false' });
  const merged = mergeInBash(dir, render({ HTTP_ALLOW_UNAUTHENTICATED: 'true' }), edited).merged;
  assert.strictEqual(parseEnv(merged).get('HTTP_ALLOW_UNAUTHENTICATED'), 'false');
}

// With OAuth on the server does not start without OAUTH_AUDIENCE. --public-url
// names it as before; without one the installer keeps what the host already
// uses, and only a host with neither gets the address its metadata advertises.
function testOauthInstallAlwaysHasAnAudience(dir) {
  const audience = (publicUrl, existing) => {
    const file = path.join(dir, 'audience.env');
    fs.writeFileSync(file, existing);
    return installerSnippet(
      'audience="$PUBLIC_URL"',
      'audience_args=(--audience "$audience")',
      { ENV_FILE: file, PUBLIC_URL: publicUrl, HTTP_PORT: '6270' },
      'audience_args[1]',
    );
  };
  const used = 'OAUTH_AUDIENCE=https://used.example.com\n';
  assert.strictEqual(audience('https://mcp.example.com', used), 'https://mcp.example.com');
  assert.strictEqual(audience('', used), 'https://used.example.com');
  assert.strictEqual(audience('', 'OAUTH_AUDIENCE=\n'), 'http://192.0.2.10:6270');
}

function main() {
  assert.ok(fs.existsSync(MERGE_LIB), `missing ${MERGE_LIB}`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-env-merge-'));
  try {
    testFirstInstallPassesThrough(dir);
    testZeroByteExistingFileIsAFirstInstall(dir);
    testOtherHalfWrittenShapesPassThrough(dir);
    testTruncatedFinalLineIsReported(dir);
    testOperatorEditsSurviveRerun(dir);
    testUnchangedRerunIsIdentical(dir);
    testFlagDivergenceNamesKeyAndBothValues(dir);
    testSecretValuesAreNeverPrinted(dir);
    testInstallerUsesTheMerge();
    testOpenBindIsWrittenDown(dir);
    testOauthInstallAlwaysHasAnAudience(dir);
    testInstallerNamesRealKeysForItsFlags();
    testLoopbackBindBehindAPublicUrlListsItsHostname(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('PASS test_install_env_merge (operator edits survive a re-run of install_ubuntu.sh)');
}

main();
