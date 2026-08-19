import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

interface PluginManifest {
  name: string;
  version: string;
  capabilities?: {
    tools?: string[];
    resources?: string[];
    prompts?: string[];
  };
}

/**
 * Capability NAMES, not counts.
 *
 * This used to be three numbers compared against `activeRegistration.tools.length`. Counts cannot
 * tell a correct registration from a plugin that registered the right NUMBER of wrong tools, and
 * `getActiveRegistrations()` has always carried the names — they were being thrown away by `.length`
 * at the point of comparison.
 */
interface ExpectedCapabilities {
  prompts: string[];
  resources: string[];
  tools: string[];
}

/** Report both directions separately: a missing capability and an undeclared one are different bugs. */
function describeNameMismatch(kind: string, declared: string[], registered: string[]): string | null {
  const missing = declared.filter((name) => !registered.includes(name));
  const undeclared = registered.filter((name) => !declared.includes(name));
  if (missing.length === 0 && undeclared.length === 0) {
    return null;
  }
  const parts: string[] = [];
  if (missing.length > 0) {
    parts.push(`declared ${kind} never registered: ${JSON.stringify(missing)}`);
  }
  if (undeclared.length > 0) {
    parts.push(`registered ${kind} not declared in the manifest: ${JSON.stringify(undeclared)}`);
  }
  return parts.join('; ');
}

async function resolvePluginValidationTarget(pluginNameArg?: string): Promise<{
  expectedCapabilities: ExpectedCapabilities;
  manifest: PluginManifest;
  pluginZip: string;
}> {
  const pluginName = pluginNameArg || 'net-utils';
  const manifestPath = path.join(process.cwd(), 'plugins', 'src', pluginName, 'mcp-plugin.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as PluginManifest;
  const expectedCapabilities = {
    tools: manifest.capabilities?.tools ?? [],
    resources: manifest.capabilities?.resources ?? [],
    prompts: manifest.capabilities?.prompts ?? [],
  };
  const expectedRegistrationTotal =
    expectedCapabilities.tools.length + expectedCapabilities.resources.length + expectedCapabilities.prompts.length;

  if (!manifest.name || !manifest.version) {
    throw new Error(`Plugin manifest at ${manifestPath} is missing name or version`);
  }

  if (expectedRegistrationTotal === 0) {
    throw new Error(`Plugin manifest at ${manifestPath} does not declare any tools, resources, or prompts to validate`);
  }

  return {
    expectedCapabilities,
    manifest,
    pluginZip: path.join(process.cwd(), 'plugins', 'builtin', `${manifest.name}@${manifest.version}.zip`),
  };
}

async function main(): Promise<void> {
  const pluginNameArg = process.argv[2];
  const workspaceTempBase = path.join(os.tmpdir(), 'mcpod-typed-validation');
  await fs.mkdir(workspaceTempBase, { recursive: true });
  const tempRoot = await fs.mkdtemp(path.join(workspaceTempBase, 'run-'));
  const dataDir = path.join(tempRoot, 'data');
  const pluginsRoot = path.join(tempRoot, 'plugins');

  let closeDb: (() => void) | undefined;

  try {
    process.env.DATA_DIR = dataDir;
    process.env.PLUGIN_DB_PATH = path.join(dataDir, 'plugin_store.db');
    process.env.PLUGINS_ROOT = pluginsRoot;

    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(pluginsRoot, { recursive: true });

    const [{ closeDb: loadedCloseDb, getPlugin }, pluginManager, validationTarget] = await Promise.all([
      import('./plugins/db/plugin-db'),
      import('./plugins/plugin-manager'),
      resolvePluginValidationTarget(pluginNameArg),
    ]);
    closeDb = loadedCloseDb;

    const { activate, deactivate, getActiveRegistrations, install, setMcpServer, uninstall } = pluginManager;

    const server = new McpServer(
      {
        name: 'typed-plugin-manager-validator',
        version: '0.0.0',
      },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: { listChanged: true },
          prompts: { listChanged: true },
        },
      },
    );

    setMcpServer(server);

    const installed = await install(validationTarget.pluginZip, { actor: 'typed_validation' });
    const activated = await activate(installed.pluginId, { actor: 'typed_validation' });
    const activeRecord = getPlugin(installed.pluginId);
    const activeRegistration = getActiveRegistrations().get(installed.pluginId);

    if (!activeRecord || activeRecord.lifecycle_state !== 'active') {
      throw new Error(`Expected ${installed.pluginId} to be active after activation`);
    }

    if (!activeRegistration) {
      throw new Error(`Expected ${installed.pluginId} to have captured registrations after activation, got none`);
    }

    // The captured entries are objects carrying the handler, not bare names — reducing them to
    // `.length` (as this did) discarded both the identity and the callability of every capability.
    const actualCapabilities = {
      tools: activeRegistration.tools.map((tool) => tool.name),
      resources: activeRegistration.resources.map((resource) => resource.name),
      prompts: activeRegistration.prompts.map((prompt) => prompt.name),
    };

    // Registration is not wiring. A tool captured without a callable handler passes every count and
    // name check, appears in tools/list, and fails on its first call.
    const unwired = activeRegistration.tools
      .filter((tool) => typeof tool.handler !== 'function')
      .map((tool) => tool.name);
    if (unwired.length > 0) {
      throw new Error(
        `Plugin ${installed.pluginId} registered tool(s) with no callable handler: ${JSON.stringify(unwired)}`,
      );
    }

    const mismatches = (
      [
        ['tools', validationTarget.expectedCapabilities.tools, actualCapabilities.tools],
        ['resources', validationTarget.expectedCapabilities.resources, actualCapabilities.resources],
        ['prompts', validationTarget.expectedCapabilities.prompts, actualCapabilities.prompts],
      ] as const
    )
      .map(([kind, declared, registered]) => describeNameMismatch(kind, [...declared], [...registered]))
      .filter((entry): entry is string => entry !== null);

    if (mismatches.length > 0) {
      throw new Error(`Capability mismatch for ${installed.pluginId}: ${mismatches.join(' | ')}`);
    }

    const deactivated = await deactivate(installed.pluginId, { actor: 'typed_validation' });
    const inactiveRecord = getPlugin(installed.pluginId);

    if (!inactiveRecord || inactiveRecord.lifecycle_state !== 'inactive') {
      throw new Error(`Expected ${installed.pluginId} to be inactive after deactivation`);
    }

    await uninstall(installed.pluginId, { actor: 'typed_validation' });

    console.log(
      JSON.stringify(
        {
          pluginId: installed.pluginId,
          pluginName: validationTarget.manifest.name,
          pluginVersion: validationTarget.manifest.version,
          activated,
          deactivated,
          capturedCapabilities: actualCapabilities,
          expectedCapabilities: validationTarget.expectedCapabilities,
          validation: 'ok',
        },
        null,
        2,
      ),
    );
  } finally {
    closeDb?.();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
