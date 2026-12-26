'use strict';

// Stand-ins for the external programs that nmap, snmp and net-utils run. Each is a real executable
// in a temporary directory at the front of PATH, so a test sees the argument list and environment a
// real program would get. Every call is written to one log, a JSON line per call.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * `programs` maps a name to the source of a function `(args, env) => void`. It runs in its own
 * process and may use `fs`, `process` and `print`.
 */
function installFakePrograms(programs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-fake-programs-'));
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(log, '');
  for (const [name, run] of Object.entries(programs)) {
    const source = [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      'const print = (text) => fs.writeSync(1, text);',
      'const args = process.argv.slice(2);',
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ name: ${JSON.stringify(name)}, pid: process.pid, args, env: process.env }) + '\\n');`,
      `(${run.toString()})(args, process.env);`,
    ].join('\n');
    fs.writeFileSync(path.join(dir, name), source, { mode: 0o755 });
  }
  const realPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${realPath}`;
  return {
    dir,
    calls: (name) =>
      fs
        .readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((call) => name === undefined || call.name === name),
    reset: () => fs.writeFileSync(log, ''),
    restore: () => {
      process.env.PATH = realPath;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Whether a process still exists. */
function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Runs named checks one after the other and exits with 1 when any failed. */
async function runChecks(suite, checks) {
  let failures = 0;
  for (const [label, check] of checks) {
    try {
      await check();
      console.log(`  ok ${label}`);
    } catch (error) {
      failures += 1;
      console.error(`  FAIL ${label}: ${error.message}`);
    }
  }
  if (failures > 0) {
    console.error(`FAIL ${suite} (${failures} check(s) failed)`);
    process.exitCode = 1;
  } else {
    console.log(`PASS ${suite}`);
  }
}

/** Calls a registered tool the way the server does: through its schema, then its handler. */
async function callTool(plugin, name, input, extra) {
  const tool = plugin.findTool(name);
  if (!tool) throw new Error(`${name} is not registered`);
  const parsed = tool.inputSchema.safeParse({ response_format: 'json', ...input });
  if (!parsed.success) {
    return { refused: parsed.error.issues.map((issue) => issue.message).join('; ') };
  }
  let response;
  try {
    response = await tool.handler(parsed.data, extra);
  } catch (error) {
    return { refused: error.message };
  }
  return response.isError ? { refused: response.content[0].text } : { data: response.structuredContent, response };
}

module.exports = { installFakePrograms, isRunning, runChecks, callTool };
