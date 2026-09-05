const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

async function ensureDir(dirPath) {
  await fsp.mkdir(dirPath, { recursive: true });
}

async function writeFile(filePath, content) {
  await ensureDir(path.dirname(filePath));
  await fsp.writeFile(filePath, content, 'utf8');
}

function computeDistHash(distDir) {
  const files = [];

  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        files.push(path.relative(distDir, fullPath).replace(/\\/g, '/'));
      }
    }
  })(distDir);

  files.sort();
  const hash = crypto.createHash('sha256');
  for (const relPath of files) {
    hash.update(relPath);
    hash.update('\n');
    hash.update(fs.readFileSync(path.join(distDir, relPath)));
  }
  return `sha256:${hash.digest('hex')}`;
}

// FIXTURE SIGNING. A local-path install is signature-checked UNCONDITIONALLY now
// (src/plugins/plugin-manager.ts, pinned by testing/test_local_install_requires_signature.js), so
// a third-party fixture has to be signed exactly as a real third-party plugin would be. That is
// the only correct fix available: no environment variable re-opens the local path any more, and
// marking a fixture builtin would change the dist-hash check, the root resolution and the tier
// decision — silently moving the goalposts of what this suite tests.
//
// ONE EPHEMERAL KEYPAIR PER RUN, never a committed private key: nothing in this public repository
// should carry key material, and a per-run key also keeps two suites from sharing trust.
const FIXTURE_KEY_ID = 'typed-policy-fixture-key';
const fixtureKeys = crypto.generateKeyPairSync('ed25519');
const FIXTURE_PUBLIC_KEY_PEM = fixtureKeys.publicKey.export({ type: 'spki', format: 'pem' });

function signatureFor(distHash) {
  return [
    {
      alg: 'Ed25519',
      keyId: FIXTURE_KEY_ID,
      signature: crypto.sign(null, Buffer.from(distHash, 'utf8'), fixtureKeys.privateKey).toString('base64'),
    },
  ];
}

function trustFixtureKey(pluginDb) {
  pluginDb.insertTrustedKey({
    id: FIXTURE_KEY_ID,
    key_type: 'enterprise',
    algorithm: 'Ed25519',
    public_key_pem: FIXTURE_PUBLIC_KEY_PEM,
    owner: 'test fixtures',
    enterprise_id: null,
    added_at: new Date().toISOString(),
    added_by: 'test',
  });
}

// `signed` defaults ON. A case that wants an UNSIGNED bundle passes `signed: false` and is
// opting into a refusal — see 'required signatures reject unsigned install' below.
async function createSpecPlugin(rootDir, { name, entryCode, manifestExtras = {}, signed = true }) {
  const distDir = path.join(rootDir, 'dist');
  const entryPath = path.join(distDir, 'index.js');
  await writeFile(entryPath, entryCode);
  const distHash = computeDistHash(distDir);
  const manifest = {
    manifestVersion: '2',
    name,
    version: '1.0.0',
    entry: 'dist/index.js',
    dist: { hash: distHash },
    ...(signed ? { signatures: signatureFor(distHash) } : {}),
    ...manifestExtras,
  };
  await writeFile(path.join(rootDir, 'mcp-plugin.json'), JSON.stringify(manifest, null, 2));
}

function captureEnv(keys) {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot) {
  for (const [key, value] of Object.entries(snapshot)) {
    if (typeof value === 'undefined') {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

async function main() {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'mcpod-typed-policy-'));
  const envKeys = [
    'DATA_DIR',
    'PLUGIN_DB_PATH',
    'PLUGINS_ROOT',
    'STRICT_CAPABILITIES',
    'PLUGIN_STRICT_CAPABILITIES',
    'SANDBOX_AVAILABLE',
    'PLUGIN_ALLOW_NATIVE',
    'PLUGIN_ALLOW_RUNTIME_DEPS',
    'STRICT_INTEGRITY',
    'REQUIRE_SIGNATURES',
    'PLUGIN_REQUIRE_SIGNED',
  ];
  const originalEnv = captureEnv(envKeys);

  const dataDir = path.join(tempRoot, 'data');
  const pluginsRoot = path.join(tempRoot, 'plugins');
  const casesRoot = path.join(tempRoot, 'cases');

  process.env.DATA_DIR = dataDir;
  process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
  process.env.PLUGINS_ROOT = pluginsRoot;
  delete process.env.STRICT_CAPABILITIES;
  delete process.env.PLUGIN_STRICT_CAPABILITIES;
  delete process.env.SANDBOX_AVAILABLE;
  delete process.env.PLUGIN_ALLOW_NATIVE;
  delete process.env.PLUGIN_ALLOW_RUNTIME_DEPS;
  delete process.env.STRICT_INTEGRITY;
  delete process.env.REQUIRE_SIGNATURES;
  delete process.env.PLUGIN_REQUIRE_SIGNED;

  await ensureDir(dataDir);
  await ensureDir(pluginsRoot);
  await ensureDir(casesRoot);

  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const pluginManager = require('../dist-ts/src/plugins/plugin-manager');
  const pluginDb = require('../dist-ts/src/plugins/db/plugin-db');
  trustFixtureKey(pluginDb);
  const server = new McpServer(
    { name: 'typed-policy-suite', version: '0.0.0' },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
        prompts: { listChanged: true },
      },
    },
  );

  pluginManager.setMcpServer(server);

  const failures = [];

  async function runCase(name, executor) {
    try {
      await executor();
      console.log(`PASS: ${name}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ name, message });
      console.error(`FAIL: ${name} :: ${message}`);
    }
  }

  async function installCasePlugin(caseName, config) {
    const pluginRoot = path.join(casesRoot, caseName);
    await createSpecPlugin(pluginRoot, config);
    return pluginManager.install(pluginRoot, { actor: 'typed_policy_suite' });
  }

  async function cleanupPlugin(pluginId) {
    if (!pluginId) {
      return;
    }
    try {
      await pluginManager.deactivate(pluginId, { actor: 'typed_policy_suite' });
    } catch {}
    try {
      await pluginManager.uninstall(pluginId, { actor: 'typed_policy_suite' });
    } catch {}
  }

  // The inputSchema is an EMPTY ZOD RAW SHAPE, the one no-parameters spelling
  // both SDK majors accept. It used to be a JSON Schema object
  // ({ type: 'object', properties: {} }), which SDK 1.26 tolerated by silently
  // registering the tool with no schema at all — and SDK 1.30 rejects at
  // registerTool with 'inputSchema must be a Zod schema or raw shape'. Real
  // plugins all pass zod raw shapes; a fixture claiming to be VALID must too.
  const validToolRegistration = (toolName) => `module.exports.createPlugin = async (server) => {
  server.registerTool('${toolName}', {
    description: 'Typed policy test tool',
    inputSchema: {}
  }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
};`;

  await runCase('valid typed plugin activates', async () => {
    let pluginId;
    try {
      const installed = await installCasePlugin('valid-typed-plugin', {
        name: 'valid-typed-plugin',
        entryCode: validToolRegistration('valid_tool'),
        manifestExtras: { capabilities: { tools: ['valid_tool'] } },
      });
      pluginId = installed.pluginId;
      const activated = await pluginManager.activate(pluginId, { actor: 'typed_policy_suite' });
      if (!activated.activated) {
        throw new Error('Expected valid typed plugin to activate successfully');
      }
    } finally {
      await cleanupPlugin(pluginId);
    }
  });

  await runCase('strict capabilities rejects mismatch', async () => {
    process.env.STRICT_CAPABILITIES = 'true';
    let pluginId;
    try {
      const installed = await installCasePlugin('strict-capability-mismatch', {
        name: 'strict-capability-mismatch',
        entryCode: validToolRegistration('other_tool'),
        manifestExtras: { capabilities: { tools: ['declared_tool'] } },
      });
      pluginId = installed.pluginId;
      try {
        await pluginManager.activate(pluginId, { actor: 'typed_policy_suite' });
        throw new Error('Expected capability mismatch to fail activation');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/Capability mismatch/i.test(message)) {
          throw error;
        }
      }
    } finally {
      delete process.env.STRICT_CAPABILITIES;
      await cleanupPlugin(pluginId);
    }
  });

  await runCase('sandbox-required rejects unavailable sandbox', async () => {
    delete process.env.SANDBOX_AVAILABLE;
    let pluginId;
    try {
      const installed = await installCasePlugin('sandbox-required-no', {
        name: 'sandbox-required-no',
        entryCode: validToolRegistration('sandbox_tool'),
        manifestExtras: {
          capabilities: { tools: ['sandbox_tool'] },
          dependenciesPolicy: 'sandbox-required',
        },
      });
      pluginId = installed.pluginId;
      try {
        await pluginManager.activate(pluginId, { actor: 'typed_policy_suite' });
        throw new Error('Expected sandbox-required plugin to fail activation');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/sandbox-required|SANDBOX_AVAILABLE/i.test(message)) {
          throw error;
        }
      }
    } finally {
      await cleanupPlugin(pluginId);
    }
  });

  await runCase('native addon gate rejects .node require', async () => {
    delete process.env.PLUGIN_ALLOW_NATIVE;
    let pluginId;
    try {
      const installed = await installCasePlugin('native-addon-denied', {
        name: 'native-addon-denied',
        entryCode: `module.exports.createPlugin = async () => { require('addon.node'); };`,
      });
      pluginId = installed.pluginId;
      try {
        await pluginManager.activate(pluginId, { actor: 'typed_policy_suite' });
        throw new Error('Expected native addon require to fail activation');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/native addon|PLUGIN_ALLOW_NATIVE/i.test(message)) {
          throw error;
        }
      }
    } finally {
      await cleanupPlugin(pluginId);
    }
  });

  // A SUBMODULE OF A RESTRICTED MODULE IS THAT MODULE. fs/promises is fs.
  //
  // Both the static scan and the runtime guard compared the RAW specifier against a list of BARE
  // names, so require('fs/promises') matched neither — and because Module.builtinModules DOES
  // contain 'fs/promises', it then sailed through the external-dependency gate as a core module.
  // A plugin declaring NO fs permission got unrestricted filesystem access, on a server whose data
  // directory holds the encrypted credential store.
  //
  // Driven through a real install+activate so both layers are exercised: whichever one catches it
  // first, the plugin must not run.
  for (const specifier of ['fs/promises', 'node:fs', 'node:fs/promises']) {
    await runCase(`restricted-module gate rejects require('${specifier}')`, async () => {
      delete process.env.PLUGIN_ALLOW_NATIVE;
      // Deliberately the PERMISSIVE settings: this must be refused on the permission model alone,
      // not incidentally by the external-dependency gate.
      process.env.PLUGIN_ALLOW_RUNTIME_DEPS = 'true';
      let pluginId;
      try {
        const installed = await installCasePlugin(`restricted-submodule-${specifier.replace(/[^a-z]/gi, '-')}`, {
          name: `restricted-submodule-${specifier.replace(/[^a-z]/gi, '-')}`,
          entryCode: `module.exports.createPlugin = async () => { require('${specifier}'); };`,
          manifestExtras: { dependenciesPolicy: 'external-allowed' },
        });
        pluginId = installed.pluginId;
        try {
          await pluginManager.activate(pluginId, { actor: 'typed_policy_suite' });
          throw new Error(`Expected require('${specifier}') to be refused without permission`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // Must be refused as a RESTRICTED MODULE, not as an unrelated external dependency —
          // otherwise the permission model is not what stopped it.
          if (!/restricted core module| import in /i.test(message)) {
            throw error;
          }
        }
      } finally {
        delete process.env.PLUGIN_ALLOW_RUNTIME_DEPS;
        await cleanupPlugin(pluginId);
      }
    });
  }

  // OVER-BLOCKING IS THE OTHER FAILURE MODE, and a prefix match is exactly how you cause it.
  // 'fs-extra' starts with 'fs' but is an ordinary npm package, not the core module. Splitting on
  // '/' rather than matching a prefix is what keeps it out of the restricted set — assert that,
  // because a security fix that breaks legitimate plugins gets reverted rather than kept.
  await runCase('a package merely NAMED like a core module is not treated as restricted', async () => {
    delete process.env.PLUGIN_ALLOW_RUNTIME_DEPS;
    let pluginId;
    try {
      const installed = await installCasePlugin('lookalike-package-name', {
        name: 'lookalike-package-name',
        entryCode: `module.exports.createPlugin = async () => { require('fs-extra'); };`,
        manifestExtras: { dependenciesPolicy: 'external-allowed' },
      });
      pluginId = installed.pluginId;
      try {
        await pluginManager.activate(pluginId, { actor: 'typed_policy_suite' });
        throw new Error('Expected fs-extra to be refused as an EXTERNAL dependency');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // It must be refused by the external-dependency gate, NOT misclassified as core fs.
        if (/restricted core module/i.test(message)) {
          throw new Error(`fs-extra was wrongly treated as the core fs module: ${message}`);
        }
        if (!/runtime deps are disabled|PLUGIN_ALLOW_RUNTIME_DEPS|External dependency/i.test(message)) {
          throw error;
        }
      }
    } finally {
      await cleanupPlugin(pluginId);
    }
  });

  // The other direction: a GRANTED permission must still work through a submodule specifier, or
  // the fix would simply have broken legitimate plugins.
  await runCase("granted fs permission still allows require('fs/promises')", async () => {
    process.env.PLUGIN_ALLOW_RUNTIME_DEPS = 'true';
    let pluginId;
    try {
      const installed = await installCasePlugin('restricted-submodule-allowed', {
        name: 'restricted-submodule-allowed',
        entryCode: `module.exports.createPlugin = async (server) => { require('fs/promises'); ${'server.registerTool("mcp_od_submodule_ok", { description: "x" }, async () => ({ content: [] }));'} };`,
        manifestExtras: {
          dependenciesPolicy: 'external-allowed',
          permissions: { fsRead: true },
          capabilities: { tools: ['mcp_od_submodule_ok'], resources: [], prompts: [] },
        },
      });
      pluginId = installed.pluginId;
      await pluginManager.activate(pluginId, { actor: 'typed_policy_suite' });
    } finally {
      delete process.env.PLUGIN_ALLOW_RUNTIME_DEPS;
      await cleanupPlugin(pluginId);
    }
  });

  await runCase('runtime dependency gate rejects external require', async () => {
    delete process.env.PLUGIN_ALLOW_RUNTIME_DEPS;
    let pluginId;
    try {
      const installed = await installCasePlugin('runtime-dependency-denied', {
        name: 'runtime-dependency-denied',
        entryCode: `module.exports.createPlugin = async () => { require('left-pad'); };`,
        manifestExtras: { dependenciesPolicy: 'external-allowed' },
      });
      pluginId = installed.pluginId;
      try {
        await pluginManager.activate(pluginId, { actor: 'typed_policy_suite' });
        throw new Error('Expected external dependency gate to fail activation');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/runtime deps are disabled|PLUGIN_ALLOW_RUNTIME_DEPS|External dependency/i.test(message)) {
          throw error;
        }
      }
    } finally {
      await cleanupPlugin(pluginId);
    }
  });

  await runCase('required signatures reject unsigned install', async () => {
    process.env.REQUIRE_SIGNATURES = 'true';
    try {
      try {
        await installCasePlugin('unsigned-plugin-denied', {
          name: 'unsigned-plugin-denied',
          entryCode: validToolRegistration('unsigned_tool'),
          manifestExtras: { capabilities: { tools: ['unsigned_tool'] } },
          // Deliberately unsigned. This case is about the FLAG, so its fixture must be the one
          // thing the flag could act on. Note it would now be refused with the flag unset too —
          // the shipped default is covered by testing/test_local_install_requires_signature.js,
          // not here.
          signed: false,
        });
        throw new Error('Expected unsigned plugin install to fail when signatures are required');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/Signature verification failed/i.test(message)) {
          throw error;
        }
      }
    } finally {
      delete process.env.REQUIRE_SIGNATURES;
    }
  });

  restoreEnv(originalEnv);
  try {
    pluginDb.closeDb?.();
  } catch {}
  await fsp.rm(tempRoot, { recursive: true, force: true });

  if (failures.length > 0) {
    console.error(`Typed policy enforcements test: FAIL (${failures.length} failure(s))`);
    for (const failure of failures) {
      console.error(` - ${failure.name}: ${failure.message}`);
    }
    process.exit(1);
  }

  console.log('Typed policy enforcements test: PASS');
}

main().catch(async (error) => {
  console.error(
    'Typed policy enforcements test: FAIL',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
