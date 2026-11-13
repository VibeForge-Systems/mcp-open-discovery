import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import AdmZip from 'adm-zip';

import { parseDistHash } from './plugins/integrity/dist-hash-v2';
import { appPath } from './runtime/app-root';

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

/**
 * ── WHY THIS HARNESS SIGNS THE BUNDLE IT IS ABOUT TO VALIDATE ──────────────────────────────
 *
 * Every non-builtin install is signature-checked now (plugin-manager.ts, `requireSignatures =
 * !options.isBuiltin && !unsignedInstallPermitted`), and a local archive is never `isNetwork`, so
 * no environment variable re-opens it. The eleven blessed bundles in plugins/builtin/ ship
 * UNSIGNED, so `install(<blessed>.zip)` began failing with "No valid signature found against
 * trusted keys" and took all twelve `validate:typed-plugin*` scripts — documented developer
 * instructions in README.md and docs/QUICK_REFERENCE.md — down with it.
 *
 * THE FIX IS NOT `isBuiltin: true`. That flag does not just waive the signature: `resolvePluginRoot`
 * checks `findBuiltinPluginRoot(manifest.name)` FIRST when it is set, so activation would load the
 * in-repo SOURCE tree at plugins/src/<name> instead of the extraction of the archive. The whole
 * point of this validator is to exercise the PACKAGED artefact — a validator that silently
 * validated the source tree would go green on a bundle that was never built.
 *
 * So the harness mints an EPHEMERAL Ed25519 keypair, registers its public half as a trusted key in
 * THIS RUN'S OWN throwaway database (a fresh mkdtemp per run, deleted in the `finally`), signs the
 * blessed bundle's `dist.hash` with the private half, and installs a copy of the bundle whose ONLY
 * difference is the `signatures` array in its manifest. Same shape as the fixtures in
 * testing/test_local_install_requires_signature.js, which this deliberately mirrors rather than
 * reinventing. NOTHING IS WEAKENED: the install still runs the full signature check, still requires
 * an ACTIVE key in the trust store, and still fails closed — the key just exists for the lifetime
 * of one temp directory and is never written to a real deployment's store.
 *
 * THE PAYLOAD IS PROVEN UNTOUCHED, twice over. `assertOnlyTheManifestChanged` below compares every
 * entry of the re-signed archive against the shipped one and fails if anything but mcp-plugin.json
 * differs, or if the manifest differs by anything but the added `signatures` key. And the install
 * itself classifies the archive and recomputes `dist.hash` over its dist/ entries (loadInstallArtifact's
 * non-builtin path verifies it), so a harness that corrupted the payload while re-signing it could
 * not get past install() either.
 *
 * THE SHIPPED VALUE IS CLASSIFIED BEFORE IT IS SIGNED. A blessed bundle still carrying a retired v1
 * `sha256:` dist.hash would otherwise be signed here and then refused by install() with
 * DIST_HASH_V1; refusing it up front names the actual fix, which is to rebuild the bundles.
 */
const EPHEMERAL_KEY_ID = 'typed-validation-ephemeral-key';
const MANIFEST_ENTRY = 'mcp-plugin.json';

/**
 * Fails unless `resigned` is `original` with a `signatures` array added to its manifest and
 * nothing else. This is the control on the re-signing step: without it, a harness bug that
 * repacked, reordered or re-encoded the payload would be indistinguishable from a clean run, and
 * the validator would be reporting on an artefact that is not the one plugins/builtin/ ships.
 */
function assertOnlyTheManifestChanged(original: AdmZip, resigned: AdmZip): void {
  const before = new Map(original.getEntries().map((entry) => [entry.entryName, entry.getData()]));
  const after = new Map(resigned.getEntries().map((entry) => [entry.entryName, entry.getData()]));

  const added = [...after.keys()].filter((name) => !before.has(name));
  const removed = [...before.keys()].filter((name) => !after.has(name));
  if (added.length > 0 || removed.length > 0) {
    throw new Error(
      `Re-signing changed the archive's entry list, so the validated artefact is not the shipped one. ` +
        `Added: ${JSON.stringify(added)}; removed: ${JSON.stringify(removed)}`,
    );
  }

  const payloadChanged = [...before.keys()].filter(
    (name) => name !== MANIFEST_ENTRY && !before.get(name)!.equals(after.get(name)!),
  );
  if (payloadChanged.length > 0) {
    throw new Error(
      `Re-signing rewrote ${payloadChanged.length} payload entr(y|ies) — the validated artefact is not ` +
        `the shipped one: ${JSON.stringify(payloadChanged.slice(0, 5))}`,
    );
  }

  const beforeManifest = JSON.parse(before.get(MANIFEST_ENTRY)!.toString('utf8')) as Record<string, unknown>;
  const afterManifest = JSON.parse(after.get(MANIFEST_ENTRY)!.toString('utf8')) as Record<string, unknown>;
  if (!Array.isArray(afterManifest.signatures) || afterManifest.signatures.length !== 1) {
    throw new Error('Re-signing did not add exactly one signature to the manifest');
  }
  delete afterManifest.signatures;
  if (JSON.stringify(beforeManifest) !== JSON.stringify(afterManifest)) {
    throw new Error(
      'Re-signing changed the manifest by more than the added `signatures` array, so the validated ' +
        'artefact is not the shipped one',
    );
  }
}

/**
 * Copy `sourceZip` to `outputPath`, signed by a freshly minted key that is trusted only inside this
 * run. Returns the key material so the caller can register it before install().
 */
function signBlessedBundleForValidation(
  sourceZip: string,
  outputPath: string,
): { publicKeyPem: string; distHash: string } {
  const original = new AdmZip(sourceZip);
  const manifestEntry = original.getEntry(MANIFEST_ENTRY);
  if (!manifestEntry) {
    throw new Error(`Blessed bundle ${sourceZip} has no ${MANIFEST_ENTRY} — it is not a plugin archive`);
  }
  const manifest = JSON.parse(manifestEntry.getData().toString('utf8')) as PluginManifest & {
    dist?: { hash?: string };
    signatures?: unknown[];
  };
  const distHash = manifest.dist?.hash;
  if (!distHash) {
    throw new Error(`Blessed bundle ${sourceZip} declares no dist.hash, so there is nothing to sign`);
  }
  parseDistHash(distHash, {
    subject: `Blessed bundle ${sourceZip}`,
    v1Remedy: 'Rebuild the bundles with npm run build:plugins && npm run build:plugins:blessed.',
  });
  if (manifest.signatures) {
    // If the blessed bundles ever ship signed, this harness must stop inventing a key and use the
    // real one — silently adding a second signature would validate a path no operator takes.
    throw new Error(
      `Blessed bundle ${sourceZip} already carries signatures. This harness mints an ephemeral key ` +
        'because the shipped bundles are unsigned; that premise no longer holds, so update it rather ' +
        'than layering a throwaway signature on top of a real one.',
    );
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  // The signature covers the exact UTF-8 bytes of the dist.hash string, exactly as verifySignatures
  // checks it.
  manifest.signatures = [
    {
      alg: 'Ed25519',
      keyId: EPHEMERAL_KEY_ID,
      signature: crypto.sign(null, Buffer.from(distHash, 'utf8'), privateKey).toString('base64'),
    },
  ];

  // Rebuild by MUTATING the loaded archive, so every payload entry is carried across as-is rather
  // than re-added from a walk of an extraction.
  const resigned = new AdmZip(sourceZip);
  resigned.updateFile(MANIFEST_ENTRY, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  resigned.writeZip(outputPath);

  assertOnlyTheManifestChanged(original, new AdmZip(outputPath));

  return { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), distHash };
}

async function resolvePluginValidationTarget(pluginNameArg?: string): Promise<{
  expectedCapabilities: ExpectedCapabilities;
  manifest: PluginManifest;
  pluginZip: string;
}> {
  const pluginName = pluginNameArg || 'net-utils';
  const manifestPath = appPath('plugins', 'src', pluginName, 'mcp-plugin.json');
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
    pluginZip: appPath('plugins', 'builtin', `${manifest.name}@${manifest.version}.zip`),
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

    const [{ closeDb: loadedCloseDb, getPlugin, insertTrustedKey }, pluginManager, validationTarget] =
      await Promise.all([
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

    // Mint the ephemeral trust anchor, sign a copy of the SHIPPED bundle with it, and register the
    // public half in this run's own throwaway store. Order matters: verifySignatures reads the
    // trusted-key table, so the key has to be there before install() is called.
    const signedBundle = path.join(tempRoot, path.basename(validationTarget.pluginZip));
    const { publicKeyPem, distHash } = signBlessedBundleForValidation(validationTarget.pluginZip, signedBundle);
    insertTrustedKey({
      id: EPHEMERAL_KEY_ID,
      key_type: 'enterprise',
      algorithm: 'Ed25519',
      public_key_pem: publicKeyPem,
      owner: 'typed plugin manager validator (ephemeral, this run only)',
      // better-sqlite3 binds by NAME: every column in the INSERT must be present, null included.
      enterprise_id: null,
      added_at: new Date().toISOString(),
      added_by: 'typed_validation',
    });

    const installed = await install(signedBundle, { actor: 'typed_validation' });

    // THE SIGNATURE CHECK MUST HAVE RUN AND PASSED, not been skipped. Without this the harness
    // would look identical whether the gate verified the ephemeral key or had been waived
    // altogether — which is the failure mode that made this script worth fixing rather than
    // bypassing. `isBuiltin` is deliberately NOT passed, so this is the real non-builtin path.
    if (!installed.signatureVerified) {
      throw new Error(
        `install() reported signatureVerified=false for ${installed.pluginId}. The packaged bundle must ` +
          'be installed through the SAME signature gate a third-party bundle goes through; a validator ' +
          'that got here unverified is not validating what it claims to.',
      );
    }
    const installedRow = getPlugin(installed.pluginId);
    if (!installedRow || installedRow.is_builtin) {
      throw new Error(
        `${installed.pluginId} must be installed as a NON-BUILTIN so the packaged archive is what runs. ` +
          'A builtin install would resolve the in-repo source tree via resolvePluginRoot and validate ' +
          'the wrong thing entirely.',
      );
    }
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
          // WHICH BYTES WERE VALIDATED. The report named the plugin but not the artefact, so two
          // runs against different builds of the same version were indistinguishable in the output.
          packagedDistHash: distHash,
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
