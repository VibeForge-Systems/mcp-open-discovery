'use strict';

// THE SERVER MUST BOOT AS A PROCESS AND SPEAK MCP ON ITS OWN STDOUT.
//
// This file is what survived testing/test_sdk_server.js, which had never once run to green in the
// life of this repository: its fourth test required `../tools/credentials_manager`, a path from the
// pre-plugin architecture that has not existed since the first commit, and the only way to reach
// the file was `npm run test:sdk`, which no gate ran. Six of its seven tests were redundant with
// suites that do exist (test_conformance_harness.js, test_manifest_capability_truth.js,
// test:policy:plugins) or, in the case of its HTTP health probe, resolved on connection error AND
// on timeout — an assertion that could not fail. The commit that deleted them names the mapping.
//
// WHAT IS LEFT IS THE ONE THING NOTHING ELSE COVERS: a real `node dist-ts/src/main.js` child, in
// stdio mode, answering a real MCP handshake over a real pipe.
//
// test_conformance_harness.js drives a real client against the real plugin set, and is the better
// test of what the server SERVES — but it does it over InMemoryTransport inside this process. It
// therefore cannot see anything that only exists once there is a process: the entrypoint resolving
// its own modules, StdioServerTransport framing messages onto fd 1, and the invariant below.
//
// STDOUT IS THE PROTOCOL CHANNEL. In stdio mode fd 1 carries newline-delimited JSON-RPC and
// nothing else, so ONE stray console.log anywhere on the boot path — a plugin loader, a transport,
// a dependency — desynchronises the framing and every stdio client (a desktop MCP host, an editor)
// sees a parse error rather than a server. The codebase knows this: src/utils/logger.ts writes to
// stderr on purpose, and streamable-http-transport.ts carries a comment warning against exactly
// this mistake. Until now the invariant was documented and enforced by nobody. A comment is not a
// test; the assertion below is.
//
// AND IT IS MEASURED OVER THE WHOLE LIFE OF fd 1, INCLUDING SHUTDOWN. That is a correction, not a
// flourish. This suite used to read `unparsable` while the child was still alive and `stop()` was
// still twenty-odd lines away, which meant the assertion the file exists for was taken at an
// arbitrary mid-session moment. Measured on this box, 3/3 runs: the server writes exactly FOUR
// lines to fd 1 over its entire life, the old read happened after THREE, and the fourth is
// `serverLog('info', 'Received shutdown signal')` from src/server.ts:346 arriving on fd 1 as an MCP
// `notifications/message`. So a quarter of everything the protocol channel ever carried — and the
// entire shutdown path — sat outside the assertion, deterministically, on an idle machine. The
// server is now stopped and BOTH its streams awaited to their end before any of these checks read
// anything, and `streamsEnded` is asserted first so a deadline reddens the suite instead of
// silently certifying a buffer nobody waited for. Cost, measured: SIGTERM to exit in 23-30 ms, with
// stdout's 'end' 0-2 ms ahead of it.
//
// THE CONSEQUENCE, SAID OUT LOUD RATHER THAN DISCOVERED LATER. Any future write to fd 1 on the
// shutdown path that is not framed JSON-RPC now reddens this suite. That is the point of moving the
// read, but it is a widening of what this file gates and the next person should not meet it as a
// mystery.
//
// THE GUARD MATTERS AS MUCH AS THE ASSERTION. "no garbage on stdout" passes trivially against a
// server that logs nothing at all, so this also asserts the boot DID write diagnostics — to
// stderr. The pair is what has teeth: the server must be noisy, and noisy somewhere else.
//
// It binds no port and connects to no broker: TRANSPORT_MODE=stdio starts the stdio transport
// only, and DATA_DIR/PLUGIN_DB_PATH/PLUGINS_ROOT are redirected into a temp directory, so the run
// is hermetic and safe to run concurrently with any other suite.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } = require('@modelcontextprotocol/sdk/types.js');
const { collectStream } = require('./helpers/stream-wait.js');

const REPO = path.resolve(__dirname, '..');
const ENTRY = path.join(REPO, 'dist-ts', 'src', 'main.js');

// Booting the entrypoint bootstraps the builtin plugin set into an empty data directory, which is
// seconds of real work on a loaded machine. Generous, and env-overridable, because a timeout here
// is a false red rather than a finding.
const BOOT_TIMEOUT_MS = Number(process.env.MCPOD_STDIO_BOOT_TIMEOUT_MS || 90000);

// The same read-only probe tool test_conformance_harness.js uses: served by a builtin plugin, so
// its presence proves the plugin set actually reached the wire of the booted process.
const PROBE_TOOL = 'mcp_od_registry_list_plugins';

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

/**
 * A newline-delimited JSON-RPC client over a child's stdio, deliberately hand-rolled.
 *
 * StdioClientTransport from the SDK would speak the protocol for us, but it consumes stdout and
 * would throw an opaque parse error on the first non-JSON byte. Reading the raw stream is what
 * lets the stdout-purity failure name the offending line.
 */
function startServer(dataDir) {
  const env = {
    ...process.env,
    TRANSPORT_MODE: 'stdio',
    DATA_DIR: dataDir,
    PLUGIN_DB_PATH: path.join(dataDir, 'plugin_store.db'),
    PLUGINS_ROOT: path.join(dataDir, 'plugins'),
  };
  // A developer with signature enforcement switched on locally must not get a different answer
  // from this suite than the gate does.
  delete env.REQUIRE_SIGNATURES;
  delete env.PLUGIN_REQUIRE_SIGNED;

  const child = spawn(process.execPath, [ENTRY], {
    // schema.sql is resolved relative to the repo, so the child needs the repo as cwd.
    cwd: REPO,
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });

  // THE END SIGNAL, AND ONLY THE END SIGNAL, IS WHAT THESE TWO ARE FOR ON STDOUT. The incremental
  // parser below stays exactly as it was — it is what lets a stdout-purity failure NAME the
  // offending line, which a collector's flat buffer could not. The collector rides alongside it so
  // `stop()` can await fd 1 actually finishing rather than guessing when it has.
  const stdoutStream = collectStream(child.stdout, { label: "the server's stdout (fd 1)" });
  const stderrStream = collectStream(child.stderr, { label: "the server's stderr" });

  const state = {
    child,
    stdoutLines: [], // every complete line fd 1 emitted, raw
    unparsable: [], // lines that were not JSON at all
    messages: [], // lines that were
    stderr: () => stderrStream.text(),
    // Set by stop(). Every NEGATIVE assertion that reads a buffer asserts on this FIRST, so a
    // stream that never finished reddens the suite instead of being read as "nothing more was
    // written". The positive guard below (:321) deliberately does not: its assertions are
    // length > 0 and /\[SERVER\]/, so an unfinished stream can only make it fail, which is the
    // safe direction. Adding a NEGATIVE assertion beside it would need this precondition.
    streamsEnded: false,
    streamEndError: null,
    exited: null,
  };

  const pending = new Map();
  let buffer = '';

  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim() === '') continue;
      state.stdoutLines.push(line);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        state.unparsable.push(line);
        continue;
      }
      state.messages.push(message);
      if (message.id !== undefined && pending.has(message.id)) {
        const resolve = pending.get(message.id);
        pending.delete(message.id);
        resolve(message);
      }
    }
  });

  child.on('exit', (code, signal) => {
    state.exited = { code, signal };
    for (const resolve of pending.values()) resolve(null);
    pending.clear();
  });

  state.request = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} got no reply within ${BOOT_TIMEOUT_MS}ms`));
      }, BOOT_TIMEOUT_MS);
      pending.set(id, (message) => {
        clearTimeout(timer);
        if (message === null) {
          reject(new Error(`the server exited before answering ${method}`));
          return;
        }
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  state.notify = (method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  state.stop = async () => {
    if (!state.exited) {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 5000);
        child.on('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    // AND THEN WAIT FOR THE PIPES, WHICH 'exit' DOES NOT PROMISE. 'exit' fires when the process is
    // reaped; bytes it wrote can still be unread in the parent. Node's 'close' would cover it, but
    // only if nothing else holds fd 1 open, and the deadline is what keeps a suite that hunts
    // leaked processes from HANGING instead of failing. A test that hangs is worse than one that
    // flakes, so this expires — and a caller that reads a buffer without checking `streamsEnded`
    // gets a red, not a quiet green.
    const ends = await Promise.allSettled([
      stdoutStream.waitForEnd({ timeoutMs: 5000 }),
      stderrStream.waitForEnd({ timeoutMs: 5000 }),
    ]);
    state.streamsEnded = ends.every((outcome) => outcome.status === 'fulfilled');
    state.streamEndError = ends.find((outcome) => outcome.status === 'rejected')?.reason?.message ?? null;
  };

  return state;
}

async function main() {
  assert.ok(fs.existsSync(ENTRY), `${path.relative(REPO, ENTRY)} is missing. Run npm run build:ts first.`);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-stdio-boot-'));
  const server = startServer(dataDir);

  let initialize;
  let toolsList;
  try {
    initialize = await server.request(1, 'initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mcpod-stdio-boot-probe', version: '1.0.0' },
    });
    server.notify('notifications/initialized', {});
    toolsList = await server.request(2, 'tools/list', {});
  } catch (error) {
    console.error(`  FAIL the server did not complete an MCP handshake over stdio: ${error.message}`);
    console.error('  --- child stderr ---');
    console.error(server.stderr().split('\n').slice(-25).join('\n'));
    if (server.unparsable.length) {
      console.error('  --- non-JSON lines seen on stdout ---');
      console.error(server.unparsable.slice(0, 5).join('\n'));
    }
    await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
    console.error('FAIL test_stdio_boot_handshake');
    process.exit(1);
  }

  // STOPPED BEFORE ANYTHING IS READ, AND THAT IS THE POINT. `initialize` and `toolsList` are already
  // in hand, so the three checks that use them are unaffected — but the two that read a BUFFER must
  // not read one that is still filling. See the header: the fourth and last line fd 1 ever carries
  // is written on this path, and the old ordering never saw it.
  await server.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });

  check('initialize is answered, and answered for the request that was sent', () => {
    // Its predecessor accepted any line containing the substring `"result"`, which a log line, a
    // reply to a different id, or an error payload all satisfy. An id match is the difference
    // between "something came back" and "the server answered me".
    assert.equal(initialize.jsonrpc, '2.0', 'the reply must be JSON-RPC 2.0');
    assert.equal(initialize.id, 1, 'the reply must carry the id of the initialize request');
    assert.equal(initialize.error, undefined, `initialize failed: ${JSON.stringify(initialize.error)}`);
    assert.ok(initialize.result, 'initialize returned no result');
  });

  check('the handshake negotiates a protocol version this SDK supports', () => {
    // Pinned to the SDK's own list rather than a date literal: an SDK bump that drops a version is
    // the exact change this should notice, and a hardcoded string would silently keep passing.
    const { protocolVersion, serverInfo, capabilities } = initialize.result ?? {};
    assert.ok(
      SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion),
      `server negotiated ${protocolVersion}, which this SDK does not list as supported`,
    );
    assert.ok(
      serverInfo && typeof serverInfo.name === 'string' && serverInfo.name.length > 0,
      'initialize must identify the server',
    );
    assert.ok(capabilities && capabilities.tools, 'a server serving tools must advertise the tools capability');
  });

  check('the real plugin set reaches the wire of a booted process', () => {
    // In-process suites prove the registry holds these tools. This proves the entrypoint, the
    // transport and the plugin bootstrap all completed inside one child, which is the arrangement
    // an stdio MCP host actually gets.
    const tools = toolsList.result?.tools;
    assert.ok(Array.isArray(tools), 'tools/list must return a tools array');
    assert.ok(tools.length > 1, `tools/list served ${tools.length} tool(s) from a booted server`);
    const names = tools.map((tool) => tool.name);
    assert.ok(names.includes(PROBE_TOOL), `${PROBE_TOOL} is served in-process but not by the booted server`);
  });

  check('stdout carries JSON-RPC and nothing else, over the whole life of fd 1', () => {
    // THE assertion this file exists for. One console.log on the boot path corrupts every stdio
    // client, and nothing else in this repository would notice.
    //
    // THIS PRECONDITION IS NOT CEREMONY. Everything below is a NEGATIVE assertion, and a negative
    // read from a stream that has not finished reports "absent" when it means "not delivered yet" —
    // the stray line this file exists to catch is exactly what would be in flight. So a stream that
    // did not end FAILS here; it does not fall through to a read that would certify silence.
    assert.ok(
      server.streamsEnded,
      `one of the server's streams never finished, so this check observed nothing rather than ` +
        `nothing-wrong (streamsEnded is the AND of the fd 1 and fd 2 waits; the error below names ` +
        `which). This is a ` +
        `deadline, NOT a product defect — the server did not close its streams in time: ${server.streamEndError}`,
    );
    assert.deepEqual(
      server.unparsable,
      [],
      'these lines reached fd 1 and are not JSON — stdout is the protocol channel, so diagnostics ' +
        'must go to stderr via createLogger()',
    );
    const foreign = server.messages.filter((message) => message.jsonrpc !== '2.0');
    assert.deepEqual(
      foreign.map((message) => JSON.stringify(message).slice(0, 120)),
      [],
      'JSON that is not a JSON-RPC 2.0 message still corrupts the stream',
    );
  });

  check('guard: the boot logged its diagnostics, and logged them to stderr', () => {
    // Without this, the assertion above passes against a server that prints nothing anywhere, and
    // the suite would certify silence rather than correct routing. It is also the control for the
    // collector itself: if `collectStream` ever stopped receiving, this is the check that notices
    // the buffers went empty rather than clean.
    const stderr = server.stderr();
    assert.ok(stderr.length > 0, 'the server booted without a single diagnostic line on stderr');
    assert.match(stderr, /\[SERVER\]/, 'expected the runtime startup log on stderr');
  });

  if (failures > 0) {
    console.error(`FAIL test_stdio_boot_handshake (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log(`PASS test_stdio_boot_handshake (${toolsList.result.tools.length} tools listed by a real stdio child)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
