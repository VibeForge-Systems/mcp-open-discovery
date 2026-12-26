'use strict';

// Every audit actor names the caller, and a key revocation records who made it.
//
// THE GAP (OD-ALIGN-35). Every lifecycle write the registry and marketplace tools made was audited
// under a constant — 'agent' for install, activate, deactivate, update, capability gates and
// uninstall; 'operator' for add_signing_key and for a SECOND uninstall entry deletePlugin wrote — and
// a key revocation recorded no actor at all. So the audit log could say what happened and never who.
//
// Identity now reaches handlers as extra.authInfo (#130, token redacted). actorFrom(extra) turns it
// into the stored actor, and trusted_signing_keys gains revoked_by, written by both revoke paths:
// the MCP tool from the caller, the host script from its OS account.
//
// The central checks run over the REAL HTTP transport and OAuth middleware, against a local RFC 7662
// introspection stub, with the built registry-tools and marketplace plugins registered the way the
// loader registers them. The lifecycle calls go to a recording plugin manager; the trust-store calls
// go to the real plugin database. Throwaway files under the system temp dir; no network.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-actor-'));
const DB_PATH = path.join(dataDir, 'plugin_store.db');
process.env.DATA_DIR = dataDir;
process.env.PLUGIN_DB_PATH = DB_PATH;
process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR = 'true';
delete process.env.OAUTH_ALLOW_DEV_TOKENS;

// A database from before revoked_by existed, holding a key already revoked then. Created BEFORE the
// plugin database module opens it, so the first open is the upgrade.
const Database = require('better-sqlite3');
{
  const legacy = new Database(DB_PATH);
  legacy.exec(`
    CREATE TABLE trusted_signing_keys (
      id TEXT PRIMARY KEY, key_type TEXT NOT NULL, algorithm TEXT NOT NULL DEFAULT 'Ed25519',
      public_key_pem TEXT NOT NULL, owner TEXT, enterprise_id TEXT, added_at TEXT NOT NULL,
      added_by TEXT, is_active INTEGER NOT NULL DEFAULT 1, revoked_at TEXT, revoke_reason TEXT
    );
    INSERT INTO trusted_signing_keys (id, key_type, public_key_pem, added_at, is_active, revoked_at, revoke_reason)
    VALUES ('legacy-revoked', 'enterprise', 'PEM', '2026-01-01T00:00:00Z', 0, '2026-02-01T00:00:00Z', 'old reason');
  `);
  legacy.close();
}

const pluginDb = require(path.join(REPO, 'dist-ts', 'src', 'plugins', 'db', 'plugin-db.js'));
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { startConfiguredTransports, stopConfiguredTransports } = require(
  path.join(REPO, 'dist-ts', 'src', 'transports', 'core', 'transport-manager.js'),
);
const { createOauthMiddlewareFactory, createProtectedResourceMetadataHandler } = require(
  path.join(REPO, 'dist-ts', 'src', 'runtime', 'oauth.js'),
);
const { boundPort, listenEphemeral } = require('./helpers/ephemeral');

const REGISTRY = path.join(REPO, 'plugins', 'src', 'registry-tools', 'dist');
const MARKETPLACE = path.join(REPO, 'plugins', 'src', 'marketplace', 'dist');

const BEARER = 'audit_actor_token_abcdefghij_0123456789';
const SUB = 'user-42';

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

/** Records the options every lifecycle call was given; the actor is what is under test. */
function recordingPluginManager() {
  const calls = [];
  const record =
    (method, result = {}) =>
    async (...args) => {
      calls.push({ method, options: args[args.length - 1] });
      return result;
    };
  return {
    calls,
    install: record('install', { pluginId: 'x@1.0.0' }),
    activate: record('activate'),
    deactivate: record('deactivate'),
    update: record('update'),
    uninstall: record('uninstall', { uninstalled: true }),
    setCapabilityEnabled: record('setCapabilityEnabled', {
      pluginId: 'x@1.0.0',
      registrationsGated: 1,
      gateFailures: [],
      disabled: { tools: [], resources: [], prompts: [] },
    }),
  };
}

async function startIntrospectionStub() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const token = new URLSearchParams(body).get('token');
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify(
          token === BEARER
            ? { active: true, sub: SUB, client_id: 'claude-ai', scope: 'mcp:read mcp:tools', exp: 4102444800 }
            : { active: false },
        ),
      );
    });
  });
  return { server, port: await listenEphemeral(server) };
}

/** The two builtins as the loader registers them, over a real HTTP transport. */
async function startServer(oauth, manager) {
  const config = {
    nodeEnv: 'test',
    transportModes: ['http'],
    port: 0,
    host: '127.0.0.1',
    pluginsRoot: './plugins',
    dataDir,
    logLevel: 'error',
    oauth,
  };
  const services = { pluginManager: manager, pluginDb };
  const create = async () => {
    const server = new McpServer({ name: 'audit-actor-test', version: '1.0.0' });
    await require(path.join(REGISTRY, 'index.js')).createPlugin(server, services);
    await require(path.join(MARKETPLACE, 'index.js')).createPlugin(server, services);
    return server;
  };
  const { managed } = await startConfiguredTransports({ create }, config, {
    oauthMiddleware: createOauthMiddlewareFactory(oauth),
    protectedResourceMetadataHandler: createProtectedResourceMetadataHandler(oauth),
  });
  const port = boundPort(managed);
  if (oauth.enabled) oauth.resourceServerUri = `http://127.0.0.1:${port}`;
  return { managed, port };
}

/** One tools/call; returns the tool result. The transport may answer as SSE frames or plain JSON. */
function callTool(port, name, args, bearer) {
  const payload = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}: ${body}`));
          const frames = body
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice('data:'.length).trim());
          const message = JSON.parse(frames.length ? frames[frames.length - 1] : body);
          if (message.error) return reject(new Error(JSON.stringify(message.error)));
          if (message.result.isError) return reject(new Error(message.result.content?.[0]?.text));
          resolve(message.result);
        });
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(payload));
  });
}

function publicKeyPem() {
  return crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
}

function trustKey(id) {
  pluginDb.insertTrustedKey({
    id,
    key_type: 'enterprise',
    algorithm: 'Ed25519',
    public_key_pem: publicKeyPem(),
    owner: null,
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'fixture',
  });
}

async function testActorFrom() {
  const copies = [REGISTRY, MARKETPLACE].map((dir) => require(path.join(dir, 'caller.js')).actorFrom);
  const cases = [
    [{ authInfo: { clientId: 'claude-ai', extra: { sub: SUB } } }, `oauth:${SUB}`],
    [{ authInfo: { clientId: 'svc', extra: {} } }, 'oauth-client:svc'],
    [{ authInfo: { clientId: '', extra: { sub: '  ' } } }, 'oauth:unidentified'],
    [{ requestInfo: { headers: {} } }, 'unauthenticated'],
    [undefined, 'unknown'],
    [{ authInfo: { clientId: 'c', extra: { sub: 'evil\u001b[2Jname' } } }, 'oauth:evil�[2Jname'],
    [{ authInfo: { clientId: 'c', extra: { sub: 'u'.repeat(500) } } }, `oauth:${'u'.repeat(128)}…`],
  ];
  await check('actorFrom names the caller, and says when it cannot (both vendored copies)', () => {
    for (const actorFrom of copies) {
      for (const [extra, expected] of cases) {
        assert.equal(actorFrom(extra), expected, `for ${JSON.stringify(extra)}`);
      }
    }
  });
}

async function testUpgrade() {
  await check('an existing database gains revoked_by, and a key revoked before it reads as not recorded', () => {
    const columns = pluginDb.getDb().prepare('PRAGMA table_info(trusted_signing_keys)').all();
    assert.ok(
      columns.some((column) => column.name === 'revoked_by'),
      'revoked_by was not added',
    );
    const legacy = pluginDb.getTrustedKeyRecord('legacy-revoked');
    assert.equal(legacy.revoke_reason, 'old reason');
    assert.equal(legacy.revoked_by, null);
  });
}

async function testOverHttp(stubPort) {
  const manager = recordingPluginManager();
  const secured = await startServer(
    {
      enabled: true,
      realm: 'audit-actor-realm',
      protectedEndpoints: ['/mcp'],
      supportedScopes: ['mcp:read', 'mcp:tools'],
      authorizationServer: null,
      introspectionEndpoint: `http://127.0.0.1:${stubPort}/introspect`,
      clientId: 'resource-server',
      clientSecret: 'resource-server-secret',
      resourceServerUri: 'http://127.0.0.1',
      tokenCacheTtl: 300,
      requireHttps: false,
    },
    manager,
  );
  const open = await startServer({ enabled: false, protectedEndpoints: [], supportedScopes: [] }, manager);
  try {
    const lifecycle = [
      ['mcp_od_registry_install', { source: '/srv/p.zip' }, 'install'],
      ['mcp_od_registry_activate', { plugin_id: 'x@1.0.0' }, 'activate'],
      ['mcp_od_registry_deactivate', { plugin_id: 'x@1.0.0' }, 'deactivate'],
      ['mcp_od_registry_update', { plugin_name: 'x', source: '/srv/p.zip' }, 'update'],
      ['mcp_od_registry_disable_capability', { plugin_id: 'x@1.0.0', kind: 'tool', name: 't' }, 'setCapabilityEnabled'],
      ['mcp_od_registry_enable_capability', { plugin_id: 'x@1.0.0', kind: 'tool', name: 't' }, 'setCapabilityEnabled'],
      ['mcp_od_store_install', { filePath: '/srv/p.zip' }, 'install'],
      ['mcp_od_store_remove', { pluginId: 'x@1.0.0' }, 'uninstall'],
    ];
    for (const [tool, args, method] of lifecycle) {
      manager.calls.length = 0;
      await callTool(secured.port, tool, args, BEARER);
      await check(`${tool} records the OAuth caller as its actor`, () => {
        assert.equal(manager.calls.length, 1, `${method} was called ${manager.calls.length} times`);
        assert.equal(manager.calls[0].method, method);
        assert.equal(manager.calls[0].options.actor, `oauth:${SUB}`);
      });
    }

    manager.calls.length = 0;
    await callTool(open.port, 'mcp_od_registry_deactivate', { plugin_id: 'x@1.0.0' });
    await check('CONTROL: with OAuth off the same call says unauthenticated, not a made-up caller', () => {
      assert.equal(manager.calls[0].options.actor, 'unauthenticated');
    });

    await callTool(
      secured.port,
      'mcp_od_registry_add_signing_key',
      { key_id: 'added-over-mcp', key_type: 'enterprise', owner: 'ops', public_key_pem: publicKeyPem() },
      BEARER,
    );
    await check('a key added over MCP records the caller as added_by (was the constant "operator")', () => {
      assert.equal(pluginDb.getTrustedKeyRecord('added-over-mcp').added_by, `oauth:${SUB}`);
    });

    trustKey('revoked-over-mcp');
    const revoked = await callTool(
      secured.port,
      'mcp_od_registry_revoke_signing_key',
      { key_id: 'revoked-over-mcp', reason: 'rotated' },
      BEARER,
    );
    await check('a revocation over MCP records the caller as revoked_by, and says so', () => {
      assert.equal(pluginDb.getTrustedKeyRecord('revoked-over-mcp').revoked_by, `oauth:${SUB}`);
      assert.equal(revoked.structuredContent.revoked_by, `oauth:${SUB}`);
    });

    await check('a second revocation reports who made the first', async () => {
      await assert.rejects(
        callTool(
          secured.port,
          'mcp_od_registry_revoke_signing_key',
          { key_id: 'revoked-over-mcp', reason: 'again' },
          BEARER,
        ),
        new RegExp(`by "oauth:${SUB}"`),
      );
    });
  } finally {
    await stopConfiguredTransports(secured.managed);
    await stopConfiguredTransports(open.managed);
  }
}

async function testWithoutRequestContext() {
  // A sandbox-routed plugin is called with its arguments only. It must not claim an identity.
  const tools = new Map();
  const manager = recordingPluginManager();
  await require(path.join(REGISTRY, 'index.js')).createPlugin(
    { registerTool: (name, _config, handler) => tools.set(name, handler) },
    { pluginManager: manager, pluginDb },
  );
  await tools.get('mcp_od_registry_activate')({ plugin_id: 'x@1.0.0' });
  await check('a handler given no request context records "unknown", not "unauthenticated"', () => {
    assert.equal(manager.calls[0].options.actor, 'unknown');
  });
}

async function testHostScript() {
  trustKey('revoked-on-host');
  const run = spawnSync(
    process.execPath,
    [path.join(REPO, 'scripts', 'revoke-signing-key.js'), 'revoked-on-host', 'leaked'],
    { env: { ...process.env, DATA_DIR: dataDir, PLUGIN_DB_PATH: DB_PATH }, encoding: 'utf8' },
  );
  await check('the host script records its OS account as revoked_by, and prints it', () => {
    assert.equal(run.status, 0, run.stderr);
    const expected = `host-script:${os.userInfo().username}`;
    assert.equal(pluginDb.getTrustedKeyRecord('revoked-on-host').revoked_by, expected);
    assert.ok(run.stdout.includes(JSON.stringify(expected)), run.stdout);
  });

  await check('the database refuses a revoked_by with control characters, whoever passes it', () => {
    trustKey('refused-revoker');
    assert.throws(() => pluginDb.revokeTrustedKey('refused-revoker', 'r', 'evil\u001b[2J'), /control characters/);
    assert.equal(pluginDb.getTrustedKeyRecord('refused-revoker').is_active, 1, 'the key was revoked anyway');
  });
}

async function main() {
  console.log('test_audit_actor_identity');
  const stub = await startIntrospectionStub();
  try {
    await testActorFrom();
    await testUpgrade();
    await testOverHttp(stub.port);
    await testWithoutRequestContext();
    await testHostScript();
  } finally {
    await new Promise((resolve) => stub.server.close(() => resolve()));
    pluginDb.closeDb();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.error(`FAIL test_audit_actor_identity (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_audit_actor_identity');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
