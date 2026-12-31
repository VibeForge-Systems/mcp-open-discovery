import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import type {
  AddTrustedKeyInput,
  PluginAuditEntry,
  PluginAuditEvent,
  PluginExtractionRecord,
  PluginLifecycleState,
  PluginManifestV2,
  PluginRecord,
  PluginSummary,
  PluginSourceType,
  SignerType,
  TrustedSigningKey,
  TrustedSigningKeyRow,
  TrustedKeySummary,
} from '../../types';
import { appPath, resolveDataDir } from '../../runtime/app-root';
import { booleanEnv } from '../../runtime/boolean-env';
import {
  findShippedSigningKey,
  isSamePublicKey,
  SHIPPED_SIGNING_KEYS,
  signatureCoverageOf,
  type ShippedSigningKey,
} from '../integrity/shipped-signing-keys';
import { auditMaxRows } from '../integrity/archive-limits';
import { assertSigningKeyMatches } from '../integrity/signing-key';

const DATA_DIR = resolveDataDir();
const DB_PATH = process.env.PLUGIN_DB_PATH || path.join(DATA_DIR, 'plugin_store.db');
// The build copy beside this module first (scripts/copy-build-assets.js puts it there), then the
// source tree for a process running src/ directly. Both are app-tree reads, so the second is anchored
// at the app root and not at the working directory, which is where it used to resolve.
const SCHEMA_PATH_CANDIDATES = [path.join(__dirname, 'schema.sql'), appPath('src', 'plugins', 'db', 'schema.sql')];

let db: Database.Database | null = null;

export interface InsertPluginInput {
  id: string;
  name: string;
  version: string;
  manifest_json: string;
  dist_hash: string;
  bundle_size_bytes: number;
  signature_data: string | null;
  signature_verified: 0 | 1;
  signer_key_id: string | null;
  signer_type: SignerType;
  lifecycle_state: PluginLifecycleState;
  is_builtin: 0 | 1;
  installed_at: string;
  installed_by: string;
  source_url: string | null;
  source_type: PluginSourceType;
  previous_version_id?: string | null;
  update_pending?: 0 | 1;
}

export type ActivePluginRecord = Pick<PluginRecord, 'id' | 'name' | 'version' | 'manifest_json'>;

function ensureParentDirectory(filePath: string): void {
  const directory = path.dirname(filePath);
  if (!fs.existsSync(directory)) {
    // Private: with the defaults this is DATA_DIR, which also holds the credential store and its key.
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
}

function resolveSchemaPath(): string {
  const schemaPath = SCHEMA_PATH_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!schemaPath) {
    throw new Error(`Unable to locate plugin schema.sql. Tried: ${SCHEMA_PATH_CANDIDATES.join(', ')}`);
  }
  return schemaPath;
}

const DEFAULT_VIBEFORGE_KEY_ID = 'vibeforge-primary-v1';

/**
 * THE OUT-OF-BAND TRUST ANCHOR: the key an operator provisions through the environment, seeded on
 * every open of the plugin database.
 *
 * The id is configurable because the signature names it. verifySignatures looks a key up by the
 * `keyId` the manifest carries, exactly, so a key stored under any other id is never consulted. While
 * this was hardcoded to 'vibeforge-primary-v1', the right public key could sit in the trust store and
 * verify nothing: the marketplace signs as `vibeforge-<year>-<nn>`, so every install failed with "No
 * valid signature", and no second id could ever be seeded, which left rotation no out-of-band path.
 * Unset, it is still 'vibeforge-primary-v1', so a deployment that never sets it is unchanged.
 *
 * Literal `\n` escapes are decoded because scripts/server.env.template tells operators to write the
 * PEM that way, and systemd's EnvironmentFile hands a double-quoted `\n` through as a backslash and an
 * `n`. Node cannot parse that — measured: `DECODER routines::unsupported` on every verification. A PEM
 * is base64 between header lines and never contains a backslash, so the decode cannot alter a key
 * written with real newlines.
 *
 * A key that still will not parse, or is not Ed25519 (the algorithm the row below records), is NOT
 * inserted. An id that already exists is skipped, so a broken row would be permanent: correcting the
 * environment would never repair it. Refusing it here leaves the id free for the corrected value on
 * the next start. It does not throw either — this runs inside getDb(), and one bad trust anchor must
 * not take the whole plugin subsystem down with it.
 *
 * The id of a key this server ships with is refused for any other key: a row under it would stand in
 * for the shipped one (signingKeyRecord), and VibeForge's own plugins would stop verifying.
 *
 * An existing id is left alone whatever the PEM now says. Rotation is a NEW id: the old row stays
 * trusted until it is revoked (scripts/revoke-signing-key.js), which is the overlap a rotation needs.
 */
function seedBuiltinSigningKeys(database: Database.Database): void {
  const rawPem = process.env.VIBEFORGE_PUBLIC_KEY_PEM;
  if (!rawPem) {
    return;
  }
  const keyId = process.env.VIBEFORGE_PUBLIC_KEY_ID?.trim() || DEFAULT_VIBEFORGE_KEY_ID;
  const publicKeyPem = rawPem.replace(/\\n/g, '\n');

  const existing = database
    .prepare('SELECT public_key_pem, is_active FROM trusted_signing_keys WHERE id = ?')
    .get(keyId) as Pick<TrustedSigningKeyRow, 'public_key_pem' | 'is_active'> | undefined;

  if (existing) {
    // Left alone, and SAID when it is not the key the environment asks for: the operator otherwise
    // believes this server trusts one key while it trusts another, or none.
    const difference = !isSamePublicKey(existing.public_key_pem, publicKeyPem)
      ? `the trust store holds another key under that id${existing.is_active ? ', and trusts it' : ', revoked'}`
      : existing.is_active
        ? null
        : 'that key was revoked on this server, and stays revoked';
    if (difference) {
      console.error(
        `[Plugin DB] VIBEFORGE_PUBLIC_KEY_PEM was NOT seeded as trust anchor ${JSON.stringify(keyId)}: ${difference}. ` +
          'mcp_od_registry_list_signing_keys shows who added it. Seed a new key under a new id.',
      );
    }
    return;
  }

  let problem: string | null = null;
  try {
    const keyType = crypto.createPublicKey(publicKeyPem).asymmetricKeyType;
    if (keyType !== 'ed25519') {
      problem = `it is a ${keyType ?? 'unknown'} key, and this anchor is recorded as Ed25519`;
    }
    problem ??= shippedIdProblem(keyId, publicKeyPem);
    problem ??= revokedKeyProblem(database, publicKeyPem);
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  if (problem) {
    console.error(
      `[Plugin DB] VIBEFORGE_PUBLIC_KEY_PEM is not a usable public key, so trust anchor "${keyId}" was NOT ` +
        `seeded and signatures naming it will not verify: ${problem}`,
    );
    return;
  }

  database
    .prepare(
      `
      INSERT INTO trusted_signing_keys
        (id, key_type, algorithm, public_key_pem, owner, added_at, added_by, is_active)
      VALUES (?, 'vibeforge', 'Ed25519', ?, 'VibeForge Systems', ?, 'system', 1)
      `,
    )
    .run(keyId, publicKeyPem, new Date().toISOString());
}

/**
 * Add the per-capability gate column to databases created before it existed.
 *
 * schema.sql is applied on every open, but every statement in it is CREATE TABLE IF NOT EXISTS —
 * which is a no-op against a table that already exists, columns and all. A server upgraded in
 * place therefore keeps the old three-column plugin_tools and every read of is_enabled throws
 * `no such column`, taking the whole plugin subsystem down on boot. Adding the column to
 * schema.sql covers a FRESH install and nothing else; this covers the upgrade.
 *
 * DEFAULT 1 is what makes the backfill free: SQLite fills existing rows with it, so an upgraded
 * server serves exactly the capabilities it served before. A NULL-defaulted column would have
 * silently gated everything off.
 *
 * Reads the actual columns rather than trying the ALTER and catching the error — `duplicate
 * column name` is indistinguishable by type from a real failure, and swallowing it would hide a
 * genuinely broken migration behind a passing boot.
 */
function ensureCapabilityGateColumns(database: Database.Database): void {
  for (const table of ['plugin_tools', 'plugin_resources', 'plugin_prompts']) {
    const columns = database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'is_enabled')) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN is_enabled INTEGER NOT NULL DEFAULT 1`);
    }
  }
}

/**
 * Add trusted_signing_keys.revoked_by to databases created before it existed. The same upgrade gap
 * as ensureCapabilityGateColumns: schema.sql's CREATE TABLE IF NOT EXISTS leaves an existing table
 * as it was. No default, so a key revoked before the column existed reads as NULL — not recorded —
 * rather than as a made-up actor.
 */
function ensureTrustedKeyRevokedByColumn(database: Database.Database): void {
  const columns = database.prepare('PRAGMA table_info(trusted_signing_keys)').all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'revoked_by')) {
    database.exec('ALTER TABLE trusted_signing_keys ADD COLUMN revoked_by TEXT');
  }
}

export function getDb(): Database.Database {
  if (db) {
    return db;
  }

  ensureParentDirectory(DB_PATH);
  db = new Database(DB_PATH);
  db.exec(fs.readFileSync(resolveSchemaPath(), 'utf8'));
  ensureCapabilityGateColumns(db);
  ensureTrustedKeyRevokedByColumn(db);
  seedBuiltinSigningKeys(db);
  return db;
}

export function closeDb(): void {
  if (!db) {
    return;
  }

  db.close();
  db = null;
}

function parseManifest(manifestJson: string): PluginManifestV2 {
  return JSON.parse(manifestJson) as PluginManifestV2;
}

/**
 * Every column of `plugins` but bundle_blob. Releases before this one kept a copy of the whole archive
 * there, which nothing ever read back, and `SELECT *` loaded it on every lifecycle call. New rows store
 * none; an old row keeps its copy, and no query here reads it.
 */
const PLUGIN_COLUMNS =
  'id, name, version, manifest_json, dist_hash, bundle_size_bytes, signature_data, signature_verified, ' +
  'signer_key_id, signer_type, lifecycle_state, is_builtin, activation_count, last_activated, last_deactivated, ' +
  'last_error, installed_at, installed_by, source_url, source_type, previous_version_id, update_pending';

export function insertPlugin(pluginData: InsertPluginInput): void {
  const database = getDb();
  const manifest = parseManifest(pluginData.manifest_json);

  const insertPluginStatement = database.prepare(
    `
    INSERT INTO plugins (
      id, name, version, manifest_json, bundle_blob, dist_hash, bundle_size_bytes,
      signature_data, signature_verified, signer_key_id, signer_type,
      lifecycle_state, is_builtin, installed_at, installed_by, source_url, source_type,
      previous_version_id, update_pending
    ) VALUES (
      @id, @name, @version, @manifest_json, x'', @dist_hash, @bundle_size_bytes,
      @signature_data, @signature_verified, @signer_key_id, @signer_type,
      @lifecycle_state, @is_builtin, @installed_at, @installed_by, @source_url, @source_type,
      @previous_version_id, @update_pending
    )
    `,
  );
  const insertToolStatement = database.prepare(
    'INSERT OR IGNORE INTO plugin_tools (plugin_id, tool_name, tool_title) VALUES (?, ?, ?)',
  );
  const insertResourceStatement = database.prepare(
    'INSERT OR IGNORE INTO plugin_resources (plugin_id, resource_name, uri_template) VALUES (?, ?, ?)',
  );
  const insertPromptStatement = database.prepare(
    'INSERT OR IGNORE INTO plugin_prompts (plugin_id, prompt_name) VALUES (?, ?)',
  );

  const transaction = database.transaction(() => {
    insertPluginStatement.run({
      ...pluginData,
      previous_version_id: pluginData.previous_version_id ?? null,
      update_pending: pluginData.update_pending ?? 0,
    });

    for (const toolName of manifest.capabilities?.tools ?? []) {
      insertToolStatement.run(pluginData.id, toolName, null);
    }
    for (const resourceName of manifest.capabilities?.resources ?? []) {
      insertResourceStatement.run(pluginData.id, resourceName, null);
    }
    for (const promptName of manifest.capabilities?.prompts ?? []) {
      insertPromptStatement.run(pluginData.id, promptName);
    }

    auditLog(pluginData.id, pluginData.name, pluginData.version, 'installed', pluginData.installed_by);
  });

  transaction();
}

/** What last_error holds for an 'error' row whose failure left no message of its own. */
export const UNRECORDED_LAST_ERROR = 'UNRECORDED: no message was recorded for this failure';

/**
 * Set a plugin's lifecycle state, and for 'error' the message that goes with it.
 *
 * An 'error' row ALWAYS carries a message: the type requires one, and the SQL keeps the row's
 * existing message, or writes UNRECORDED_LAST_ERROR, for a caller that passes none. update() used to
 * restore 'error' after a failed update with no detail, which left last_error NULL. Any other state
 * leaves last_error as it was.
 */
export function setPluginLifecycleState(pluginId: string, state: 'error', detail: string): void;
export function setPluginLifecycleState(pluginId: string, state: Exclude<PluginLifecycleState, 'error'>): void;
export function setPluginLifecycleState(pluginId: string, state: PluginLifecycleState, detail?: string): void {
  const database = getDb();
  const now = new Date().toISOString();
  const isActive = state === 'active';
  const errorDetail = state === 'error' && typeof detail === 'string' && detail.trim() !== '' ? detail : null;

  const transaction = database.transaction(() => {
    database
      .prepare(
        `
        UPDATE plugins
        SET lifecycle_state = ?,
            last_activated = CASE WHEN ? = 'active' THEN ? ELSE last_activated END,
            last_deactivated = CASE WHEN ? = 'inactive' THEN ? ELSE last_deactivated END,
            last_error = CASE WHEN ? = 'error' THEN COALESCE(?, last_error, ?) ELSE last_error END,
            activation_count = CASE WHEN ? = 'active' THEN activation_count + 1 ELSE activation_count END
        WHERE id = ?
        `,
      )
      .run(state, state, now, state, now, state, errorDetail, UNRECORDED_LAST_ERROR, state, pluginId);

    setPluginCapabilityActiveState(pluginId, isActive);
  });

  transaction();
}

/**
 * Replace a plugin's capability rows with what it ACTUALLY registered.
 *
 * The rows used to be written once, by insertPlugin, from manifest.capabilities — what a plugin
 * DECLARES, never what it registers — with INSERT OR IGNORE, so nothing was ever removed or
 * corrected. Both directions of that were wrong at once on a live server:
 *
 *   - UNDER-COUNT. An already-installed builtin that gains a tool in an upgrade runs no insert,
 *     because insertPlugin does not run again. mcp_od_credentials_update was registered and
 *     callable while having no row at all.
 *   - OVER-COUNT. openapi-bridge declares three petstore_* tools that only exist when
 *     OPENAPI_BRIDGE_CONFIG points at a spec. Unset, they never register — but they were written
 *     at install and sat there is_active = 1 forever.
 *
 * Everything reading getActiveToolNames() inherited both errors, including the /health tool
 * count, which looked measured and was not.
 *
 * A ROW THE OPERATOR SWITCHED OFF IS KEPT, inactive, when the plugin did not register the name this
 * time. A plugin can register less than usual for one start (openapi-bridge, when a spec cannot be
 * fetched), and the switch has to be there when the name comes back. Switching the name on again makes
 * the row an ordinary one, which the next reconciliation removes.
 *
 * Called from the one place that holds the truth: the captured registration set produced when the
 * plugin is loaded onto the template server.
 */
export function reconcilePluginCapabilities(
  pluginId: string,
  registered: { tools: string[]; resources: string[]; prompts: string[] },
): { toolsAdded: string[]; toolsRemoved: string[] } {
  const database = getDb();

  const before = (
    database.prepare('SELECT tool_name FROM plugin_tools WHERE plugin_id = ?').all(pluginId) as Array<{
      tool_name: string;
    }>
  ).map((row) => row.tool_name);

  const reconcile = (table: string, column: string, names: string[]): void => {
    // Everything starts as not registered, and each registered name is then put back.
    database.prepare(`UPDATE ${table} SET is_active = 0 WHERE plugin_id = ?`).run(pluginId);
    const register = database.prepare(
      `INSERT INTO ${table} (plugin_id, ${column}, is_active) VALUES (?, ?, 1) ` +
        `ON CONFLICT (plugin_id, ${column}) DO UPDATE SET is_active = 1`,
    );
    for (const name of names) {
      register.run(pluginId, name);
    }
    database.prepare(`DELETE FROM ${table} WHERE plugin_id = ? AND is_active = 0 AND is_enabled = 1`).run(pluginId);
  };

  const transaction = database.transaction(() => {
    reconcile('plugin_tools', 'tool_name', registered.tools);
    reconcile('plugin_resources', 'resource_name', registered.resources);
    reconcile('plugin_prompts', 'prompt_name', registered.prompts);
  });

  transaction();

  return {
    toolsAdded: registered.tools.filter((name) => !before.includes(name)),
    toolsRemoved: before.filter((name) => !registered.tools.includes(name)),
  };
}

export type CapabilityKind = 'tool' | 'resource' | 'prompt';

/**
 * The one place a capability kind becomes a table and a column.
 *
 * A frozen lookup, not string interpolation from the caller: `kind` arrives from a tool argument,
 * and every one of these values reaches SQL as raw text because SQLite cannot bind an identifier.
 * Anything not a key here is not a kind, and getCapabilityTable throws rather than building a
 * statement out of whatever was passed.
 */
const CAPABILITY_TABLES: Readonly<Record<CapabilityKind, { table: string; column: string }>> = Object.freeze({
  tool: { table: 'plugin_tools', column: 'tool_name' },
  resource: { table: 'plugin_resources', column: 'resource_name' },
  prompt: { table: 'plugin_prompts', column: 'prompt_name' },
});

function getCapabilityTable(kind: CapabilityKind): { table: string; column: string } {
  const mapping = CAPABILITY_TABLES[kind];
  if (!mapping) {
    throw new Error(`Unknown capability kind: ${JSON.stringify(kind)}. Expected tool, resource or prompt.`);
  }
  return mapping;
}

export interface DisabledCapabilities {
  tools: string[];
  resources: string[];
  prompts: string[];
}

/**
 * Record an operator's decision to serve, or stop serving, ONE named capability.
 *
 * Returns false when no row matched, and the caller must treat that as a refusal rather than a
 * silent success. Every existing write in this file is `UPDATE ... WHERE plugin_id = ?` — wholesale
 * per plugin — so a mistyped tool name in a per-row setter would otherwise update zero rows and
 * report exactly what a real disable reports, leaving the tool live and the operator certain it
 * was off.
 *
 * Deliberately does NOT create a row. A name with no row is a name the plugin never registered
 * (rows are reconciled against the captured registration set on every activation), so inventing
 * one would be inventing a capability.
 *
 * Named ...RowEnabled, not setCapabilityEnabled, because plugin-manager exports the latter for the
 * complete operation: persist AND toggle the handles on every live server. Both are re-exported
 * from src/plugins/index.ts, so one name would be an ambiguous barrel export — and worse, a caller
 * reaching for the short name would get a gate that survives a restart but does nothing to the
 * clients connected right now.
 */
export function setCapabilityRowEnabled(
  pluginId: string,
  kind: CapabilityKind,
  name: string,
  isEnabled: boolean,
): boolean {
  const { table, column } = getCapabilityTable(kind);
  const result = getDb()
    .prepare(`UPDATE ${table} SET is_enabled = ? WHERE plugin_id = ? AND ${column} = ?`)
    .run(isEnabled ? 1 : 0, pluginId, name);
  return result.changes > 0;
}

/**
 * The names an operator has gated off, per kind.
 *
 * Read at every apply and every replay, not only when the operator acts: a session that connects
 * later replays the captured registration set from scratch onto a brand-new server whose handles
 * default to enabled, so without consulting this the disabled tool comes straight back for the
 * next client. Sorted for the same reason the rest of this file now sorts.
 */
export function getDisabledCapabilities(pluginId: string): DisabledCapabilities {
  const database = getDb();
  const read = (kind: CapabilityKind): string[] => {
    const { table, column } = getCapabilityTable(kind);
    return (
      database
        .prepare(`SELECT ${column} AS name FROM ${table} WHERE plugin_id = ? AND is_enabled = 0 ORDER BY name ASC`)
        .all(pluginId) as Array<{ name: string }>
    ).map((row) => row.name);
  };
  return { tools: read('tool'), resources: read('resource'), prompts: read('prompt') };
}

/**
 * Copy the operator's switched-off capabilities from one version of a plugin to another.
 *
 * The switches live on rows keyed by plugin id, and an id carries the version, so a new version
 * starts with every capability enabled. This runs before the new version is activated:
 * activation gates the template, each session and the sandbox from these rows, so nothing the
 * operator switched off is served in between.
 *
 * A row is created when the new version's manifest does not declare the name, because activation
 * registers what the code registers. If it does not register the name, the row stays, inactive, for
 * a version that does (reconcilePluginCapabilities). Only 'off' is copied: a capability already off on
 * the target stays off.
 */
export function copyDisabledCapabilities(fromPluginId: string, toPluginId: string): void {
  const database = getDb();
  const copy = database.transaction(() => {
    const disabled = getDisabledCapabilities(fromPluginId);
    for (const [kind, names] of [
      ['tool', disabled.tools],
      ['resource', disabled.resources],
      ['prompt', disabled.prompts],
    ] as Array<[CapabilityKind, string[]]>) {
      const { table, column } = getCapabilityTable(kind);
      const statement = database.prepare(
        `INSERT INTO ${table} (plugin_id, ${column}, is_enabled) VALUES (?, ?, 0) ` +
          `ON CONFLICT (plugin_id, ${column}) DO UPDATE SET is_enabled = 0`,
      );
      for (const name of names) {
        statement.run(toPluginId, name);
      }
    }
  });
  copy();
}

export interface PluginCapabilityState {
  pluginId: string;
  kind: CapabilityKind;
  name: string;
  /** The OPERATOR's gate. False means someone deliberately switched this capability off. */
  enabled: boolean;
  /** Mirrors the plugin's lifecycle. False means the plugin itself is not loaded. */
  active: boolean;
}

/**
 * Every capability of the named plugins, with both state flags.
 *
 * Returns the two flags separately rather than collapsing them into one `served` boolean, because
 * they answer different questions and the renderer needs both. is_enabled is the operator's gate;
 * is_active mirrors plugin lifecycle. A capability of an INACTIVE plugin is not served no matter
 * what the gate says, so a caller shown only `enabled` would tick a tool that nobody can call —
 * and a caller shown only the conjunction could not distinguish "the operator turned this off"
 * from "the whole plugin is down", which is the one thing this view exists to reveal.
 *
 * Takes an explicit id list rather than defaulting to every plugin: the caller is paginating, and
 * an empty filter silently meaning ALL is the kind of default that turns an empty page into a
 * full-table scan.
 */
export function getCapabilityStates(pluginIds: string[]): PluginCapabilityState[] {
  if (pluginIds.length === 0) {
    return [];
  }

  const database = getDb();
  const placeholders = pluginIds.map(() => '?').join(', ');
  const states: PluginCapabilityState[] = [];

  // Kinds in a fixed sequence, rows sorted within each, so this view is as deterministic as the
  // rest of the registry reads.
  for (const kind of ['tool', 'resource', 'prompt'] as CapabilityKind[]) {
    const { table, column } = getCapabilityTable(kind);
    const rows = database
      .prepare(
        `SELECT plugin_id, ${column} AS name, is_enabled, is_active FROM ${table} ` +
          `WHERE plugin_id IN (${placeholders}) ORDER BY plugin_id ASC, name ASC`,
      )
      .all(...pluginIds) as Array<{ plugin_id: string; name: string; is_enabled: number; is_active: number }>;

    for (const row of rows) {
      states.push({
        pluginId: row.plugin_id,
        kind,
        name: row.name,
        enabled: row.is_enabled === 1,
        active: row.is_active === 1,
      });
    }
  }

  return states;
}

/**
 * Marks a plugin's capabilities served or not, with its lifecycle. Going active leaves a switched-off
 * row as reconcilePluginCapabilities left it: only that knows whether the plugin registered the name.
 */
export function setPluginCapabilityActiveState(pluginId: string, isActive: boolean): void {
  const database = getDb();
  const activeValue = isActive ? 1 : 0;
  const only = isActive ? ' AND is_enabled = 1' : '';

  const transaction = database.transaction(() => {
    database.prepare(`UPDATE plugin_tools SET is_active = ? WHERE plugin_id = ?${only}`).run(activeValue, pluginId);
    database.prepare(`UPDATE plugin_resources SET is_active = ? WHERE plugin_id = ?${only}`).run(activeValue, pluginId);
    database.prepare(`UPDATE plugin_prompts SET is_active = ? WHERE plugin_id = ?${only}`).run(activeValue, pluginId);
  });

  transaction();
}

export function getPlugin(pluginId: string): PluginRecord | undefined {
  return getDb().prepare(`SELECT ${PLUGIN_COLUMNS} FROM plugins WHERE id = ?`).get(pluginId) as
    PluginRecord | undefined;
}

export function getPluginByName(name: string): PluginRecord | undefined {
  return getDb()
    .prepare(
      `SELECT ${PLUGIN_COLUMNS} FROM plugins WHERE name = ? AND lifecycle_state != 'uninstalling' ` +
        'ORDER BY installed_at DESC LIMIT 1',
    )
    .get(name) as PluginRecord | undefined;
}

/**
 * The version of a plugin that is serving, or else the one that served last. A version that was only
 * installed comes last, whatever its age. `exceptId` leaves one row out.
 *
 * update() replaces this row, and a new version takes its switched-off capabilities from it.
 */
export function getLastServedPlugin(name: string, exceptId = ''): PluginRecord | undefined {
  return getDb()
    .prepare(
      `SELECT ${PLUGIN_COLUMNS} FROM plugins WHERE name = ? AND id != ? AND lifecycle_state != 'uninstalling' ` +
        "ORDER BY CASE lifecycle_state WHEN 'active' THEN 0 WHEN 'updating' THEN 1 WHEN 'error' THEN 2 WHEN 'inactive' THEN 3 ELSE 4 END, last_activated DESC, installed_at DESC, id ASC LIMIT 1",
    )
    .get(name, exceptId) as PluginRecord | undefined;
}

/**
 * The installed release that has taken over from the built-in of this name, if there is one: a
 * release boot activates or tries to ('active', 'error'), or one that was turned off but served
 * after the built-in last did. Without the second case a release the operator deactivated would be
 * replaced by its built-in at the next boot.
 *
 * Decided by which of the two was activated last, not by the release row existing. An operator who
 * went back to the built-in still has that row, and so does every update of a release.
 */
export function getReleaseReplacingBuiltin(name: string): Pick<PluginRecord, 'id' | 'lifecycle_state'> | undefined {
  const release = getDb()
    .prepare(
      'SELECT id, lifecycle_state FROM plugins WHERE name = @name AND is_builtin = 0 ' +
        "AND (lifecycle_state IN ('active', 'error') OR (lifecycle_state = 'inactive' AND last_activated > " +
        "COALESCE((SELECT MAX(last_activated) FROM plugins WHERE name = @name AND is_builtin = 1), ''))) " +
        "ORDER BY CASE lifecycle_state WHEN 'active' THEN 0 WHEN 'error' THEN 1 ELSE 2 END, last_activated DESC, id ASC " +
        'LIMIT 1',
    )
    .get({ name });
  return release as Pick<PluginRecord, 'id' | 'lifecycle_state'> | undefined;
}

/**
 * The plugins to activate at boot, in a fixed sequence.
 *
 * This is the other half of deterministic tools/list. The SDK derives the wire order from the
 * order tools were registered on the McpServer, registration happens inside activate(), and
 * plugin-registry drives activate() straight off this query — so an unordered result here means
 * the wire order is whatever SQLite felt like, no matter how well-sorted the DB read is.
 *
 * Ordered the same way getAllPlugins already orders (builtins first, then by name) so the two
 * views of the plugin set do not disagree, with id as the tiebreak. id is the PRIMARY KEY and
 * name is NOT unique — getPluginByName exists precisely because several rows can share a name —
 * so name alone would not be a total order.
 *
 * Deterministic, not frozen: a plugin activated after boot still registers and still appends to
 * the wire list, which is what a client re-reading tools/list expects to see.
 */
export function getActivePlugins(): ActivePluginRecord[] {
  return getDb()
    .prepare(
      "SELECT id, name, version, manifest_json FROM plugins WHERE lifecycle_state = 'active' " +
        'ORDER BY is_builtin DESC, name ASC, id ASC',
    )
    .all() as ActivePluginRecord[];
}

/**
 * The plugins boot tries to activate: every row left 'active', and every row a boot recorded as
 * 'error' because it failed to activate (plugin-registry initialize). Same order as
 * getActivePlugins, for the same reason: this order is the registration order, and so the wire
 * order of tools/list.
 *
 * An 'error' row is still a plugin nobody turned off, so each boot tries it again, as it did when a
 * failure left the row 'active'. A plugin whose failure was transient serves again after the next
 * restart without anyone re-activating it. An operator who wants it off deactivates it ('inactive'),
 * which boot does not try.
 *
 * An 'updating' row was serving when its process died part way through an update, so it is what
 * serves again. update() marks only a serving version that way.
 *
 * TWO EXCEPTIONS, because versions of one plugin register the same names and the first one tried
 * takes them:
 * - an 'updating' row beside an 'active' one of its name: the update had already finished.
 * - a built-in in 'error' beside a release boot activates. Built-ins come first, so one that
 *   recovered would take the names, and the release the operator chose would fail instead.
 *
 * And for the same reason the 'active' row of a name comes before its 'error' rows, whatever their
 * ids: a version that failed because another one served must not take over at the next restart.
 */
export function getBootActivationPlugins(): ActivePluginRecord[] {
  return getDb()
    .prepare(
      "SELECT id, name, version, manifest_json FROM plugins WHERE lifecycle_state IN ('active', 'error', 'updating') " +
        "AND NOT (lifecycle_state = 'updating' AND EXISTS (SELECT 1 FROM plugins AS other " +
        "WHERE other.name = plugins.name AND other.lifecycle_state = 'active')) " +
        "AND NOT (is_builtin = 1 AND lifecycle_state = 'error' AND EXISTS (SELECT 1 FROM plugins AS release " +
        'WHERE release.name = plugins.name AND release.is_builtin = 0 ' +
        "AND release.lifecycle_state IN ('active', 'error', 'updating'))) " +
        "ORDER BY is_builtin DESC, name ASC, CASE lifecycle_state WHEN 'active' THEN 0 ELSE 1 END, id ASC",
    )
    .all() as ActivePluginRecord[];
}

/**
 * Every plugin row that is not a built-in, with the dist hash it was installed under, in name order.
 *
 * READ-ONLY, and it has to stay that way. Boot uses it to report rows installed under a retired
 * dist-hash format (plugin-registry.ts). Such a row is what its signature was verified against at
 * install, so it is never rewritten or deleted from here: the operator uninstalls it and installs
 * the re-signed release.
 */
export function getNonBuiltinDistHashes(): Array<
  Pick<PluginRecord, 'id' | 'name' | 'version' | 'lifecycle_state' | 'dist_hash'>
> {
  return getDb()
    .prepare(
      'SELECT id, name, version, lifecycle_state, dist_hash FROM plugins WHERE is_builtin = 0 ORDER BY name ASC, id ASC',
    )
    .all() as Array<Pick<PluginRecord, 'id' | 'name' | 'version' | 'lifecycle_state' | 'dist_hash'>>;
}

export function getAllPlugins(filter?: { state?: PluginLifecycleState }): PluginSummary[] {
  const database = getDb();
  const params: unknown[] = [];
  let sql =
    'SELECT id, name, version, lifecycle_state, is_builtin, installed_at, source_type, bundle_size_bytes FROM plugins';

  if (filter?.state) {
    sql += ' WHERE lifecycle_state = ?';
    params.push(filter.state);
  }

  sql += ' ORDER BY is_builtin DESC, name ASC';
  const rows = database.prepare(sql).all(...params) as Array<{
    id: string;
    name: string;
    version: string;
    lifecycle_state: PluginLifecycleState;
    is_builtin: number;
    installed_at: string;
    source_type: PluginSourceType;
    bundle_size_bytes: number;
  }>;

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    version: row.version,
    lifecycle_state: row.lifecycle_state,
    is_builtin: Boolean(row.is_builtin),
    installed_at: row.installed_at,
    source_type: row.source_type,
    bundle_size_bytes: row.bundle_size_bytes,
  }));
}

/**
 * The active tool names, in an order two boots of the same plugin set agree on.
 *
 * MCP 2026-07-28 says a server SHOULD return tools deterministically so clients can cache
 * them. Without an ORDER BY this returned whatever SQLite's scan happened to yield, which is
 * stable in practice and guaranteed by nothing — a rewritten row or a different page order and
 * the list reshuffles, defeating exactly the caching the SHOULD exists for.
 *
 * The sort key is (tool_name, plugin_id), not tool_name alone. plugin_tools is
 * UNIQUE(plugin_id, tool_name), so the name is unique only WITHIN a plugin; two plugins may
 * each hold a row for the same tool_name, and a partial sort leaves those ties back in
 * arbitrary order. That case is not hypothetical bookkeeping — the rows survive a plugin being
 * deactivated, so an overlapping name across versions of the same plugin is reachable.
 *
 * This is the DB read (it feeds the /health tool count and the registry stats). It is not the
 * wire order of tools/list, which the SDK derives from registration order; getActivePlugins
 * below is what makes that half deterministic.
 *
 * Excludes is_enabled = 0 because this feeds a count of what is SERVED, and a tool an operator
 * gated off is not served — the SDK drops it from tools/list and rejects tools/call. Counting it
 * anyway would recreate exactly the defect PR #34 fixed: a number that looks measured, is stale,
 * and is trusted precisely because it looks measured.
 */
export function getActiveToolNames(): string[] {
  return (
    getDb()
      .prepare(
        'SELECT tool_name FROM plugin_tools WHERE is_active = 1 AND is_enabled = 1 ORDER BY tool_name ASC, plugin_id ASC',
      )
      .all() as Array<{ tool_name: string }>
  ).map((row) => row.tool_name);
}

/** A row as callers see it. What its signature covers is read from the key, never stored beside it. */
function withCoverage(row: TrustedSigningKeyRow): TrustedSigningKey {
  return { ...row, signature_covers: signatureCoverageOf(row.public_key_pem) };
}

/** A key this build ships with, in the shape of a row nobody wrote. */
function shippedKeyRow(key: ShippedSigningKey): TrustedSigningKeyRow {
  return {
    id: key.id,
    key_type: 'vibeforge',
    algorithm: 'Ed25519',
    public_key_pem: key.public_key_pem,
    owner: key.owner,
    enterprise_id: null,
    added_at: `${key.shipped_since}T00:00:00.000Z`,
    added_by: 'shipped with the server',
    is_active: 1,
    revoked_at: null,
    revoke_reason: null,
    revoked_by: null,
  };
}

/** The shipped keys this process trusts: none of them under PLUGIN_TRUST_SHIPPED_KEYS=false. Read at each use. */
function shippedKeysInForce(): readonly ShippedSigningKey[] {
  return booleanEnv('PLUGIN_TRUST_SHIPPED_KEYS') ? SHIPPED_SIGNING_KEYS : [];
}

/** Why this key may not be stored under this id, or null. Only the shipped keys reserve their ids. */
function shippedIdProblem(keyId: string, publicKeyPem: string): string | null {
  const shipped = findShippedSigningKey(keyId);
  if (!shipped || isSamePublicKey(shipped.public_key_pem, publicKeyPem)) {
    return null;
  }
  return `${JSON.stringify(keyId)} is the id of a key this server ships with, and this is another key`;
}

/**
 * Why this key may not be added, or null: it is the key of a row that was revoked. A revocation is about
 * the key, and storing it again under another id would undo it without anyone saying so.
 */
function revokedKeyProblem(database: Database.Database, publicKeyPem: string): string | null {
  const revoked = database
    .prepare('SELECT id, public_key_pem FROM trusted_signing_keys WHERE is_active = 0')
    .all() as Array<Pick<TrustedSigningKeyRow, 'id' | 'public_key_pem'>>;
  const match = revoked.find((row) => isSamePublicKey(row.public_key_pem, publicKeyPem));
  return match ? `this key was revoked on this server, under the id ${JSON.stringify(match.id)}` : null;
}

/**
 * One key by id, revoked or not. A ROW COMES FIRST: it is something an operator did here, and the
 * revocation of a shipped key is exactly that. Only an id with no row falls through to the keys the
 * server ships with.
 */
function signingKeyRecord(keyId: string): TrustedSigningKey | undefined {
  const row = getDb().prepare('SELECT * FROM trusted_signing_keys WHERE id = ?').get(keyId) as
    TrustedSigningKeyRow | undefined;
  if (row) {
    return withCoverage(row);
  }
  const shipped = shippedKeysInForce().find((key) => key.id === keyId);
  return shipped && withCoverage(shippedKeyRow(shipped));
}

export function getTrustedSigningKey(keyId: string): TrustedSigningKey | undefined {
  const record = signingKeyRecord(keyId);
  return record?.is_active ? record : undefined;
}

export function getAllTrustedKeys(): TrustedKeySummary[] {
  return listTrustedKeyRecords()
    .filter((key) => key.is_active)
    .map(({ id, key_type, algorithm, owner, enterprise_id }) => ({ id, key_type, algorithm, owner, enterprise_id }));
}

/**
 * REVOKING A TRUST ANCHOR. Until this existed there was no way to stop trusting a key.
 *
 * `is_active`, `revoked_at` and `revoke_reason` have been on this table since it was created, and
 * verifySignatures has always honoured the first — a key with is_active = 0 is skipped, so an
 * install signed only by it stops verifying. The ENFORCEMENT half was built. Nothing ever wrote
 * those columns: insertTrustedKey hardcodes is_active = 1 and no other statement in the tree
 * touches them. So a key an operator added stayed trusted until somebody opened the SQLite file by
 * hand, and a leaked key could not be withdrawn at all.
 *
 * That gap got worse the moment the marketplace became a trust root: rotation means publishing a
 * new key and retiring the old one, and "retire" has had no implementation.
 *
 * Returns false rather than throwing when nothing changed — the key is unknown, or it was already
 * revoked. Both are states an operator can act on and neither is exceptional, so the caller gets to
 * say which it was rather than catching to find out.
 */
/** A revoke_reason is a sentence for the next operator, not a document. */
export const MAX_REVOKE_REASON_LENGTH = 1024;

/**
 * The reason as it will be stored: trimmed, non-empty, bounded, and free of control characters.
 *
 * Enforced HERE, at the one sink both revocation paths write through — mcp_od_registry_revoke_signing_key
 * and scripts/revoke-signing-key.js — so neither can store what the other refuses. A stored reason is
 * echoed back into tool output and into the terminal of whoever next tries to revoke the same key, so
 * an ESC sequence in it rewrites what that operator sees, and an unbounded one is a 9 MiB message.
 */
export function normalizeRevokeReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) {
    throw new Error('A revoke reason is required: an unexplained revocation is a mystery to the next operator');
  }
  if (trimmed.length > MAX_REVOKE_REASON_LENGTH) {
    throw new Error(`A revoke reason is limited to ${MAX_REVOKE_REASON_LENGTH} characters (got ${trimmed.length})`);
  }
  if (/\p{Cc}/u.test(trimmed)) {
    throw new Error('A revoke reason may not contain control characters; it is echoed into terminals and tool output');
  }
  return trimmed;
}

/** An actor names a caller; the MCP side builds it with actorFrom, the host script from its user. */
export const MAX_REVOKED_BY_LENGTH = 256;

/**
 * Who revoked, as it will be stored. Bounded and free of control characters for the same reason
 * as the reason: it is echoed to the next operator. Checked at the sink, not trusted from callers.
 */
export function normalizeRevokedBy(revokedBy: string): string {
  const trimmed = revokedBy.trim();
  if (!trimmed) {
    throw new Error('revoked_by is required: a revocation must record who made it');
  }
  if (trimmed.length > MAX_REVOKED_BY_LENGTH) {
    throw new Error(`revoked_by is limited to ${MAX_REVOKED_BY_LENGTH} characters (got ${trimmed.length})`);
  }
  if (/\p{Cc}/u.test(trimmed)) {
    throw new Error('revoked_by may not contain control characters; it is echoed into terminals and tool output');
  }
  return trimmed;
}

/**
 * `revokedBy` defaults to 'unknown' so a caller built before the column existed still revokes;
 * both revocation paths in this tree pass one.
 *
 * A key the server ships with has no row until now, so revoking it writes one, already revoked. That
 * row is what keeps it revoked through a restart and through an upgrade that still ships the key.
 */
export function revokeTrustedKey(keyId: string, reason: string, revokedBy = 'unknown'): boolean {
  const revokeReason = normalizeRevokeReason(reason);
  const revoker = normalizeRevokedBy(revokedBy);
  const database = getDb();
  const shipped = shippedKeysInForce().find((key) => key.id === keyId);
  const transaction = database.transaction((): number => {
    if (shipped) {
      insertKeyRow(database, 'INSERT OR IGNORE', shippedKeyRow(shipped));
    }
    return database
      .prepare(
        `
        UPDATE trusted_signing_keys
        SET is_active = 0, revoked_at = @revoked_at, revoke_reason = @revoke_reason, revoked_by = @revoked_by
        WHERE id = @id AND is_active = 1
        `,
      )
      .run({ id: keyId, revoked_at: new Date().toISOString(), revoke_reason: revokeReason, revoked_by: revoker })
      .changes;
  });
  return transaction() > 0;
}

/**
 * A key record REGARDLESS of whether it is still active, which getTrustedSigningKey deliberately
 * will not return.
 *
 * That filter is right for verification — a revoked key must be invisible to the thing deciding
 * whether a signature holds. It is wrong for an operator asking "what happened to this key?", who
 * needs to see revoked_at and revoke_reason. Two callers, two needs; keeping them as separate
 * functions means the verification path cannot accidentally acquire the permissive one.
 */
export function getTrustedKeyRecord(keyId: string): TrustedSigningKey | undefined {
  return signingKeyRecord(keyId);
}

/**
 * Every key in the trust store, revoked ones included, and the ones the server ships with: the permissive read of getTrustedKeyRecord,
 * for a whole-store listing. getAllTrustedKeys answers "what verifies now" and drops revoked rows;
 * an operator asking what happened to the old key needs exactly those.
 *
 * The keys the server ships with first: they were there before anything was added, and one that has no
 * row has not been revoked. Then active keys, because they decide what installs, in the order they
 * were added.
 */
export function listTrustedKeyRecords(): TrustedSigningKey[] {
  const rows = getDb()
    .prepare('SELECT * FROM trusted_signing_keys ORDER BY is_active DESC, added_at ASC, id ASC')
    .all() as TrustedSigningKeyRow[];
  const stored = new Set(rows.map((row) => row.id));
  const shipped = shippedKeysInForce()
    .filter((key) => !stored.has(key.id))
    .map(shippedKeyRow);
  return [...shipped, ...rows].map(withCoverage);
}

type KeyRowInput = Pick<
  TrustedSigningKeyRow,
  'id' | 'key_type' | 'algorithm' | 'public_key_pem' | 'added_at' | 'added_by'
> & { owner?: string | null; enterprise_id?: string | null };

function insertKeyRow(database: Database.Database, verb: 'INSERT' | 'INSERT OR IGNORE', key: KeyRowInput): void {
  database
    .prepare(
      `
      ${verb} INTO trusted_signing_keys
        (id, key_type, algorithm, public_key_pem, owner, enterprise_id, added_at, added_by, is_active)
      VALUES (@id, @key_type, @algorithm, @public_key_pem, @owner, @enterprise_id, @added_at, @added_by, 1)
      `,
    )
    .run(key);
}

/**
 * Refuses a key that does not go with the algorithm it is given, a weak RSA key (see signing-key.ts),
 * another key under the id of one the server ships with, and a key that was revoked here.
 */
export function insertTrustedKey(keyData: AddTrustedKeyInput): void {
  assertSigningKeyMatches(keyData.public_key_pem, keyData.algorithm);
  const problem =
    shippedIdProblem(keyData.id, keyData.public_key_pem) ?? revokedKeyProblem(getDb(), keyData.public_key_pem);
  if (problem) {
    throw new Error(`${problem}. Nothing was added.`);
  }
  insertKeyRow(getDb(), 'INSERT', keyData);
}

/**
 * Record `extractionPath` as a plugin's current extraction, keeping the one it supersedes.
 *
 * ONE SUPERSEDED ROW, NOT A HISTORY. The table's UNIQUE(plugin_id, is_current) admits a single
 * is_current = 0 row per plugin, so demoting the current row while an older superseded row still
 * exists violates it. The older one is retired first. Install never records twice for one id; the
 * builtin refresh does on every upgrade that changes a manifest, and before this the SECOND such
 * upgrade threw `UNIQUE constraint failed` inside bootstrap and crash-looped the server on boot.
 */
export function saveExtractionRecord(pluginId: string, extractionPath: string, extractedHash: string): void {
  const database = getDb();
  const transaction = database.transaction(() => {
    database.prepare('DELETE FROM plugin_extractions WHERE plugin_id = ? AND is_current = 0').run(pluginId);
    database.prepare('UPDATE plugin_extractions SET is_current = 0 WHERE plugin_id = ?').run(pluginId);
    database
      .prepare(
        `
        INSERT INTO plugin_extractions (plugin_id, extraction_path, extracted_hash, extracted_at, is_current)
        VALUES (?, ?, ?, ?, 1)
        `,
      )
      .run(pluginId, extractionPath, extractedHash, new Date().toISOString());
  });
  transaction();
}

/**
 * Bring a builtin's stored row back in line with the manifest shipped beside its code, and say
 * whether anything changed.
 *
 * WHY A BUILTIN ROW GOES STALE. Bootstrap installs a builtin only when no row exists, and builtins
 * keep their version across releases, so after the first boot an upgraded deployment never rewrote
 * the row. Activation never noticed — it reads a builtin's manifest from disk — but every reader of
 * the ROW did: mcp_od_store_verify compared today's dist/ against the dist.hash recorded at first
 * install and reported a mismatch on all eleven builtins of a deployment upgraded since.
 *
 * WHAT IS REWRITTEN. manifest_json, dist_hash, and the current extraction record. Builtins store no
 * bundle (bundle_blob is empty), so there are no bytes to replace. The manifest is recorded as
 * shipped, NOT recomputed from dist/: store_verify still checks the one against the other, so a
 * build that does not match its own manifest is still reported rather than papered over.
 *
 * NEVER A NON-BUILTIN ROW. An installed bundle's row is what its signature was verified against;
 * rewriting it from a directory on disk would launder whatever that directory holds. The guard is
 * in the WHERE clause as well as the check, so no future caller can widen it by accident.
 */
export function refreshBuiltinRecord(pluginId: string, manifest: PluginManifestV2, builtinRoot: string): boolean {
  const database = getDb();
  const transaction = database.transaction((): boolean => {
    const row = getPlugin(pluginId);
    if (!row || !row.is_builtin) {
      return false;
    }

    const manifestJson = JSON.stringify(manifest);
    const extraction = getCurrentExtraction(pluginId);
    const rowCurrent = row.manifest_json === manifestJson && row.dist_hash === manifest.dist.hash;
    const extractionCurrent =
      extraction?.extraction_path === builtinRoot && extraction.extracted_hash === manifest.dist.hash;
    if (rowCurrent && extractionCurrent) {
      return false;
    }

    database
      .prepare('UPDATE plugins SET manifest_json = ?, dist_hash = ? WHERE id = ? AND is_builtin = 1')
      .run(manifestJson, manifest.dist.hash, pluginId);
    saveExtractionRecord(pluginId, builtinRoot, manifest.dist.hash);
    auditLog(pluginId, row.name, row.version, 'builtin_refreshed', 'system_bootstrap', {
      previousDistHash: row.dist_hash,
      distHash: manifest.dist.hash,
    });
    return true;
  });
  return transaction();
}

export function getCurrentExtraction(pluginId: string): PluginExtractionRecord | undefined {
  return getDb().prepare('SELECT * FROM plugin_extractions WHERE plugin_id = ? AND is_current = 1').get(pluginId) as
    PluginExtractionRecord | undefined;
}

/**
 * Every extraction path a plugin still records: its current one, and the one it superseded
 * (saveExtractionRecord keeps one).
 *
 * For the install-root sweep, which has to answer "does this directory belong to something that is
 * still installed?" before it deletes anything. Deliberately NOT filtered to is_current = 1: a
 * superseded row still names bytes some other code path could resolve, and the sweep's job is to
 * reclaim what nothing claims — not to arbitrate which of a plugin's rows is authoritative.
 */
export function getAllExtractionPaths(): Array<{ plugin_id: string; extraction_path: string }> {
  return getDb().prepare('SELECT plugin_id, extraction_path FROM plugin_extractions').all() as Array<{
    plugin_id: string;
    extraction_path: string;
  }>;
}

/** Bytes of detail one audit entry keeps. */
const AUDIT_DETAIL_MAX_BYTES = 2048;
/** Longest text kept in one field of a detail, and in each identifying column. */
const AUDIT_TEXT_MAX_LENGTH = 300;
const AUDIT_LIST_MAX_ITEMS = 20;

function boundedText(text: string): string {
  return text.length > AUDIT_TEXT_MAX_LENGTH ? `${text.slice(0, AUDIT_TEXT_MAX_LENGTH)}…` : text;
}

/** An audit detail as JSON of at most AUDIT_DETAIL_MAX_BYTES, whatever the caller passed. */
function boundedAuditDetail(detail: Record<string, unknown>): string {
  const json = JSON.stringify(detail, (_key, value: unknown) => {
    if (typeof value === 'string') return boundedText(value);
    if (Array.isArray(value) && value.length > AUDIT_LIST_MAX_ITEMS) {
      return [
        ...(value as unknown[]).slice(0, AUDIT_LIST_MAX_ITEMS),
        `and ${value.length - AUDIT_LIST_MAX_ITEMS} more`,
      ];
    }
    return value;
  });
  if (Buffer.byteLength(json) <= AUDIT_DETAIL_MAX_BYTES) {
    return json;
  }
  // Still too long: keep each plain field that fits, and say that the rest is gone.
  const kept: Record<string, unknown> = { truncated: true };
  for (const [key, value] of Object.entries(JSON.parse(json) as Record<string, unknown>)) {
    if (Buffer.byteLength(JSON.stringify({ ...kept, [key]: value })) <= AUDIT_DETAIL_MAX_BYTES) {
      kept[key] = value;
    }
  }
  return JSON.stringify(kept);
}

/** The columns an audit entry is about when it is about no plugin. */
const NO_PLUGIN = '-';

interface AuditSummaryDetail {
  entries: number;
  from: string;
  to: string;
  events: Record<string, number>;
}

/**
 * Keep the log within PLUGIN_AUDIT_MAX_ROWS. The oldest entries are replaced by ONE summary, which says
 * how many there were, of which kind and from when to when, so what is gone is never silent. A tenth is
 * removed at a time, so this does its work once in many writes.
 *
 * Refused installs have a tenth of the log to themselves, and refused tool calls another: a caller can
 * make as many of either as they like, and must not be able to push out what happened to the plugins.
 */
function pruneAuditLog(database: Database.Database, event: PluginAuditEvent): void {
  const limit = auditMaxRows();
  const count = (where: string): number =>
    (database.prepare(`SELECT COUNT(*) AS n FROM plugin_audit_log ${where}`).get() as { n: number }).n;
  const removeOldest = (where: string, excess: number): void => {
    const oldest = database
      .prepare(`SELECT id, event, occurred_at FROM plugin_audit_log ${where} ORDER BY id ASC LIMIT ?`)
      .all(excess) as Array<Pick<PluginAuditEntry, 'id' | 'event' | 'occurred_at'>>;
    const previous = database
      .prepare("SELECT id, detail FROM plugin_audit_log WHERE event = 'log_summarised' ORDER BY id DESC LIMIT 1")
      .get() as { id: number; detail: string } | undefined;
    const first = oldest[0];
    const last = oldest.at(-1);
    if (!first || !last) {
      return;
    }
    const before = previous ? (JSON.parse(previous.detail) as AuditSummaryDetail) : undefined;
    const events: Record<string, number> = { ...before?.events };
    for (const entry of oldest) {
      events[entry.event] = (events[entry.event] ?? 0) + 1;
    }
    const summary: AuditSummaryDetail = {
      entries: (before?.entries ?? 0) + oldest.length,
      from: before && before.from < first.occurred_at ? before.from : first.occurred_at,
      to: before && before.to > last.occurred_at ? before.to : last.occurred_at,
      events,
    };
    const remove = database.prepare('DELETE FROM plugin_audit_log WHERE id = ?');
    for (const entry of oldest) {
      remove.run(entry.id);
    }
    if (previous) {
      remove.run(previous.id);
    }
    // Under the id of the newest entry it stands for, so it sorts where those were.
    database
      .prepare(
        'INSERT INTO plugin_audit_log (id, plugin_id, plugin_name, version, event, actor, detail, occurred_at) ' +
          "VALUES (?, ?, ?, ?, 'log_summarised', 'system', ?, ?)",
      )
      .run(Math.max(last.id, previous?.id ?? 0), NO_PLUGIN, NO_PLUGIN, NO_PLUGIN, JSON.stringify(summary), summary.to);
  };

  if (event === 'install_refused' || event === 'tool_call_refused') {
    const allowed = Math.ceil(limit / 10);
    const refused = count(`WHERE event = '${event}'`);
    if (refused > allowed) {
      removeOldest(`WHERE event = '${event}'`, refused - Math.floor(allowed * 0.9));
    }
  }
  const total = count('');
  if (total > limit) {
    // One more than the excess: the summary takes a row too.
    removeOldest("WHERE event != 'log_summarised'", total - Math.floor(limit * 0.9) + 1);
  }
}

/** Write one entry. Every part of it is cut to size here, whoever wrote it. */
export function auditLog(
  pluginId: string,
  pluginName: string,
  version: string,
  event: PluginAuditEvent,
  actor = 'system',
  detail: Record<string, unknown> | null = null,
): void {
  const database = getDb();
  database.transaction(() => {
    database
      .prepare(
        `
        INSERT INTO plugin_audit_log (plugin_id, plugin_name, version, event, actor, detail, occurred_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        boundedText(pluginId),
        boundedText(pluginName),
        boundedText(version),
        event,
        boundedText(actor),
        detail ? boundedAuditDetail(detail) : null,
        new Date().toISOString(),
      );
    pruneAuditLog(database, event);
  })();
}

/** Record an install that was refused. `plugin` is absent when it failed before the bundle was read. */
export function auditRefusedInstall(
  plugin: { id: string; name: string; version: string } | undefined,
  actor: string,
  detail: Record<string, unknown>,
): void {
  auditLog(
    plugin?.id ?? NO_PLUGIN,
    plugin?.name ?? NO_PLUGIN,
    plugin?.version ?? NO_PLUGIN,
    'install_refused',
    actor,
    detail,
  );
}

/** Record a tool call that was refused for its caller's level. `plugin` is absent for a tool of the host. */
export function auditRefusedCall(
  plugin: { id: string; name: string; version: string } | null | undefined,
  actor: string,
  detail: Record<string, unknown>,
): void {
  auditLog(
    plugin?.id ?? NO_PLUGIN,
    plugin?.name ?? NO_PLUGIN,
    plugin?.version ?? NO_PLUGIN,
    'tool_call_refused',
    actor,
    detail,
  );
}

/**
 * Audit entries, newest first: of one plugin id, installed or not, or of every plugin when it is null.
 * `beforeId` continues after a page: pass the id of its last entry.
 */
export function getAuditLog(pluginId: string | null, limit = 50, beforeId?: number): PluginAuditEntry[] {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (pluginId !== null) {
    conditions.push('plugin_id = ?');
    params.push(pluginId);
  }
  if (beforeId !== undefined) {
    conditions.push('id < ?');
    params.push(beforeId);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return getDb()
    .prepare(`SELECT * FROM plugin_audit_log ${where} ORDER BY id DESC LIMIT ?`)
    .all(...params, limit) as PluginAuditEntry[];
}

/**
 * Drop every extraction row for a plugin, current and superseded, and say how many went.
 *
 * SPELLED OUT RATHER THAN LEFT TO THE CASCADE, and the reason is that the cascade is not a
 * property of the schema alone. plugin_extractions.plugin_id declares
 * `REFERENCES plugins(id) ON DELETE CASCADE`, but SQLite honours that only while
 * `PRAGMA foreign_keys` is ON — and that pragma is per-CONNECTION, set here by schema.sql being
 * exec'd in getDb(). Measured on this build the cascade does fire, so this is belt-and-braces for
 * the DELETE path; what it buys is that the guarantee no longer depends on a connection-level
 * setting a future migration tool, backup restore or second opener could get wrong, and it gives
 * uninstall() a COUNT it can put in the audit log.
 */
export function deleteExtractionRecords(pluginId: string): number {
  const result = getDb().prepare('DELETE FROM plugin_extractions WHERE plugin_id = ?').run(pluginId);
  return result.changes;
}

export function deletePlugin(pluginId: string): void {
  const plugin = getPlugin(pluginId);
  if (!plugin) {
    return;
  }
  if (plugin.is_builtin) {
    throw new Error(`Cannot uninstall built-in plugin: ${pluginId}`);
  }

  const database = getDb();
  // One transaction: a plugins row deleted while its extraction rows survive is exactly the
  // orphan this pair exists to prevent, so the two must not be separately interruptible.
  database.transaction(() => {
    deleteExtractionRecords(pluginId);
    database.prepare('DELETE FROM plugins WHERE id = ?').run(pluginId);
  })();
  // No audit entry here: uninstall() writes the one 'uninstalled' entry, with the caller's actor,
  // what the removal did, and the capabilities that were switched off, whose rows go with this one.
}

// is_enabled = 1 for the same reason getActiveToolNames applies it: this is a count of what is
// served, and a gated-off prompt is not served.
export function getPromptCounts(): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS count FROM plugin_prompts WHERE is_active = 1 AND is_enabled = 1')
    .get() as { count: number };
  return row.count;
}
