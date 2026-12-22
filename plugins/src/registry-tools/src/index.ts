import { createHash, createPublicKey } from 'node:crypto';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodRawShape } from 'zod';

import { actorFrom, type CallerExtra } from './caller';
import { parseEnvFlag } from './env-flag';
import { getPluginDb, getPluginManager, type CapabilityKind, setHostServices } from './host-adapter';
import type { HostServices } from './host-adapter';
import type { CapabilityStateRecord, MarketplacePlugin, TrustedKeyListing } from './types';
import {
  buildErrorResponse,
  buildJsonResponse,
  buildTextResponse,
  getErrorMessage,
  type ResponseFormat,
  type ToolResponse,
} from './shared';
import {
  AuditLogInputShape,
  CapabilityGateInputShape,
  InstallInputShape,
  InstallPackageInputShape,
  ListPluginsInputShape,
  ListSigningKeysInputShape,
  OpenReadAnnotations,
  PluginIdInputShape,
  ReadAnnotations,
  ReadOnlyResponseInputShape,
  RemoveAnnotations,
  RevokeSigningKeyInputShape,
  SearchMarketplaceInputShape,
  SigningKeyInputShape,
  TrustStoreWriteAnnotations,
  UpdateInputShape,
  WriteAnnotations,
} from './types';

type ToolRegistration = {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  annotations: Record<string, unknown>;
  handler: (...args: any[]) => Promise<ToolResponse>;
};

function paginateResults<T>(
  items: T[],
  limit = 50,
  offset = 0,
): {
  total_count: number;
  count: number;
  offset: number;
  limit: number;
  has_more: boolean;
  next_offset: number | null;
  items: T[];
} {
  const total = items.length;
  const page = items.slice(offset, offset + limit);
  const hasMore = offset + limit < total;
  return {
    total_count: total,
    count: page.length,
    offset,
    limit,
    has_more: hasMore,
    next_offset: hasMore ? offset + limit : null,
    items: page,
  };
}

/**
 * One plugin's line, plus whatever the operator needs to see under it.
 *
 * Two rules, and the first is the reason this exists at all:
 *
 * A GATED capability is ALWAYS shown, flag or no flag. Disabling a tool used to leave no trace in
 * any listing — the same invisibility that once hid a credential's TLS posture. State nobody can
 * see where they would look for it might as well not be recorded.
 *
 * An UNGATED plugin adds nothing unless asked. Expanding all eleven prints ~85 capabilities to
 * say that nothing is unusual, which buries the one line that matters. No deviation, no output —
 * so a plugin carrying a deviation is the only thing that grows.
 */
function renderPluginEntry(
  plugin: { id: string; name: string; version: string; lifecycle_state: string; is_builtin: boolean },
  capabilities: CapabilityStateRecord[],
  includeCapabilities: boolean,
): string {
  const header = `**${plugin.name}@${plugin.version}** [${plugin.lifecycle_state}]${plugin.is_builtin ? ' *(built-in)*' : ''}`;
  const mine = capabilities.filter((capability) => capability.pluginId === plugin.id);
  const gated = mine.filter((capability) => !capability.enabled);
  const lines: string[] = [];

  if (gated.length > 0) {
    const byKind = ['tool', 'resource', 'prompt']
      .map((kind) => {
        const names = gated.filter((capability) => capability.kind === kind).map((capability) => capability.name);
        return names.length
          ? `${names.length} ${kind}${names.length === 1 ? '' : 's'} disabled: ${names.join(', ')}`
          : null;
      })
      .filter((entry): entry is string => entry !== null);
    lines.push(`  - ⚠ ${byKind.join('; ')}`);
  }

  if (includeCapabilities && mine.length > 0) {
    for (const kind of ['tool', 'resource', 'prompt']) {
      const ofKind = mine.filter((capability) => capability.kind === kind);
      if (ofKind.length === 0) {
        continue;
      }
      // `active` is the plugin's lifecycle, not the gate. Ticking a capability of an inactive
      // plugin would claim it is served when nothing can call it, so the two flags stay distinct
      // right through to the glyph.
      const rendered = ofKind
        .map((capability) => `${capability.name} ${!capability.enabled ? '✗' : capability.active ? '✓' : '—'}`)
        .join(' · ');
      lines.push(`  - ${kind}s: ${rendered}`);
    }
    if (mine.some((capability) => !capability.active)) {
      lines.push('  - _— = registered but not currently served: the plugin itself is not active_');
    }
  }

  return [header, ...lines].join('\n');
}

function renderDisabled(label: string, names: string[]): string {
  return names.length ? `- ${label}: ${names.join(', ')}` : `- ${label}: none`;
}

/**
 * Both gate tools, so the enable and disable paths cannot drift in how they report.
 *
 * The markdown deliberately leads with what is still SERVED rather than a bare success line. A
 * gate change that no live server could honour still returns `enabled: false` from the database —
 * the row really was written — and a caller reading only that would believe the tool is off while
 * clients keep calling it. gateFailures names every target that is still serving it.
 */
async function gateCapability(
  pluginId: string,
  kind: CapabilityKind,
  name: string,
  isEnabled: boolean,
  responseFormat: ResponseFormat,
  actor: string,
): Promise<ToolResponse> {
  try {
    const result = await getPluginManager().setCapabilityEnabled(pluginId, kind, name, isEnabled, { actor });
    const verb = isEnabled ? 'Enabled' : 'Disabled';
    const failureLines = result.gateFailures.length
      ? [
          '',
          `### ⚠ Still not honoured on ${result.gateFailures.length} target(s)`,
          ...result.gateFailures.map(
            (failure) => `- **${failure.target}** ${failure.kind} \`${failure.name}\`: ${failure.error}`,
          ),
        ]
      : [];

    const markdown = [
      `## ${verb} ${kind} \`${name}\``,
      '',
      `- Plugin: **${result.pluginId}**`,
      `- Live registrations changed: ${result.registrationsGated}`,
      '',
      `### Currently disabled in ${result.pluginId}`,
      renderDisabled('Tools', result.disabled.tools),
      renderDisabled('Resources', result.disabled.resources),
      renderDisabled('Prompts', result.disabled.prompts),
      ...failureLines,
    ].join('\n');

    return buildTextResponse(result, markdown, responseFormat);
  } catch (error) {
    return buildErrorResponse(error);
  }
}

/**
 * The operator's opt-in for changing the trust store over MCP, read by BOTH add_signing_key and
 * revoke_signing_key. One function rather than two copies of the check, so "revoke is gated exactly
 * like add" holds by construction instead of by two lines that happen to agree today.
 *
 * The repository's one boolean rule (env-flag.ts): on for 1/true/yes/on, off for 0/false/no/off,
 * case-insensitive and trimmed, default off. 'false' is the value scripts/server.env.template
 * ships, so a check that only asked whether the variable was set would read an operator's explicit
 * "off" as on. Anything else THROWS rather than reading as off: a mistyped opt-in is refused with a
 * message naming the variable, never quietly treated as either answer. Both callers read this
 * inside their try, so that refusal reaches the caller as an error and the store is untouched.
 */
function runtimeTrustAnchorAllowed(): boolean {
  return parseEnvFlag('MCP_ALLOW_RUNTIME_TRUST_ANCHOR', process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR, false);
}

/**
 * sha256 over the key's SubjectPublicKeyInfo DER, which is what
 * `openssl pkey -pubin -outform DER | sha256sum` prints, so a row can be matched against the
 * publisher's key without comparing PEM by eye.
 *
 * Null when the stored PEM does not parse. A row provisioned out of band was never checked by a
 * schema, and one bad row must not hide the rest of the store from the operator looking for it.
 */
function spkiFingerprint(publicKeyPem: unknown): string | null {
  if (typeof publicKeyPem !== 'string') {
    return null;
  }
  try {
    const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
    return `sha256:${createHash('sha256').update(der).digest('hex')}`;
  } catch {
    return null;
  }
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function toKeyListing(row: Record<string, unknown>): TrustedKeyListing {
  return {
    key_id: String(row.id ?? ''),
    key_type: nullableString(row.key_type),
    algorithm: nullableString(row.algorithm),
    owner: nullableString(row.owner),
    enterprise_id: nullableString(row.enterprise_id),
    added_at: nullableString(row.added_at),
    added_by: nullableString(row.added_by),
    state: row.is_active === 1 || row.is_active === true ? 'active' : 'revoked',
    revoked_at: nullableString(row.revoked_at),
    revoked_by: nullableString(row.revoked_by),
    revoke_reason: nullableString(row.revoke_reason),
    fingerprint: spkiFingerprint(row.public_key_pem),
  };
}

/**
 * Every stored string goes through JSON.stringify. Rows written by the tools are bounded and free of
 * control characters, but the seed and anything inserted on the host never passed those schemas, and
 * an ESC sequence in an owner would rewrite the terminal of whoever lists the store.
 */
function renderKeyListing(key: TrustedKeyListing): string {
  const q = (value: string | null) => JSON.stringify(value);
  const lines = [
    `- **${q(key.key_id)}** ${key.state} · ${q(key.key_type)} · ${q(key.algorithm)} · owner ${q(key.owner)}` +
      (key.enterprise_id === null ? '' : ` · enterprise ${q(key.enterprise_id)}`),
    `  - fingerprint: ${key.fingerprint ?? 'none: the stored public key does not parse, so no signature verifies against it'}`,
    `  - added ${q(key.added_at)} by ${q(key.added_by)}`,
  ];
  if (key.state === 'revoked') {
    lines.push(`  - revoked ${q(key.revoked_at)} by ${q(key.revoked_by)}: ${q(key.revoke_reason)}`);
  }
  return lines.join('\n');
}

/** Catalogue text is author-supplied: one line, no control characters, and bounded. */
function catalogueText(value: unknown, max = 300): string {
  const text = String(value ?? '')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function renderPermissions(declared: MarketplacePlugin['declaredPermissions']): string {
  if (!declared) {
    return 'none declared';
  }
  const labels = { network: 'network', fsRead: 'file read', exec: 'run programs' } as const;
  return (Object.keys(labels) as Array<keyof typeof labels>)
    .filter((key) => declared[key] !== undefined)
    .map((key) => `${labels[key]} ${declared[key] ? 'yes' : 'no'}`)
    .join(', ');
}

/** What a person needs to say yes or no to one release, and what the agent needs to install it. */
function renderSearchHit(plugin: MarketplacePlugin & { installed: string | null }): string {
  const counts = plugin.capabilities;
  return [
    `- **${catalogueText(plugin.name)}** v${catalogueText(plugin.version)}: ${catalogueText(plugin.description)}`,
    `  - signed by: ${plugin.signedBy ?? 'no signer reported'} (the catalogue's word; checked at install) · author: ${catalogueText(plugin.author) || 'unknown'}`,
    `  - declared permissions, not verified: ${renderPermissions(plugin.declaredPermissions)}`,
    ...(counts ? [`  - ${counts.tools} tools, ${counts.resources} resources, ${counts.prompts} prompts`] : []),
    `  - ${plugin.installed ? `already installed as ${plugin.installed}` : plugin.downloadUrl ? `download: ${plugin.downloadUrl}` : 'no download available'}`,
  ].join('\n');
}

const toolDefinitions: ToolRegistration[] = [
  {
    name: 'mcp_od_registry_list_plugins',
    description: 'List all installed plugins and their lifecycle state.',
    inputSchema: ListPluginsInputShape,
    annotations: ReadAnnotations,
    handler: async ({ filter_state, include_capabilities, limit, offset, response_format }) => {
      try {
        const plugins = getPluginManager().list(filter_state === 'all' ? {} : { state: filter_state });
        const paginated = paginateResults(plugins, limit, offset);
        // Only the page's plugins, and only one query for all of them — not one per plugin.
        const capabilities = getPluginDb().getCapabilityStates(paginated.items.map((plugin) => plugin.id));
        const markdownLines = paginated.items.map((plugin) =>
          renderPluginEntry(plugin, capabilities, Boolean(include_capabilities)),
        );

        // The structured half carries the capability states unconditionally. The flag governs how
        // much MARKDOWN an operator has to read; withholding the data from a machine consumer that
        // asked for json would just make it issue a second call.
        return buildTextResponse(
          { ...paginated, capabilities },
          `## Installed Plugins (${paginated.total_count})\n${markdownLines.join('\n') || 'No plugins installed'}`,
          response_format,
        );
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_registry_list_available',
    description: 'Fetch list of plugins available from the marketplace.',
    inputSchema: ReadOnlyResponseInputShape,
    annotations: OpenReadAnnotations,
    handler: async ({ response_format }) => {
      try {
        const available = await getPluginManager().listAvailableFromMarketplace();
        const markdownLines = available.map(
          (plugin) => `- **${plugin.name}** v${plugin.version}: ${plugin.description || ''}`,
        );
        return buildTextResponse(
          { count: available.length, plugins: available },
          `## Available from Marketplace (${available.length})\n${markdownLines.join('\n')}`,
          response_format,
        );
      } catch (error) {
        return buildErrorResponse(`Marketplace error: ${getErrorMessage(error)}`);
      }
    },
  },
  {
    name: 'mcp_od_registry_search',
    description:
      'Search the marketplace for packages to add to this server, by name or by what they do. Each match ' +
      'shows its version, signer, author, the permissions its author declares, its download URL and ' +
      'whether it is already installed. Installs nothing.',
    inputSchema: SearchMarketplaceInputShape,
    annotations: OpenReadAnnotations,
    handler: async ({ limit, query, response_format }) => {
      try {
        const manager = getPluginManager();
        const result = await manager.searchMarketplace(query, limit);
        const installed = new Map(manager.list().map((plugin) => [plugin.name, plugin.id]));
        const plugins = result.plugins.map((plugin) => ({ ...plugin, installed: installed.get(plugin.name) ?? null }));
        const heading = `## Marketplace matches for "${catalogueText(query)}" (${plugins.length} of ${result.total})`;
        const body = plugins.length
          ? plugins.map(renderSearchHit).join('\n')
          : `No match among ${result.catalogueSize} packages. mcp_od_registry_list_available lists them all.`;
        return buildTextResponse({ ...result, count: plugins.length, plugins }, `${heading}\n${body}`, response_format);
      } catch (error) {
        return buildErrorResponse(`Marketplace error: ${getErrorMessage(error)}`);
      }
    },
  },
  {
    name: 'mcp_od_registry_install_package',
    description:
      'Install a marketplace package by name and version, as mcp_od_registry_search reports them. ' +
      'An installed plugin runs inside this server with its access, so first show the user the signer ' +
      'and declared permissions and get their yes. The signature is checked against the trust store of ' +
      'this server, and the bundle must be the named package. Not activated unless auto_activate is true.',
    inputSchema: InstallPackageInputShape,
    annotations: WriteAnnotations,
    handler: async ({ auto_activate, name, version }, extra?: CallerExtra) => {
      try {
        const result = await getPluginManager().installFromMarketplace(name, version, {
          actor: actorFrom(extra),
          autoActivate: auto_activate,
        });
        return buildJsonResponse({ message: `Installed ${name}@${version}`, ...result });
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_registry_install',
    description: 'Install a plugin from a marketplace URL or local file path.',
    inputSchema: InstallInputShape,
    annotations: WriteAnnotations,
    handler: async ({ auto_activate, source }, extra?: CallerExtra) => {
      try {
        const result = await getPluginManager().install(source, {
          actor: actorFrom(extra),
          autoActivate: auto_activate,
        });
        return buildJsonResponse({
          message: `Installed ${String((result as Record<string, unknown>).pluginId ?? '')}${auto_activate ? ' and activated' : ''}`,
          ...result,
        });
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_registry_activate',
    description: 'Activate an installed plugin.',
    inputSchema: PluginIdInputShape,
    annotations: WriteAnnotations,
    handler: async ({ plugin_id }, extra?: CallerExtra) => {
      try {
        const result = await getPluginManager().activate(plugin_id, { actor: actorFrom(extra) });
        return buildJsonResponse({ message: `Activated ${plugin_id}`, ...result });
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_registry_deactivate',
    description: 'Deactivate an active plugin while keeping it installed.',
    inputSchema: PluginIdInputShape,
    annotations: RemoveAnnotations,
    handler: async ({ plugin_id }, extra?: CallerExtra) => {
      try {
        const result = await getPluginManager().deactivate(plugin_id, { actor: actorFrom(extra) });
        return buildJsonResponse({ message: `Deactivated ${plugin_id}`, ...result });
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_registry_disable_capability',
    description:
      'Stop serving ONE named tool, resource or prompt while the rest of its plugin keeps running. ' +
      'The capability disappears from tools/list and calls to it are rejected, on every connected ' +
      'session and on sessions that connect later. Persisted, so it survives a restart.',
    inputSchema: CapabilityGateInputShape,
    annotations: RemoveAnnotations,
    handler: async ({ kind, name, plugin_id, response_format }, extra?: CallerExtra) =>
      gateCapability(plugin_id, kind, name, false, response_format, actorFrom(extra)),
  },
  {
    name: 'mcp_od_registry_enable_capability',
    description:
      'Serve a tool, resource or prompt that was previously disabled with mcp_od_registry_disable_capability.',
    inputSchema: CapabilityGateInputShape,
    annotations: WriteAnnotations,
    handler: async ({ kind, name, plugin_id, response_format }, extra?: CallerExtra) =>
      gateCapability(plugin_id, kind, name, true, response_format, actorFrom(extra)),
  },
  {
    name: 'mcp_od_registry_update',
    description: 'Install a new plugin version and hot-swap it for the running version.',
    inputSchema: UpdateInputShape,
    annotations: WriteAnnotations,
    handler: async ({ plugin_name, source }, extra?: CallerExtra) => {
      try {
        const result = await getPluginManager().update(plugin_name, source, { actor: actorFrom(extra) });
        return buildJsonResponse({ message: `Hot-swapped ${plugin_name}`, ...result });
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_registry_audit_log',
    description: 'Retrieve the lifecycle audit log for a specific plugin.',
    inputSchema: AuditLogInputShape,
    annotations: ReadAnnotations,
    handler: async ({ limit, plugin_id, response_format }) => {
      try {
        const entries = getPluginDb().getAuditLog(plugin_id, limit);
        const markdownLines = entries.map(
          (entry) =>
            `- **${entry.event}** by ${entry.actor} at ${entry.occurred_at}${entry.detail ? `: ${entry.detail}` : ''}`,
        );
        return buildTextResponse(
          { plugin_id, count: entries.length, entries },
          `## Audit Log: ${plugin_id}\n${markdownLines.join('\n') || 'No entries'}`,
          response_format,
        );
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_registry_list_signing_keys',
    description:
      'List the signing keys this server trusts for plugin signature verification, and the ones it ' +
      'has stopped trusting: who added each key, and when, by whom and why a key was revoked. ' +
      "Each key's fingerprint is sha256 over its SPKI DER, comparable with " +
      '`openssl pkey -pubin -outform DER | sha256sum`. Read-only; not gated by ' +
      'MCP_ALLOW_RUNTIME_TRUST_ANCHOR, because it changes nothing.',
    inputSchema: ListSigningKeysInputShape,
    annotations: ReadAnnotations,
    handler: async ({ include_revoked, response_format }) => {
      try {
        const all = getPluginDb().listTrustedKeyRecords().map(toKeyListing);
        const activeCount = all.filter((key) => key.state === 'active').length;
        const revokedCount = all.length - activeCount;
        const keys = include_revoked ? all : all.filter((key) => key.state === 'active');

        // The counts cover the whole store even when revoked rows are hidden, so hiding them never
        // reads as there being none.
        const hidden = include_revoked || revokedCount === 0 ? '' : ` (${revokedCount} revoked not shown)`;
        const markdown = [
          `## Trusted Signing Keys: ${activeCount} active, ${revokedCount} revoked${hidden}`,
          ...(activeCount === 0 ? ['⚠ No active key: every install that is not a builtin will be refused.'] : []),
          ...keys.map(renderKeyListing),
        ].join('\n');

        return buildTextResponse(
          { count: keys.length, active_count: activeCount, revoked_count: revokedCount, keys },
          markdown,
          response_format,
        );
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_registry_add_signing_key',
    description:
      'Add a signing key to trust for plugin signature verification. ' +
      'Disabled by default: this is a trust-anchor operation and is only permitted when the ' +
      'operator sets MCP_ALLOW_RUNTIME_TRUST_ANCHOR=true. Prefer provisioning trust anchors ' +
      'out of band (env/CLI/file).',
    inputSchema: SigningKeyInputShape,
    annotations: TrustStoreWriteAnnotations,
    handler: async ({ algorithm, enterprise_id, key_id, key_type, owner, public_key_pem }, extra?: CallerExtra) => {
      try {
        // A caller who can add a trusted key can sign a malicious plugin and defeat signature
        // enforcement. Refuse unless an operator has explicitly opted in out of band. Inside the
        // try: an unreadable opt-in throws, and that must come back as a refusal, not a crash.
        if (!runtimeTrustAnchorAllowed()) {
          return buildErrorResponse(
            'Adding a trusted signing key at runtime is disabled. Set MCP_ALLOW_RUNTIME_TRUST_ANCHOR=true ' +
              'to permit it, or provision trust anchors out of band.',
          );
        }
        // No `?? 'enterprise'` here: the SDK hands this handler PARSED arguments, so the schema's
        // default has already applied. A fallback could only run if that default were lost, and then
        // it would hide the loss rather than surface it.
        getPluginDb().insertTrustedKey({
          id: key_id,
          key_type,
          algorithm,
          public_key_pem,
          owner,
          enterprise_id: enterprise_id || null,
          added_at: new Date().toISOString(),
          added_by: actorFrom(extra),
        });
        return buildJsonResponse({
          key_id,
          key_type,
          owner,
          message: `Trusted signing key added: ${key_id}`,
        });
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
  {
    name: 'mcp_od_registry_revoke_signing_key',
    description:
      'Withdraw trust from a signing key id: signatures naming that id stop verifying for every future install. ' +
      'The same public key trusted under another id still verifies, so revoke every id it is held under. ' +
      'Does NOT uninstall or deactivate plugins already installed under the key — assess those separately. ' +
      'Cannot be undone over MCP: nothing reinstates a revoked key, and re-adding the same id is refused. ' +
      'That includes vibeforge-primary-v1, which a restart does not restore either, because the startup ' +
      'seed skips an id that already exists. ' +
      'A trust-anchor operation, disabled unless the operator sets MCP_ALLOW_RUNTIME_TRUST_ANCHOR=true, ' +
      'because a caller who can revoke the marketplace key can refuse every marketplace install.',
    inputSchema: RevokeSigningKeyInputShape,
    annotations: RemoveAnnotations,
    handler: async ({ key_id, reason }, extra?: CallerExtra) => {
      try {
        // Gated by the same runtimeTrustAnchorAllowed() as add_signing_key. Revoking reduces trust, which
        // sounds safe, but a caller who can withdraw the key the marketplace signs with can make every
        // marketplace install fail — a denial of service through the trust store. Same operator opt-in,
        // same out-of-band preference, and inside the try for the same reason as add.
        if (!runtimeTrustAnchorAllowed()) {
          return buildErrorResponse(
            'Revoking a trusted signing key at runtime is disabled. Set MCP_ALLOW_RUNTIME_TRUST_ANCHOR=true ' +
              'to permit it, or run scripts/revoke-signing-key.js on the host.',
          );
        }
        const db = getPluginDb();
        const before = db.getTrustedKeyRecord(key_id);
        if (!before) {
          return buildErrorResponse(`No trusted key with id ${JSON.stringify(key_id)}. Nothing was changed.`);
        }
        if (!before.is_active) {
          // JSON.stringify, not interpolation: the stored reason may predate the bounds on it, or have
          // been written by the host script before it shared them, and is echoed to whoever asks.
          return buildErrorResponse(
            `Key ${JSON.stringify(key_id)} was already revoked at ${JSON.stringify(before.revoked_at)} ` +
              `by ${JSON.stringify(before.revoked_by ?? null)}: ` +
              `${JSON.stringify(before.revoke_reason)}. Nothing was changed — the original reason is kept.`,
          );
        }
        if (!db.revokeTrustedKey(key_id, reason, actorFrom(extra))) {
          return buildErrorResponse(`Revocation of ${JSON.stringify(key_id)} reported no change. Nothing was written.`);
        }
        const after = db.getTrustedKeyRecord(key_id);
        return buildJsonResponse({
          key_id,
          key_type: after?.key_type ?? null,
          revoked_at: after?.revoked_at ?? null,
          revoke_reason: after?.revoke_reason ?? null,
          revoked_by: after?.revoked_by ?? null,
          message:
            `Revoked ${key_id}. Signatures naming this key id no longer verify; if the same public key is ` +
            'trusted under another id, signatures naming that id still do. ' +
            'Plugins already installed under it are untouched and still running — assess them separately.',
        });
      } catch (error) {
        return buildErrorResponse(error);
      }
    },
  },
];

/**
 * `services` is OPTIONAL so the authoring API is unchanged: createPlugin(server) still works, and
 * the other nine builtins are untouched. When the loader supplies it, this plugin stops reaching
 * into the host build at tool-call time — which is what removes its --allow-addons requirement.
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
