'use strict';

// CLAIMS FROM A SERVER THE CALLER NAMED, THROUGH THE REAL SERVER PROCESS.
//
// mcp_od_zabbix_host_discover can be pointed at any Zabbix server by a caller who has a login for it.
// Its answers become claims only when CLAIMS_ALLOW_CALLER_SOURCES is on, and then each claim carries
// the origin it came from, in the staged batch and in the export. Claims from the configured server
// carry nothing extra. The same runs send a configured header, and look for it in everything the
// server wrote.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const { startHttp } = require('./helpers/http_fixture.js');

const REPO = path.resolve(__dirname, '..');
const DIST = path.join(REPO, 'dist-ts');
const { validateClaimBatch } = require(path.join(DIST, 'src', 'discovery-claims', 'validate.js'));
const { resolveZabbixConfig } = require(path.join(DIST, 'plugins', 'src', 'zabbix', 'src', 'client.js'));

const TOOL = 'mcp_od_zabbix_host_discover';
const HEADER = 'example-header-value-0000';
const LOGIN = { username: 'example-user', password: 'example-password' };

function startZabbix(host) {
  return startHttp((res, hit) => {
    const { method, id } = JSON.parse(hit.body);
    const lists = { hostgroups: [], parentTemplates: [], interfaces: [], tags: [] };
    const results = { 'apiinfo.version': '6.4.21', 'user.login': 'session' };
    const result = results[method] ?? [{ ...lists, hostid: '10', host, name: host, status: '0' }];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', result, id }));
  });
}

function attributesOf(record) {
  return Object.fromEntries(record.attributes.map(({ key, value }) => [key, Object.values(value)[0]]));
}

async function withServer(env, fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-claim-sources-'));
  const base = { ...process.env };
  for (const name of Object.keys(base)) if (/^(CLAIMS|ZABBIX|MCP_CREDS|OAUTH)_/.test(name)) delete base[name];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(DIST, 'src', 'main.js')],
    cwd: REPO,
    env: {
      ...base,
      TRANSPORT_MODE: 'stdio',
      AMQP_ENABLED: 'false',
      DATA_DIR: dataDir,
      PLUGIN_DB_PATH: path.join(dataDir, 'plugin_store.db'),
      PLUGINS_ROOT: path.join(dataDir, 'plugins'),
      LOG_LEVEL: 'debug',
      ...env,
    },
    stderr: 'pipe',
  });
  let log = '';
  transport.stderr.on('data', (chunk) => (log += chunk));
  const client = new Client({ name: 'claim-sources', version: '1.0.0' });
  const answers = [];
  try {
    await client.connect(transport, { timeout: 60_000 });
    await fn(async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: { response_format: 'json', ...args } });
      answers.push(JSON.stringify(result));
      return result;
    });
  } finally {
    await client.close().catch(() => undefined);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  assert.ok(log.length > 0, 'the server wrote no log to look in');
  for (const text of [log, ...answers]) assert.ok(!text.includes(HEADER), 'the header value was written out');
}

async function run(allowed) {
  const configured = await startZabbix('configured.example.com');
  const other = await startZabbix('other.example.com');
  const collector = await startHttp((res) =>
    // It quotes the credential back, as a collector may.
    res.writeHead(200).end(JSON.stringify({ partialSuccess: { errorMessage: `warning for ${HEADER}` } })),
  );
  try {
    await withServer(
      {
        ZABBIX_BASE_URL: configured.url,
        ZABBIX_USERNAME: LOGIN.username,
        ZABBIX_PASSWORD: LOGIN.password,
        CLAIMS_ENABLED: 'true',
        CLAIMS_OTLP_ENDPOINT: collector.url,
        CLAIMS_OTLP_HEADERS: `authorization=Bearer%20${HEADER}`,
        ...(allowed ? { CLAIMS_ALLOW_CALLER_SOURCES: 'true' } : {}),
      },
      async (call) => {
        // The configured server, not named and named in another spelling with another login.
        await call(TOOL);
        await call(TOOL, { baseUrl: `${configured.url}/`, ...LOGIN });
        const fromOther = await call(TOOL, { baseUrl: other.url, ...LOGIN });
        assert.notEqual(fromOther.isError, true, JSON.stringify(fromOther.content));
        assert.match(
          JSON.stringify(fromOther.structuredContent),
          /other\.example\.com/,
          'the result itself is missing',
        );
        assert.equal(fromOther._meta !== undefined, allowed);

        const pending = await call('mcp_od_claims_pending', { batch_id: 'default' });
        const { claims, dropped } = pending.structuredContent;
        const named = claims.filter((claim) => claim.source);
        const about = (host) => (claim) => claim.subject.some((key) => key.value === host);
        assert.equal(dropped, 0);
        assert.ok(claims.filter(about('configured.example.com')).length >= 2);
        assert.ok(claims.filter(about('configured.example.com')).every((claim) => !('source' in claim)));
        assert.deepEqual(named, claims.filter(about('other.example.com')));
        assert.equal(named.length > 0, allowed);
        for (const claim of named) assert.deepEqual(claim.source, { origin: other.url, configured: false });
        assert.ok(claims.every((claim) => /^zabbix@/.test(claim.producer) && claim.caller === 'unauthenticated'));

        const sent = await call('mcp_od_claims_assert');
        assert.notEqual(sent.isError, true, JSON.stringify(sent.content));
        assert.match(sent.structuredContent.message, /warning for \*\*\*/);
        assert.equal(collector.hits[0].headers.authorization, `Bearer ${HEADER}`);
        const records = JSON.parse(collector.hits[0].body).resourceLogs.flatMap((logs) => logs.scopeLogs[0].logRecords);
        const marked = records.map(attributesOf).filter((attributes) => 'claim.source.configured' in attributes);
        assert.equal(records.length, claims.length);
        assert.equal(marked.length, named.length);
        for (const attributes of marked) {
          assert.equal(attributes['claim.source.configured'], false);
          assert.equal(attributes['claim.source.origin'], other.url);
        }
        // Who called is for the reviewer of the batch, and stays here.
        assert.ok(!collector.hits[0].body.includes('unauthenticated'));
      },
    );
  } finally {
    await Promise.all([configured, other, collector].map((server) => server.close()));
  }
  console.log(
    `  ok CLAIMS_ALLOW_CALLER_SOURCES ${allowed ? 'on: marked claims' : 'unset: no claims'} from the named server`,
  );
}

function theHostChecksToo() {
  // A plugin that ignores the setting is held to it by the server.
  const now = new Date().toISOString();
  const claim = {
    claim_id: 'x',
    type: 'observed',
    subject: [{ name: 'host.name', value: 'other.example.com' }],
    predicate: 'present',
    value: true,
    asserter: TOOL,
    asserter_class: 'scanned',
    asserted_at: now,
    valid_from: now,
    confidence: 0.9,
    evidence_ref: 'x',
    status: 'provisional',
    source: { origin: 'https://other.example.com', configured: false },
  };
  const verdict = (source, context) => validateClaimBatch({ v: 1, claims: [{ ...claim, source }] }, TOOL, context);
  const refused = verdict(claim.source, {});
  assert.equal(refused.batch.claims.length, 0);
  assert.match(refused.rejections[0].reason, /CLAIMS_ALLOW_CALLER_SOURCES is off/);
  assert.equal(verdict(claim.source, { allowCallerSources: true }).batch.claims.length, 1);
  // It cannot say that a source is configured, or put a login in the origin.
  for (const source of [
    { origin: 'https://other.example.com', configured: true },
    { origin: 'https://user:secret@other.example.com', configured: false },
    { origin: 'https://other.example.com/path', configured: false },
  ]) {
    assert.equal(verdict(source, { allowCallerSources: true }).batch.claims.length, 0, JSON.stringify(source));
  }
  console.log('  ok the server refuses such a claim from a plugin that sends it anyway');
}

function whichServersAreTheConfiguredOne() {
  const saved = process.env.ZABBIX_BASE_URL;
  const chosen = (env, baseUrl) => {
    if (env === undefined) delete process.env.ZABBIX_BASE_URL;
    else process.env.ZABBIX_BASE_URL = env;
    return resolveZabbixConfig({ ...LOGIN, ...(baseUrl ? { baseUrl } : {}) }).callerChosen;
  };
  try {
    assert.equal(chosen('https://zabbix.example.com/zabbix'), false);
    assert.equal(chosen('https://zabbix.example.com/zabbix', 'HTTPS://Zabbix.Example.com:443/zabbix/'), false);
    assert.equal(chosen('https://zabbix.example.com/zabbix', 'https://zabbix.example.com/other'), true);
    assert.equal(chosen('https://zabbix.example.com/zabbix', 'http://zabbix.example.com/zabbix'), true);
    assert.equal(chosen(undefined, 'http://localhost:8080'), false);
    assert.equal(chosen(undefined, 'http://localhost:8081'), true);
    assert.equal(chosen('not a url', 'https://zabbix.example.com'), true);
  } finally {
    if (saved === undefined) delete process.env.ZABBIX_BASE_URL;
    else process.env.ZABBIX_BASE_URL = saved;
  }
  console.log('  ok the configured server is recognised in any spelling, and no other address is');
}

async function main() {
  whichServersAreTheConfiguredOne();
  theHostChecksToo();
  await Promise.all([run(false), run(true)]);
  console.log('PASS test_discovery_claims_sources');
}

main().catch((error) => {
  console.error(error);
  console.error('FAIL test_discovery_claims_sources');
  process.exit(1);
});
