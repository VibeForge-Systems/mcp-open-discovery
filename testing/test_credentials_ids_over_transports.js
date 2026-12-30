'use strict';

// Credential ids that name something every JavaScript object inherits, sent to the real server process
// over HTTP and over stdio. Each is refused as not found, and the server goes on answering: its tool
// list is the same afterwards, and so is the credential stored before.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { collectStream } = require('./helpers/stream-wait.js');

const REPO = path.resolve(__dirname, '..');
const ENTRY = path.join(REPO, 'dist-ts', 'src', 'main.js');
const BOOT_TIMEOUT_MS = 60_000;
const INHERITED = ['__proto__', 'constructor', 'toString'];

function environment(dataDir, transport) {
  const env = {
    ...process.env,
    TRANSPORT_MODE: transport,
    HTTP_HOST: '127.0.0.1',
    HTTP_PORT: '0',
    AMQP_ENABLED: 'false',
    OAUTH_ENABLED: 'false',
    DATA_DIR: dataDir,
    PLUGIN_DB_PATH: path.join(dataDir, 'plugin_store.db'),
    PLUGINS_ROOT: path.join(dataDir, 'plugins'),
  };
  for (const name of ['REQUIRE_SIGNATURES', 'PLUGIN_REQUIRE_SIGNED', 'MCP_CREDS_KEY', 'MCP_CREDS_KEY_PATH']) {
    delete env[name];
  }
  return env;
}

async function overStdio(dataDir) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    cwd: REPO,
    env: environment(dataDir, 'stdio'),
    stderr: 'ignore',
  });
  return { transport, stop: async () => undefined };
}

async function overHttp(dataDir) {
  const child = spawn(process.execPath, [ENTRY], {
    cwd: REPO,
    env: environment(dataDir, 'http'),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const stderr = collectStream(child.stderr, { label: "the server's stderr" });
  const stop = async () => {
    child.kill('SIGTERM');
    const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    await exited;
    clearTimeout(killer);
  };
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  let port;
  while (!port) {
    port = /HTTP transport listening .*"port":(\d+)/.exec(stderr.text())?.[1];
    if (!port && (Date.now() > deadline || child.exitCode !== null)) {
      await stop();
      throw new Error(`the server did not start:\n${stderr.text().slice(-2000)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { transport: new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)), stop };
}

async function exercise(name, connect) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `od-creds-${name}-`));
  const { transport, stop } = await connect(dataDir);
  const client = new Client({ name: 'creds-ids', version: '1.0.0' });
  try {
    await client.connect(transport, { timeout: BOOT_TIMEOUT_MS });
    const call = (tool, input) =>
      client.callTool({ name: `mcp_od_credentials_${tool}`, arguments: { response_format: 'json', ...input } });
    const names = async () => (await client.listTools()).tools.map((tool) => tool.name).sort();

    const before = await names();
    assert.ok(before.includes('mcp_od_credentials_update'), 'the credentials plugin is not being served');
    const added = await call('add', { id: 'kept', type: 'password', username: 'someone', password: 'example-only' });
    assert.notEqual(added.isError, true, JSON.stringify(added.content));

    for (const id of INHERITED) {
      for (const [tool, input] of [
        ['update', { username: 'x', url: 'https://x.invalid', notes: 'x' }],
        ['get', {}],
        ['remove', {}],
      ]) {
        const result = await call(tool, { id, ...input });
        assert.equal(result.isError, true, `${tool} ${id} succeeded`);
        assert.match(result.content[0].text, /not found/, `${tool} ${id}`);
      }
      assert.deepEqual(await names(), before, `the tool list changed after ${id}`);
    }
    const kept = await call('get', { id: 'kept' });
    assert.equal(JSON.parse(kept.content[0].text).username, 'someone', 'the stored credential was touched');
    console.log(`  ok over ${name}: ids that name something inherited are not found, and the server goes on`);
  } finally {
    await client.close().catch(() => undefined);
    await stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main() {
  // At the same time: each has a process, a data directory and a port of its own.
  const results = await Promise.allSettled([exercise('stdio', overStdio), exercise('http', overHttp)]);
  const failed = results.filter((result) => result.status === 'rejected');
  for (const { reason } of failed) console.error(`  FAIL ${reason.stack}`);
  if (failed.length) {
    console.error('FAIL test_credentials_ids_over_transports');
    process.exit(1);
  }
  console.log('PASS test_credentials_ids_over_transports');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
