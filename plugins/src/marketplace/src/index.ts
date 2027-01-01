import fs from 'node:fs';
import path from 'node:path';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShape } from 'zod';

import { actorFrom, type CallerExtra } from './caller';
import { parseEnvFlag } from './env-flag';
import { isDistTreeError, parseDistHash, type DistTreeErrorCode } from './dist-hash-v2';
import { computeDistHashDetailed, rootLayoutIssues, type DetailedHashResult } from './hash-utils';
import { getPluginDb, getPluginManager, setHostServices } from './host-adapter';
import type { HostServices } from './host-adapter';
import { describeInstallLock, inspectInstallLock } from './install-lock';
import { inlineText, tableCell } from './markdown-text';
import { assertContainedIn } from './path-safety';
import { buildErrorResponse, buildJsonResponse, buildTextResponse, type ToolResponse } from './shared';
import {
  InstallAnnotations,
  InstallInputShape,
  ListInputShape,
  PluginManifest,
  PluginRecord,
  ReadAnnotations,
  RemoveAnnotations,
  RemoveInputShape,
  RescanInputShape,
  SearchInputShape,
  ShowInputShape,
  SignerKeyStatus,
  VerifyInputShape,
} from './types';

/**
 * Policy flags as the host enforces them (src/plugins/plugin-manager.ts and plugin-loader.ts):
 * the same accepted words, the same defaults, and both aliases where the host honours two names.
 * An unrecognised value throws, and the report handler turns that into an error naming it, which
 * is the honest answer: a report that guessed would state a policy nothing enforces.
 */
function effectivePolicies(): Record<
  | 'REQUIRE_SIGNATURES'
  | 'STRICT_INTEGRITY'
  | 'STRICT_CAPABILITIES'
  | 'SANDBOX_AVAILABLE'
  | keyof ReturnType<typeof unsignedInstallPolicy>,
  boolean
> {
  const requireSignatures = parseEnvFlag('REQUIRE_SIGNATURES', process.env.REQUIRE_SIGNATURES, false);
  const pluginRequireSigned = parseEnvFlag('PLUGIN_REQUIRE_SIGNED', process.env.PLUGIN_REQUIRE_SIGNED, false);
  const strictCapabilities = parseEnvFlag('STRICT_CAPABILITIES', process.env.STRICT_CAPABILITIES, false);
  const pluginStrictCapabilities = parseEnvFlag(
    'PLUGIN_STRICT_CAPABILITIES',
    process.env.PLUGIN_STRICT_CAPABILITIES,
    false,
  );
  return {
    REQUIRE_SIGNATURES: requireSignatures || pluginRequireSigned,
    STRICT_INTEGRITY: parseEnvFlag('STRICT_INTEGRITY', process.env.STRICT_INTEGRITY, false),
    STRICT_CAPABILITIES: strictCapabilities || pluginStrictCapabilities,
    SANDBOX_AVAILABLE: parseEnvFlag('SANDBOX_AVAILABLE', process.env.SANDBOX_AVAILABLE, false),
    ...unsignedInstallPolicy(),
  };
}

/**
 * What decides whether code nobody trusted has signed can be installed here, and whose word is taken.
 * `unsignedUrlInstallPermitted` is the host's own rule (unsignedPluginsPermitted in plugin-manager.ts).
 */
function unsignedInstallPolicy(): {
  PLUGIN_ALLOW_UNSIGNED_NETWORK: boolean;
  PLUGIN_ALLOW_NETWORK_AUTOACTIVATE: boolean;
  PLUGIN_REVERIFY_AT_ACTIVATION: boolean;
  MCP_ALLOW_RUNTIME_TRUST_ANCHOR: boolean;
  unsignedUrlInstallPermitted: boolean;
} {
  const allowUnsigned = parseEnvFlag('PLUGIN_ALLOW_UNSIGNED_NETWORK', process.env.PLUGIN_ALLOW_UNSIGNED_NETWORK, false);
  const requireSignatures = parseEnvFlag('REQUIRE_SIGNATURES', process.env.REQUIRE_SIGNATURES, false);
  const pluginRequireSigned = parseEnvFlag('PLUGIN_REQUIRE_SIGNED', process.env.PLUGIN_REQUIRE_SIGNED, false);
  return {
    PLUGIN_ALLOW_UNSIGNED_NETWORK: allowUnsigned,
    PLUGIN_ALLOW_NETWORK_AUTOACTIVATE: parseEnvFlag(
      'PLUGIN_ALLOW_NETWORK_AUTOACTIVATE',
      process.env.PLUGIN_ALLOW_NETWORK_AUTOACTIVATE,
      false,
    ),
    PLUGIN_REVERIFY_AT_ACTIVATION: parseEnvFlag(
      'PLUGIN_REVERIFY_AT_ACTIVATION',
      process.env.PLUGIN_REVERIFY_AT_ACTIVATION,
      false,
    ),
    MCP_ALLOW_RUNTIME_TRUST_ANCHOR: parseEnvFlag(
      'MCP_ALLOW_RUNTIME_TRUST_ANCHOR',
      process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR,
      false,
    ),
    unsignedUrlInstallPermitted: allowUnsigned && !requireSignatures && !pluginRequireSigned,
  };
}

type ToolRegistration = {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations: Record<string, unknown>;
  handler: (...args: any[]) => Promise<ToolResponse>;
};

type UnknownRecord = Record<string, unknown>;
type HostPluginRecord = PluginRecord & { manifest: PluginManifest };

function parseManifest(manifestJson: string): PluginManifest {
  try {
    return JSON.parse(manifestJson) as PluginManifest;
  } catch {
    return {};
  }
}

function getPlugin(pluginId: string): HostPluginRecord | undefined {
  const record = getPluginDb().getPlugin(pluginId);
  if (!record) {
    return undefined;
  }

  return {
    ...record,
    manifest: parseManifest(record.manifest_json),
  };
}

function getAllPlugins(): HostPluginRecord[] {
  const db = getPluginDb();
  return db
    .getAllPlugins()
    .map((summary) => getPlugin(summary.id))
    .filter((plugin): plugin is HostPluginRecord => Boolean(plugin));
}

function getExtractionPath(pluginId: string, pluginName: string, pluginVersion: string): string {
  const extraction = getPluginDb().getCurrentExtraction(pluginId);
  if (extraction?.extraction_path) {
    return extraction.extraction_path;
  }

  return path.join(
    process.env.DATA_DIR || path.join(process.cwd(), 'data'),
    'plugin_extractions',
    `${pluginName}_at_${pluginVersion}`,
  );
}

interface DistHashCheck {
  /** The manifest's dist.hash exactly as declared: never stripped, trimmed or case-folded. */
  declared: unknown;
  /** The walk's result, or null when dist/ breaks a path or tree rule. */
  walked: DetailedHashResult | null;
  /** True only for a v2 declaration exactly equal to the walk's value. */
  match: boolean;
  /** The refusal code, when the declaration or the walk was refused. */
  code?: DistTreeErrorCode;
  issues: string[];
}

/**
 * What store_verify and store_rescan say about a plugin's dist hash, under mcpod-dist-v2.
 *
 * The declared value is classified first and compared EXACTLY. A retired `sha256:<hex>` value is
 * reported as "v1 dist hash: re-sign needed" and is never compared: the signature covers the
 * exact string, so there is one acceptable spelling and a v1 value has none. The walk still runs, so the operator sees what
 * dist/ holds, and a dist/ the walk refuses (a dot-entry, a symlink, an empty directory) is an
 * issue naming the rule rather than an error that hides the rest of the report.
 */
function checkDistHash(declared: unknown, distDir: string): DistHashCheck {
  const issues: string[] = [];
  let code: DistTreeErrorCode | undefined;
  let classified: string | null = null;
  try {
    classified = parseDistHash(declared).value;
  } catch (error) {
    if (!isDistTreeError(error)) {
      throw error;
    }
    code = error.code;
    issues.push(error.code === 'DIST_HASH_V1' ? 'v1 dist hash: re-sign needed' : `dist.hash refused: ${error.message}`);
  }
  let walked: DetailedHashResult | null = null;
  try {
    walked = computeDistHashDetailed(distDir);
  } catch (error) {
    if (!isDistTreeError(error)) {
      throw error;
    }
    code = code ?? error.code;
    issues.push(`dist/ refused: ${error.message}`);
  }
  const match = classified !== null && walked !== null && walked.hash === classified;
  if (classified !== null && walked !== null && !match) {
    code = 'DIST_HASH_MISMATCH';
    issues.push(`dist.hash mismatch: the manifest declares ${classified}, dist/ hashes to ${walked.hash}`);
  }
  return { declared, walked, match, ...(code ? { code } : {}), issues };
}

/**
 * The signature verdict, from the ONE source entitled to give one.
 *
 * `plugins.signature_verified` / `plugins.signer_key_id` are written by the host's install path
 * from verifySignatures(). Every operator-facing signature readout in this plugin is built here
 * so there is a single place to audit, and so `source: 'database'` travels with the answer —
 * the previous readout came from a file inside the archive being audited and looked identical.
 */
//
// `verified` is what install found and stays what install found. `signerKey` is where that key stands
// NOW: a verdict that read `verified: true` for a plugin whose signer had since been revoked told the
// operator the one thing they most needed to hear the opposite of.
function databaseSignatureVerdict(plugin: HostPluginRecord): {
  source: 'database';
  verified: boolean;
  signerKeyId: string | null;
  signerKey: SignerKeyStatus | null;
} {
  return {
    source: 'database',
    verified: plugin.signature_verified,
    signerKeyId: plugin.signer_key_id,
    signerKey: plugin.signer_key_id ? getPluginDb().getSignerKeyStatus(plugin.signer_key_id) : null,
  };
}

/** True when install verified a signature whose key is no longer trusted, or cannot be shown to be. */
function signerNoLongerTrusted(verdict: ReturnType<typeof databaseSignatureVerdict>): boolean {
  return verdict.verified && verdict.signerKey !== null && verdict.signerKey.state !== 'active';
}

/**
 * Who made a plugin and on what terms it may be used, in its author's words, with null where the manifest
 * does not say. The server does not verify any of it, and it gives nobody a right. Each value is one
 * bounded line, also when the row was written before these fields were checked.
 */
function declaredByAuthor(manifest: PluginManifest): {
  license: string | null;
  copyright: string | null;
  repository: string | null;
  maintainers: Array<{ name: string; url: string | null }> | null;
} {
  const line = (value: unknown): string | null => (typeof value === 'string' && inlineText(value)) || null;
  const listed: unknown[] = Array.isArray(manifest.maintainers) ? manifest.maintainers.slice(0, 20) : [];
  const maintainers = listed.flatMap((entry) => {
    const { name, url } = (entry ?? {}) as { name?: unknown; url?: unknown };
    const shownName = line(name);
    return shownName ? [{ name: shownName, url: line(url) }] : [];
  });
  return {
    license: line(manifest.license),
    copyright: line(manifest.copyright),
    repository: line(manifest.repository),
    maintainers: maintainers.length ? maintainers : null,
  };
}

function toMarkdownTable(headers: string[], rows: string[][]): string {
  const header = `| ${headers.join(' | ')} |`;
  const divider = `|${headers.map(() => '---').join('|')}|`;
  const body = rows.map((row) => `| ${row.map((cell) => tableCell(cell)).join(' | ')} |`).join('\n');
  return [header, divider, body].filter(Boolean).join('\n');
}

const toolDefinitions: ToolRegistration[] = [
  {
    name: 'mcp_od_store_list',
    description: 'List all installed plugins and their status with statistics.',
    inputSchema: ListInputShape,
    annotations: ReadAnnotations,
    handler: async ({ response_format }) => {
      try {
        const plugins = getAllPlugins();
        const data = {
          stats: {
            total: plugins.length,
            active: plugins.filter((plugin) => plugin.lifecycle_state === 'active').length,
            inactive: plugins.filter((plugin) => plugin.lifecycle_state === 'inactive').length,
            installed: plugins.filter((plugin) => plugin.lifecycle_state === 'installed').length,
            error: plugins.filter((plugin) => plugin.lifecycle_state === 'error').length,
          },
          plugins: plugins.map((plugin) => ({
            id: plugin.id,
            name: plugin.name,
            version: plugin.version,
            state: plugin.lifecycle_state,
            is_builtin: plugin.is_builtin,
            description: plugin.manifest.description || '',
            tools: plugin.manifest.capabilities?.tools?.length ?? 0,
          })),
        };
        const rows = data.plugins.map((plugin) => [
          plugin.id,
          plugin.state,
          `${plugin.tools} tools`,
          plugin.description,
        ]);
        const markdown = `## Installed Plugins (${data.stats.total} total, ${data.stats.active} active)\n\n${toMarkdownTable(['ID', 'State', 'Tools', 'Description'], rows)}`;
        return buildTextResponse(data, markdown, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_store_list_policies',
    description: 'Show active plugin security policy and feature flags.',
    inputSchema: ListInputShape,
    annotations: ReadAnnotations,
    handler: async ({ response_format }) => {
      try {
        const data = {
          flags: {
            PLUGIN_ALLOW_RUNTIME_DEPS: process.env.PLUGIN_ALLOW_RUNTIME_DEPS || 'false',
            STRICT_CAPABILITIES: process.env.STRICT_CAPABILITIES || 'false',
            REQUIRE_SIGNATURES: process.env.REQUIRE_SIGNATURES || 'false',
            PLUGIN_REQUIRE_SIGNED: process.env.PLUGIN_REQUIRE_SIGNED || 'false',
            SANDBOX_AVAILABLE: process.env.SANDBOX_AVAILABLE || 'false',
            STRICT_SBOM: process.env.STRICT_SBOM || 'false',
            STRICT_INTEGRITY: process.env.STRICT_INTEGRITY || 'false',
            PLUGIN_ALLOW_NATIVE: process.env.PLUGIN_ALLOW_NATIVE || 'false',
            ...unsignedInstallPolicy(),
            PLUGINS_ROOT: process.env.PLUGINS_ROOT || path.join(process.cwd(), 'plugins'),
            SCHEMA_PATH: process.env.SCHEMA_PATH || '(default)',
          },
        };
        const rows = Object.entries(data.flags).map(([key, value]) => [key, String(value)]);
        const markdown = `## Plugin Security Policies\n\n${toMarkdownTable(['Flag', 'Value'], rows)}`;
        return buildTextResponse(data, markdown, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_store_search',
    description: 'Search installed plugins by name, description, or type.',
    inputSchema: SearchInputShape,
    annotations: ReadAnnotations,
    handler: async ({ query, response_format, type }) => {
      try {
        const queryText = typeof query === 'string' ? query.toLowerCase() : '';
        const typeText = typeof type === 'string' ? type.toLowerCase() : '';
        const results = getAllPlugins()
          .filter((plugin) => {
            const haystack = `${plugin.name} ${plugin.id} ${plugin.manifest.description || ''}`.toLowerCase();
            const manifestType = (plugin.manifest.type || 'tool-module').toLowerCase();
            const queryMatch = !queryText || haystack.includes(queryText);
            const typeMatch = !typeText || manifestType === typeText;
            return queryMatch && typeMatch;
          })
          .map((plugin) => ({
            id: plugin.id,
            name: plugin.name,
            version: plugin.version,
            state: plugin.lifecycle_state,
            description: plugin.manifest.description || '',
            type: plugin.manifest.type || 'tool-module',
          }));
        const data = { count: results.length, results };
        const rows = results.map((plugin) => [plugin.id, plugin.state, plugin.description]);
        const markdown = `## Search Results (${data.count})\n\n${toMarkdownTable(['ID', 'State', 'Description'], rows)}`;
        return buildTextResponse(data, markdown, response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_store_verify',
    description: 'Verify plugin dist hash, per-file checksums, and signature status.',
    inputSchema: VerifyInputShape,
    annotations: ReadAnnotations,
    handler: async ({ pluginId, strictIntegrity }) => {
      try {
        const plugin = getPlugin(pluginId);
        if (!plugin) {
          return buildErrorResponse(`Plugin not found: ${pluginId}`);
        }
        if (!plugin.manifest.dist?.hash) {
          return buildErrorResponse('Missing dist.hash in plugin manifest');
        }
        const rootDir = getExtractionPath(plugin.id, plugin.name, plugin.version);
        const distDir = path.join(rootDir, 'dist');
        if (!fs.existsSync(distDir)) {
          return buildErrorResponse(`dist directory not found at ${distDir}`);
        }

        const report: UnknownRecord = { pluginId: plugin.id, issues: [] as string[] };
        const issues = report.issues as string[];
        const check = checkDistHash(plugin.manifest.dist.hash, distDir);
        const files = check.walked?.files ?? [];
        report.hash = {
          declared: check.declared,
          recomputed: check.walked?.hash ?? null,
          match: check.match,
          ...(check.code ? { code: check.code } : {}),
        };
        // A mismatch IS an issue. It was only ever a field, so `match: false` sat beside
        // `issues: []` and the empty list is the half an operator believes. So is a declared value
        // this server no longer accepts, and so is a dist/ the walk refuses.
        issues.push(...check.issues);
        if (!plugin.is_builtin) {
          issues.push(...rootLayoutIssues(rootDir));
        }
        report.counts = {
          fileCountDeclared: plugin.manifest.dist.fileCount ?? null,
          totalBytesDeclared: plugin.manifest.dist.totalBytes ?? null,
          fileCountActual: check.walked?.fileCount ?? null,
          totalBytesActual: check.walked?.totalBytes ?? null,
        };

        const listed = plugin.manifest.dist.checksums?.files ?? [];
        const checksumEntries: unknown[] = Array.isArray(listed) ? listed : [];
        if (!Array.isArray(listed)) {
          issues.push('dist.checksums.files is not a list');
        }
        let malformedEntries = 0;
        const seen = new Set<string>();
        const mismatches: Array<Record<string, string>> = [];
        // EACH LISTED FILE IS COMPARED WITH THE WALK'S OWN RECORD OF IT, and no file is opened
        // here. The walk charged every file to the host's byte and entry limits before reading it,
        // read it through an O_NOFOLLOW descriptor, and checked it did not change while it was
        // read. When the walk refused dist/, there is no record to compare with, so the
        // checksums are reported as not checked.
        const walkedDigests = new Map((check.walked?.records ?? []).map((record) => [record.path, record.sha256]));
        if (!check.walked && checksumEntries.length > 0) {
          issues.push('checksums not checked: dist/ refused');
        }
        for (const entry of check.walked ? checksumEntries : []) {
          const { path: entryPath, sha256: entrySha256 } = (entry ?? {}) as { path?: unknown; sha256?: unknown };
          if (typeof entryPath !== 'string' || typeof entrySha256 !== 'string' || !entryPath || !entrySha256) {
            malformedEntries += 1;
            continue;
          }
          const normalizedPath = entryPath.replace(/^dist\//, '').replace(/^\.\//, '');
          // NORMALISATION IS NOT CONTAINMENT. Stripping a `dist/` or `./` prefix does nothing to
          // `dist/../../../../../../etc/passwd`, and a checksum path is unsigned manifest input. So
          // every path is contained in dist/ before it is looked up, and an escaping path is
          // reported as escaping whether or not the file it names exists. Nothing outside dist/ is
          // read, hashed or confirmed to exist.
          let absolutePath: string;
          try {
            absolutePath = assertContainedIn(distDir, path.join(distDir, normalizedPath), 'Checksum path');
          } catch {
            issues.push(`Checksum path escapes dist/: ${entryPath}`);
            continue;
          }
          // The walk records each file under its validated names joined by '/'.
          const walkedPath = path.relative(distDir, absolutePath).split(path.sep).join('/');
          const actualHash = walkedDigests.get(walkedPath);
          if (actualHash === undefined) {
            issues.push(`Checksum path missing: ${entryPath}`);
            continue;
          }
          if (actualHash !== entrySha256.toLowerCase()) {
            mismatches.push({ path: entryPath, declared: entrySha256, actual: actualHash });
          }
          seen.add(walkedPath);
        }
        if (malformedEntries > 0) {
          issues.push(
            `${malformedEntries} checksum entries are malformed: each needs a path and a sha256, both strings`,
          );
        }
        report.checksums = {
          checked: check.walked !== null,
          mismatchesCount: mismatches.length,
          mismatches: mismatches.slice(0, 5),
        };
        if (mismatches.length) {
          issues.push(`${mismatches.length} checksum mismatches`);
        }
        // Read unconditionally, so an unrecognised STRICT_INTEGRITY is refused even when the caller
        // already asked for strict checking.
        const envStrictIntegrity = parseEnvFlag('STRICT_INTEGRITY', process.env.STRICT_INTEGRITY, false);
        const requireCoverage = strictIntegrity === true || envStrictIntegrity;
        if (plugin.manifest.dist.coverage === 'all') {
          const missing = files.filter((file) => !seen.has(file));
          report.coverage = { required: true, missingCount: missing.length, sampleMissing: missing.slice(0, 5) };
          if (missing.length && requireCoverage) {
            issues.push(`coverage=all: ${missing.length} files lack checksums`);
          }
        } else {
          report.coverage = { required: false };
        }

        // THE SIGNATURE VERDICT COMES FROM THE DATABASE. It used to come from
        // `<rootDir>/install.lock.json` — a file nothing in this server writes, sitting inside the
        // extracted archive, i.e. supplied by the plugin under audit. A plugin shipping
        // {"signatureVerified": true} in its own zip was reported as signed by the operator's only
        // signature check. See install-lock.ts.
        const verdict = databaseSignatureVerdict(plugin);
        const installLockFile = inspectInstallLock(rootDir, {
          verified: verdict.verified,
          signerKeyId: verdict.signerKeyId,
        });
        report.signature = { ...verdict, installLockFile };
        // Surfaced as an issue, not swallowed: a file that disagrees with the authority is a
        // finding in its own right, and the operator reading `issues` is the one who needs it.
        if (installLockFile.status === 'tampering') {
          issues.push(
            `install.lock.json in the extraction root contradicts the database (claims signatureVerified=${String(installLockFile.claimedSignatureVerified)}, signerKeyId=${JSON.stringify(installLockFile.claimedSignerKeyId)}; database says verified=${String(verdict.verified)}, signerKeyId=${JSON.stringify(verdict.signerKeyId)}). Archive-supplied, treat as tampering.`,
          );
        } else if (installLockFile.present) {
          issues.push(
            `Unexpected install.lock.json in the extraction root (${describeInstallLock(installLockFile)}). Nothing in this server writes that file; it came from the archive and is not a verification result.`,
          );
        }
        if (signerNoLongerTrusted(verdict) && verdict.signerKey) {
          const when = verdict.signerKey.revokedAt ? ` at ${verdict.signerKey.revokedAt}` : '';
          issues.push(
            `Installed under signing key ${JSON.stringify(verdict.signerKeyId)}, which is ${verdict.signerKey.state}${when}. ` +
              'The install-time verification no longer stands for a key the trust store has withdrawn; reassess this plugin.',
          );
        }
        return buildJsonResponse(report);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_store_install',
    description: 'Install a plugin from an HTTP(S) URL or local file path.',
    inputSchema: InstallInputShape,
    annotations: InstallAnnotations,
    handler: async (args, extra?: CallerExtra) => {
      try {
        const source =
          typeof args.url === 'string' && args.url
            ? args.url
            : typeof args.filePath === 'string'
              ? args.filePath
              : undefined;
        if (!source) {
          return buildErrorResponse('Either url or filePath is required');
        }
        const result = await getPluginManager().install(source, {
          actor: actorFrom(extra),
          autoActivate: args.autoLoad === true,
          pluginId: typeof args.pluginId === 'string' ? args.pluginId : undefined,
          checksum: typeof args.checksum === 'string' ? args.checksum : undefined,
          checksumAlgorithm: typeof args.checksumAlgorithm === 'string' ? args.checksumAlgorithm : undefined,
          signature: typeof args.signature === 'string' ? args.signature : undefined,
          publicKey: typeof args.publicKey === 'string' ? args.publicKey : undefined,
          signatureAlgorithm:
            args.signatureAlgorithm === 'Ed25519' || args.signatureAlgorithm === 'RSA-SHA256'
              ? args.signatureAlgorithm
              : undefined,
        });
        return buildJsonResponse(result);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_store_remove',
    description: 'Uninstall a plugin by ID.',
    inputSchema: RemoveInputShape,
    annotations: RemoveAnnotations,
    handler: async ({ pluginId }, extra?: CallerExtra) => {
      try {
        return buildJsonResponse(await getPluginManager().uninstall(pluginId, { actor: actorFrom(extra) }));
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_store_show',
    description:
      'Show detailed metadata for a plugin: manifest, license and maintainers as its author declares them, capabilities, and database-recorded signature status.',
    inputSchema: ShowInputShape,
    annotations: ReadAnnotations,
    handler: async ({ pluginId, response_format }) => {
      try {
        const plugin = getPlugin(pluginId);
        if (!plugin) {
          return buildErrorResponse(`Plugin not found: ${pluginId}`);
        }
        const rootDir = getExtractionPath(plugin.id, plugin.name, plugin.version);
        // The `lock` field this used to emit was the raw parse of an archive-supplied
        // install.lock.json, presented beside the manifest as if it were install provenance. It is
        // replaced by the database verdict plus a clearly-labelled description of the file, which
        // reports the claims WITHOUT rendering the attacker's own text back at the operator.
        const signature = databaseSignatureVerdict(plugin);
        const installLockFile = inspectInstallLock(rootDir, {
          verified: signature.verified,
          signerKeyId: signature.signerKeyId,
        });
        const data = {
          id: plugin.id,
          name: plugin.name,
          version: plugin.version,
          lifecycle_state: plugin.lifecycle_state,
          is_builtin: plugin.is_builtin,
          installed_at: plugin.installed_at,
          declaredByAuthor: declaredByAuthor(plugin.manifest),
          manifest: plugin.manifest,
          signature,
          installLockFile,
          capabilities: {
            tools: plugin.manifest.capabilities?.tools ?? [],
            resources: plugin.manifest.capabilities?.resources ?? [],
            prompts: plugin.manifest.capabilities?.prompts ?? [],
          },
        };
        return buildTextResponse(data, JSON.stringify(data, null, 2), response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_store_rescan',
    description: 'Recompute dist hash for a plugin and compare with the declared value.',
    inputSchema: RescanInputShape,
    annotations: ReadAnnotations,
    handler: async ({ pluginId, response_format }) => {
      try {
        const plugin = getPlugin(pluginId);
        if (!plugin) {
          return buildErrorResponse(`Plugin not found: ${pluginId}`);
        }
        if (!plugin.manifest.dist?.hash) {
          return buildErrorResponse('Plugin missing dist metadata');
        }
        const rootDir = getExtractionPath(plugin.id, plugin.name, plugin.version);
        const distDir = path.join(rootDir, 'dist');
        if (!fs.existsSync(distDir)) {
          return buildErrorResponse(`dist directory not found: ${distDir}`);
        }
        const check = checkDistHash(plugin.manifest.dist.hash, distDir);
        const issues = [...check.issues, ...(plugin.is_builtin ? [] : rootLayoutIssues(rootDir))];
        const data = {
          pluginId: plugin.id,
          recomputed: check.walked
            ? { hash: check.walked.hash, fileCount: check.walked.fileCount, totalBytes: check.walked.totalBytes }
            : null,
          declared: check.declared,
          match: check.match,
          ...(check.code ? { code: check.code } : {}),
          ...(issues.length ? { issues } : {}),
        };
        return buildTextResponse(data, JSON.stringify(data, null, 2), response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_store_security_report',
    description: 'Show an aggregated security report across all installed plugins.',
    inputSchema: ListInputShape,
    annotations: ReadAnnotations,
    handler: async ({ response_format }) => {
      try {
        const plugins = getAllPlugins();
        const details = plugins.map((plugin) => {
          const rootDir = getExtractionPath(plugin.id, plugin.name, plugin.version);
          // `lockVerified` used to be this report's signed/unsigned column, read out of an
          // install.lock.json inside the plugin's own extracted archive. A plugin shipping
          // {"signatureVerified": true} counted itself as signed in the operator's security
          // report. The column is now the database row; the file is a separate finding.
          const signature = databaseSignatureVerdict(plugin);
          const installLockFile = inspectInstallLock(rootDir, {
            verified: signature.verified,
            signerKeyId: signature.signerKeyId,
          });
          return {
            id: plugin.id,
            state: plugin.lifecycle_state,
            dependenciesPolicy: plugin.manifest.dependenciesPolicy || 'unspecified',
            permissions: plugin.manifest.permissions || {},
            signatureSource: signature.source,
            signatureVerified: signature.verified,
            signerKeyId: signature.signerKeyId,
            signerKey: signature.signerKey,
            signerNoLongerTrusted: signerNoLongerTrusted(signature),
            installLockFile,
            manifestVersion: plugin.manifest.manifestVersion || 'unknown',
          };
        });
        const data = {
          totalPlugins: plugins.length,
          activePlugins: plugins.filter((plugin) => plugin.lifecycle_state === 'active').length,
          // EFFECTIVE values, computed the way enforcement computes them. The report used to read
          // REQUIRE_SIGNATURES alone, in a narrower dialect than the install path, so
          // PLUGIN_REQUIRE_SIGNED=true or REQUIRE_SIGNATURES=yes was enforced and reported off.
          // `REQUIRE_SIGNATURES` is on when either of its two names is; `STRICT_CAPABILITIES`
          // likewise.
          policies: effectivePolicies(),
          pluginDetails: details,
          summary: {
            signatureSource: 'database' as const,
            unsignedPlugins: details.filter((detail) => !detail.signatureVerified).length,
            // Verified at install against a key since revoked (or no longer provably trusted). Counted
            // apart from unsignedPlugins: these were signed, and that is exactly why they need a look.
            pluginsWithUntrustedSigner: details.filter((detail) => detail.signerNoLongerTrusted).length,
            nonV2Plugins: details.filter((detail) => detail.manifestVersion !== '2').length,
            // The forgery count is a first-class line in this report. An operator scanning the
            // summary should see "three archives are claiming signatures the database never
            // recorded" without having to read every plugin's detail block.
            pluginsWithUnexpectedInstallLock: details.filter((detail) => detail.installLockFile.present).length,
            pluginsWithContradictoryInstallLock: details.filter(
              (detail) => detail.installLockFile.status === 'tampering',
            ).length,
          },
        };
        return buildTextResponse(data, JSON.stringify(data, null, 2), response_format);
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
];

/**
 * `services` is OPTIONAL so the authoring API is unchanged: createPlugin(server) still registers every
 * tool. Without it, each tool that needs the host answers with an error saying so.
 */
export async function createPlugin(server: McpServer, services?: HostServices): Promise<void> {
  setHostServices(services);
  for (const tool of toolDefinitions) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      },
      tool.handler as unknown as Parameters<typeof server.registerTool>[2],
    );
  }
}
