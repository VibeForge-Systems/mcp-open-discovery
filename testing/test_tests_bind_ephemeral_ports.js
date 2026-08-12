'use strict';

// The suite must be runnable twice at once.
//
// Every fixed TCP port in testing/ was a serialization point: a second run —
// another agent, another worktree, a re-run started before the first finished —
// hit EADDRINUSE, and the failure surfaced as "HTTP transport failed to start",
// which reads like a product defect rather than two runs colliding. Fixing the
// files once is not enough; the next test copied from an old one brings the
// literal back, so the rule is enforced here.
//
// THE RULE: a test file that opens a listening socket must not name the port.
// Bind 0 and read the assigned number back off the socket (see
// testing/helpers/ephemeral.js).
//
// Scope is derived, not listed, so a new binding test is covered the day it is
// written: a file is in scope if it calls .listen() itself or starts the real
// HTTP transport through the transport manager. Files that merely carry a port
// as fixture data (a Proxmox host on 8006, a telnet argument validator) never
// bind anything and are correctly out of scope.
//
// This binds nothing and touches no network; it is a text scan of the suite.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const TESTING_DIR = __dirname;
const RELATIVE_DIR = path.join('testing');

// Files that open a listening socket, by one route or the other.
const BINDS_A_SOCKET = [/\.listen\s*\(/, /transports\/core\/transport-manager/];

// 0 is the fix, so every rule below exempts it.
const RULES = [
  {
    name: 'listen() on a named port',
    pattern: /\.listen\s*\(\s*(\d+)/g,
    fix: 'listen(0, host, ...) and read server.address().port back',
  },
  {
    name: 'a named port in a config or request object',
    // Bare `port:` only — httpPort/serverPort style keys are matched by the
    // lookbehind, and a value that is not a bare number (a variable, an env
    // read) is not matched at all.
    pattern: /(?<![A-Za-z0-9_$])port\s*:\s*(\d+)/g,
    fix: 'port: 0 in the config, and boundPort(managed) for the request target',
  },
  {
    name: 'a module-level port constant',
    pattern: /const\s+[A-Za-z0-9_$]*PORT[A-Za-z0-9_$]*\s*=\s*(\d+)/g,
    fix: 'drop the constant; learn the port after the bind',
  },
  {
    name: 'a loopback URL with a named port',
    pattern: /https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/g,
    fix: 'build the URL from the port read back off the socket',
  },
];

function lineOf(source, index) {
  return source.slice(0, index).split('\n').length;
}

// Returns [{ rule, port, line, text }] for one file's source.
function findFixedPorts(source) {
  const found = [];
  for (const rule of RULES) {
    // Fresh regex per call: /g lastIndex is stateful and would skip matches.
    const pattern = new RegExp(rule.pattern.source, 'g');
    let match;
    while ((match = pattern.exec(source)) !== null) {
      if (Number(match[1]) === 0) {
        continue;
      }
      found.push({
        rule: rule.name,
        fix: rule.fix,
        port: Number(match[1]),
        line: lineOf(source, match.index),
        text: match[0],
      });
    }
  }
  return found;
}

// A file that binds a socket somewhere in it.
function bindsASocket(source) {
  return BINDS_A_SOCKET.some((pattern) => pattern.test(source));
}

function main() {
  // (0) The rules must actually match. A typo in one of the patterns would
  //     otherwise make every check below vacuous, and this file would join the
  //     tests that pass no matter what.
  const KNOWN_BAD = [
    "server.listen(7777, '127.0.0.1');",
    'const INTROSPECT_PORT = 7800;',
    '  port: 3003,',
    "  resourceServerUri: 'http://127.0.0.1:3006',",
  ].join('\n');
  const detected = findFixedPorts(KNOWN_BAD);
  assert.equal(
    detected.length,
    4,
    `the port rules must flag all four known-bad forms; flagged ${detected.length}: ${JSON.stringify(detected)}`,
  );

  const KNOWN_GOOD = [
    "server.listen(0, '127.0.0.1', resolve);",
    '  port: 0,',
    '  port: httpPort,',
    "  const base = 'http://127.0.0.1:' + server.address().port;",
    '  httpPort: Number(process.env.MCPOD_TEST_HTTP_PORT || 3000)',
  ].join('\n');
  assert.deepEqual(
    findFixedPorts(KNOWN_GOOD),
    [],
    'the port rules must not flag the ephemeral pattern they exist to enforce',
  );
  console.log('  ok the port rules detect the known-bad forms and clear the known-good ones');

  // (1) Every socket-binding test file must be free of fixed ports.
  const files = fs
    .readdirSync(TESTING_DIR)
    .filter((name) => name.endsWith('.js'))
    .sort();
  assert.ok(files.length > 0, 'no test files found to scan');

  const SELF = path.basename(__filename);
  const scanned = [];
  const violations = [];
  for (const name of files) {
    // This file carries the known-bad samples as string literals on purpose;
    // scanning itself would report them as violations. Check (0) above is what
    // holds these rules honest.
    if (name === SELF) {
      continue;
    }
    const source = fs.readFileSync(path.join(TESTING_DIR, name), 'utf8');
    if (!bindsASocket(source)) {
      continue;
    }
    scanned.push(name);
    for (const finding of findFixedPorts(source)) {
      violations.push({ file: name, ...finding });
    }
  }

  // (2) The scan must have found the binding tests. If bindsASocket stopped
  //     matching — a require path moved, a helper wrapped listen() — the loop
  //     above would scan nothing and report success while enforcing nothing.
  const MUST_BE_COVERED = [
    'test_amqp_health_recovery.js',
    'test_health_func.js',
    'test_oauth_enforcement.js',
    'test_oauth_jwt_and_proxy.js',
    'test_oauth_scope_enforcement.js',
    'test_per_session_servers.js',
    'test_transport_integration.js',
    'test_transport_manager.js',
    'test_transport_shutdown_releases_port.js',
  ];
  for (const required of MUST_BE_COVERED) {
    assert.ok(
      scanned.includes(required),
      `${required} binds a socket but the scan did not cover it; the scope rule is broken, not the file`,
    );
  }
  console.log(`  ok scan covers all ${scanned.length} socket-binding test file(s)`);

  if (violations.length > 0) {
    const detail = violations
      .map((v) => `  ${path.join(RELATIVE_DIR, v.file)}:${v.line}  ${v.rule}: ${v.text.trim()}\n    -> ${v.fix}`)
      .join('\n');
    assert.fail(
      `a test file that binds a socket must not name a fixed port — two concurrent suite runs collide on it:\n${detail}`,
    );
  }
  console.log(`  ok no fixed ports in ${scanned.length} socket-binding test file(s)`);

  console.log('PASS test_tests_bind_ephemeral_ports');
}

try {
  main();
} catch (error) {
  console.error('FAIL test_tests_bind_ephemeral_ports');
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
