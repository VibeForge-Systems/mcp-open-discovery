// The crypto and the store paths live in a canonical module vendored into every plugin that
// reads this store — see plugins/scripts/creds-crypto-canonical.ts. A second private copy here
// is exactly what killed the proxmox tool family: it kept reading CBC after this side moved to
// authenticated GCM, and every proxmox tool died on Invalid initialization vector.
import {
  CREDS_SECRET_FIELDS,
  appendCredsAudit,
  assertCredsRecordIntact,
  credsDestination,
  credsEntries,
  credsRecordIsIntact,
  getCredsKey,
  isBoundCredsStore,
  openCredsSecret,
  ownCredsEntry,
  pinNotesMarkers,
  readCredsStoreFile,
  rotateCredsStoreKey,
  sealCredsRecord,
  sealCredsSecret,
  withCredsLock,
  writeCredsStoreFile,
} from './creds-crypto';
import { CREDENTIAL_ID_PATTERN, CREDENTIAL_ID_RULE, FIELD_LIMITS, MAX_CREDENTIALS } from './types';
import type {
  AddCredentialInput,
  AddCredentialResult,
  CredentialStore,
  CredentialType,
  ListCredentialsResult,
  ListedCredential,
  RemoveCredentialResult,
  RetrievedCredential,
  RotateKeyResult,
  StoredCredentialEntry,
  UpdateCredentialInput,
  UpdateCredentialResult,
} from './types';

// The loader is the canonical one (readCredsStoreFile), which refuses an unreadable store rather
// than reading it as empty; see its comment for the data-loss path that rule closes.
function loadCredsStore(): CredentialStore {
  return readCredsStoreFile<CredentialStore>();
}

// Atomic (temporary file, fsync, rename, directory fsync), so a crash mid-save leaves the old store
// or the new one, never a truncated file. It used to be an in-place writeFileSync. Every caller
// holds the store lock, which is what stops two writers' read-modify-writes from interleaving and
// silently dropping one of the updates.
function saveCredsStore(store: CredentialStore): void {
  writeCredsStoreFile(store);
}

/** One audit line from this plugin; see appendCredsAudit for what a false answer obliges. */
function auditLog(
  action: string,
  id: string,
  type: CredentialType | 'system' | 'unknown' | 'all',
  actor: string,
  details: Record<string, unknown> = {},
): boolean {
  return appendCredsAudit({ action, id, type, actor, plugin: 'credentials', ...details });
}

interface AuditTarget {
  action: string;
  id: string;
  type: CredentialType | 'system' | 'unknown' | 'all';
  actor: string;
  /** Added to the line when the operation does not happen. */
  details?: Record<string, unknown>;
}

/**
 * Run one operation under the store lock, and log it when it does not happen. The operation logs its
 * own success. It fills in the target as it learns more, such as the type of the record.
 */
function audited<T>(target: AuditTarget, operation: (target: AuditTarget) => T): Promise<T> {
  return withCredsLock(() => {
    try {
      return operation(target);
    } catch (error) {
      auditLog(target.action, target.id, target.type, target.actor, { outcome: 'refused', ...target.details });
      throw error;
    }
  });
}

/**
 * The record, or the refusal every operation on an unknown id ends in. A record that was changed outside
 * the server is refused as well, except to a caller that only removes it.
 */
function requireEntry(store: CredentialStore, target: AuditTarget, evenIfChanged = false): StoredCredentialEntry {
  const entry = ownCredsEntry(store, target.id);
  if (!entry) {
    target.details = { outcome: 'not-found' };
    throw new Error(`Credential '${shown(target.id)}' not found.`);
  }
  if (!evenIfChanged) {
    target.details = { outcome: 'unverified' };
    assertCredsRecordIntact(store, target.id, entry);
    delete target.details;
  }
  target.type = entry.type;
  return entry;
}

// The encrypted-at-rest fields, in one place so the write path, the read path and the key
// rotation cannot disagree about which fields hold secrets.
export const SECRET_FIELDS = CREDS_SECRET_FIELDS;

// ---------------------------------------------------------------------------------------------
// What a caller may store.
// ---------------------------------------------------------------------------------------------

/** An id as a message quotes it. A caller can ask for an id of any length. */
function shown(id: string): string {
  return id.length > 128 ? `${id.slice(0, 128)}…` : id;
}

function assertNewId(id: string): void {
  // The names every object inherits are refused although lookups here are by own property only: the
  // store is a file that other readers open too.
  if (!CREDENTIAL_ID_PATTERN.test(id) || id in Object.prototype) {
    throw new Error(`'${shown(id)}' cannot be used as a credential id. An id is ${CREDENTIAL_ID_RULE}.`);
  }
}

/** Checked here as well as in the input schemas, so that the rule holds for every caller. */
function assertFieldValues(input: Partial<Record<keyof typeof FIELD_LIMITS, string | undefined>>): void {
  for (const [field, limit] of Object.entries(FIELD_LIMITS) as [keyof typeof FIELD_LIMITS, number][]) {
    const value = input[field];
    if (value !== undefined && value.length > limit) {
      throw new Error(`${field} is ${value.length} characters long; the limit is ${limit}.`);
    }
  }
  for (const field of ['username', 'url', 'realm'] as const) {
    if (/[\p{Cc}\u2028\u2029]/u.test(input[field] ?? '')) {
      throw new Error(`${field} must not contain line breaks or other control characters.`);
    }
  }
  if (input.url) {
    assertServiceUrl(input.url);
  }
}

// The messages do not repeat the URL, because the part that is wrong may be a password.
function assertServiceUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('url is not a valid URL. Expected https://hostname:port.');
  }
  if (url.protocol !== 'https:') {
    throw new Error('url must start with https://, because a secret is sent to it. Expected https://hostname:port.');
  }
  if (url.username || url.password) {
    throw new Error(
      'url must not contain a user name or password: the url is stored and listed in plain text. ' +
        'Use the username and password fields.',
    );
  }
}

const URL_NOT_SHOWN = '(not shown: not a valid URL, and it may hold a password)';

/** A url as it may be shown. A record from before userinfo was refused can still carry a password. */
function shownUrl(value: string | undefined): string | undefined {
  if (!value?.includes('@')) {
    return value;
  }
  try {
    const url = new URL(value);
    if (!url.hostname) {
      return URL_NOT_SHOWN;
    }
    if (!url.username && !url.password) {
      return value;
    }
    url.username = '';
    url.password = '';
    return url.href;
  } catch {
    return URL_NOT_SHOWN;
  }
}

function toRetrievedCredential(store: CredentialStore, id: string, entry: StoredCredentialEntry): RetrievedCredential {
  const retrieved: RetrievedCredential = {
    // The key, not entry.id: the key is what every lookup uses.
    id,
    type: entry.type,
    username: entry.username,
    url: entry.url,
    notes: entry.notes,
    realm: entry.realm,
    verify_ssl: entry.verify_ssl,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
  for (const field of SECRET_FIELDS) {
    retrieved[field] = openCredsSecret(store, id, entry, field);
  }
  return retrieved;
}

export function addCredential(input: AddCredentialInput, actor = 'unknown'): Promise<AddCredentialResult> {
  return audited({ action: 'add', id: input.id, type: input.type, actor }, (target) =>
    addCredentialLocked(input, target),
  );
}

function addCredentialLocked(input: AddCredentialInput, target: AuditTarget): AddCredentialResult {
  if (!input.id || !input.type) {
    throw new Error('id and type are required');
  }
  assertNewId(input.id);
  assertFieldValues(input);

  const store = loadCredsStore();
  if (Object.hasOwn(store, input.id)) {
    throw new Error(`Credential '${input.id}' already exists. Use a different id.`);
  }
  if (Object.keys(store).length >= MAX_CREDENTIALS) {
    throw new Error(`The store holds ${MAX_CREDENTIALS} credentials, which is the limit. Remove one first.`);
  }

  const entry: StoredCredentialEntry = {
    id: input.id,
    type: input.type,
    username: input.username,
    url: input.url,
    notes: input.notes,
    realm: input.realm,
    verify_ssl: input.verify_ssl,
    createdAt: new Date().toISOString(),
  };

  // Every secret-bearing field is encrypted the same way. This used to read
  //   if (input.type === 'apiKey' && input.url) entry.apiKey = encrypt(input.url)
  // which stored the URL — not a secret at all — in the apiKey field, so anything reading
  // credential.apiKey expecting a key got https://host:8006 back. The other four fields
  // (apiKey, sshKey, oauthToken, certificate) were decrypted on read but had no input at all,
  // so they could never be populated by any caller in the first place.
  for (const field of SECRET_FIELDS) {
    const value = input[field];
    if (value) {
      entry[field] = sealCredsSecret(store, input.id, entry, field, value);
    }
  }

  const pinned = pinNotesMarkers(entry);
  sealCredsRecord(store, input.id, entry);

  store[input.id] = entry;
  saveCredsStore(store);

  // READ IT BACK BEFORE CLAIMING SUCCESS. This returned success:true for writes that could not
  // subsequently be decrypted — the store was left holding an unreadable record and the operator
  // learned about it later, from an unrelated tool, as a bare crypto error. A write whose value
  // cannot be recovered is a failed write, and it should say so at the point of writing.
  //
  // Re-reads from disk rather than trusting the in-memory object, so this also catches a store
  // that did not persist where it was expected — the DATA_DIR class of failure.
  try {
    const reread = loadCredsStore();
    const persisted = ownCredsEntry(reread, input.id);
    if (!persisted) {
      throw new Error('the record is absent from the store after saving');
    }
    toRetrievedCredential(reread, input.id, persisted);
  } catch (error) {
    delete store[input.id];
    saveCredsStore(store);
    target.action = 'add-failed';
    target.details = { outcome: 'failed' };
    throw new Error(
      `Credential '${input.id}' was written but could not be read back, so it has been ` +
        `removed rather than left unreadable in the store: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  auditLog('add', input.id, input.type, target.actor, {
    destination: credsDestination(input.id, entry) ?? 'none',
    verify_ssl: entry.verify_ssl !== false,
  });

  return {
    success: true,
    message: `Credential '${input.id}' added successfully.${pinnedNote(pinned)}`,
    id: input.id,
    type: input.type,
  };
}

/** What to say when notes hold what used to be a setting. */
function pinnedNote(pinned: string[]): string {
  return pinned.length === 0
    ? ''
    : ` The notes mention ${pinned.join(' and ')}, but notes are not settings: the default was ` +
        `stored. Pass ${pinned.join(' and ')} as a field to choose another value.`;
}

// Says that a secret is there and nothing about it: not a character, and not its length. updatedAt
// tells an operator whether a change landed.
const MASKED_SECRET = '********';

/** The credential with its secrets masked, or decrypted when `reveal` is set. */
export function getCredential(id: string, reveal = false, actor = 'unknown'): Promise<RetrievedCredential> {
  return audited({ action: reveal ? 'get-reveal' : 'get', id, type: 'unknown', actor }, (target) =>
    getCredentialLocked(id, reveal, target),
  );
}

function getCredentialLocked(id: string, reveal: boolean, target: AuditTarget): RetrievedCredential {
  const store = loadCredsStore();
  const credential = requireEntry(store, target);

  // Decrypted for a masked read too: that is how a caller finds out, without a disclosure, that the
  // key still matches the store. Before the audit line, so a line without an outcome is a read that
  // worked.
  target.details = { outcome: 'failed' };
  const retrieved = toRetrievedCredential(store, id, credential);

  // A reveal is a materially different event from a metadata read, and after the fact its audit
  // line is the only record that a secret left the store. So it is written for exactly the calls
  // that return one: a record that holds no secret has nothing to reveal.
  const disclosed = reveal ? SECRET_FIELDS.filter((field) => credential[field]) : [];
  const recorded =
    disclosed.length > 0
      ? auditLog('get-reveal', id, credential.type, target.actor, { fields: disclosed })
      : auditLog('get', id, credential.type, target.actor);

  // FAIL CLOSED on disclosure specifically. Handing back a plaintext secret is irreversible, so if
  // the one record that it happened cannot be written, the disclosure does not happen either.
  // Deliberately narrow: a metadata read is not irreversible and stays available with the failure
  // reported to the operator, because an unwritable log should not take the whole store offline.
  if (disclosed.length > 0 && !recorded) {
    throw new Error(
      `Refusing to reveal credential '${shown(id)}': the audit log could not be written, and a secret ` +
        `must not leave the store unrecorded. Check write access to the data directory.`,
    );
  }

  if (reveal) {
    return retrieved;
  }

  retrieved.url = shownUrl(retrieved.url);
  for (const field of SECRET_FIELDS) {
    if (credential[field]) {
      retrieved[field] = MASKED_SECRET;
    }
  }
  return retrieved;
}

export function listCredentials(type?: CredentialType, actor = 'unknown'): Promise<ListCredentialsResult> {
  return audited({ action: 'list', id: 'ALL', type: type ?? 'all', actor, details: { outcome: 'failed' } }, () =>
    listCredentialsLocked(type, actor),
  );
}

function listCredentialsLocked(type: CredentialType | undefined, actor: string): ListCredentialsResult {
  const store = loadCredsStore();
  const entries = credsEntries(store).filter(([, credential]) => !type || credential.type === type);
  const key = isBoundCredsStore(store) ? getCredsKey() : undefined;
  const credentials = entries.map(([id, credential]): ListedCredential => {
    if (!credsRecordIsIntact(store, id, credential, key)) {
      // Listed, so that it can be found and removed, without the fields nobody can vouch for.
      return { id, type: credential.type, createdAt: credential.createdAt, unverified: true };
    }
    return {
      id,
      type: credential.type,
      username: credential.username,
      url: shownUrl(credential.url),
      realm: credential.realm,
      verify_ssl: credential.verify_ssl,
      createdAt: credential.createdAt,
    };
  });
  auditLog('list', 'ALL', type ?? 'all', actor, { count: credentials.length });
  return { credentials };
}

// Correcting a credential used to be impossible: addCredential refuses an existing id and
// nothing else could write, so changing one flag meant remove-and-re-add — which forced the
// operator to re-enter every secret just to fix a URL or a TLS setting. An OMITTED field is left
// alone rather than cleared, so a caller fixing the realm cannot accidentally blank the notes.
export function updateCredential(input: UpdateCredentialInput, actor = 'unknown'): Promise<UpdateCredentialResult> {
  return audited({ action: 'update', id: input.id, type: 'unknown', actor }, (target) =>
    updateCredentialLocked(input, target),
  );
}

/**
 * A stored secret is only ever sent to the origin it was stored for, over a connection at least as
 * well checked.
 *
 * Whoever changes either has to supply the secret, which shows they hold it already. Every stored
 * secret counts, not just one: the ones left out would go to the new destination as well. The new
 * value replaces the old, so a wrong one discloses nothing. First giving a url to a record that has
 * none is a change too. So are notes that add or drop the word proxmox, where the url names no port,
 * because that word then decides the port.
 */
function assertSecretsSuppliedForNewDestination(
  credential: StoredCredentialEntry,
  input: UpdateCredentialInput,
  change: DestinationChange,
): void {
  const reasons: string[] = [];
  if (change.to !== undefined) {
    reasons.push(`changes where its secret is sent (from ${change.from} to ${change.to})`);
  }
  if (change.verify_ssl === false) {
    reasons.push('turns off the check of the target certificate (verify_ssl)');
  }
  const missing = SECRET_FIELDS.filter((field) => credential[field] && input[field] === undefined);
  if (reasons.length === 0 || missing.length === 0) {
    return;
  }
  throw new Error(
    `Refusing to update credential '${shown(input.id)}': this ${reasons.join(' and ')}, so the same call ` +
      `must supply its stored secrets again. Missing: ${missing.join(', ')}. Pass the value, or an empty ` +
      `string to remove a secret the credential no longer needs. Nothing was changed.`,
  );
}

interface DestinationChange {
  from?: string;
  to?: string;
  verify_ssl?: boolean;
}

/** Old and new destination settings, where the call changes them. Also what the audit line says. */
function destinationChange(credential: StoredCredentialEntry, input: UpdateCredentialInput): DestinationChange {
  const change: DestinationChange = {};
  const from = credsDestination(input.id, credential) ?? 'none';
  const to =
    credsDestination(input.id, { url: input.url ?? credential.url, notes: input.notes ?? credential.notes }) ?? 'none';
  // Two urls that cannot be read are not known to be the same place.
  if (from !== to || (to === 'unreadable' && input.url !== undefined && input.url !== credential.url)) {
    change.from = from;
    change.to = to;
  }
  if (input.verify_ssl !== undefined && input.verify_ssl !== (credential.verify_ssl !== false)) {
    change.verify_ssl = input.verify_ssl;
  }
  return change;
}

function updateCredentialLocked(input: UpdateCredentialInput, target: AuditTarget): UpdateCredentialResult {
  const store = loadCredsStore();
  const credential = requireEntry(store, target);
  assertFieldValues(input);
  const change = destinationChange(credential, input);
  target.details = { ...change };
  assertSecretsSuppliedForNewDestination(credential, input, change);

  const updated: string[] = [];

  for (const field of ['username', 'url', 'notes', 'realm'] as const) {
    if (input[field] !== undefined) {
      credential[field] = input[field];
      updated.push(field);
    }
  }
  if (input.verify_ssl !== undefined) {
    credential.verify_ssl = input.verify_ssl;
    updated.push('verify_ssl');
  }
  for (const field of SECRET_FIELDS) {
    const value = input[field];
    if (value !== undefined) {
      if (value === '') {
        delete credential[field];
      } else {
        credential[field] = sealCredsSecret(store, input.id, credential, field, value);
      }
      updated.push(field);
    }
  }

  if (updated.length === 0) {
    throw new Error(
      `No fields given to update for '${shown(input.id)}'. Supply at least one of: username, url, notes, ` +
        `realm, verify_ssl, ${SECRET_FIELDS.join(', ')}.`,
    );
  }

  const pinned = pinNotesMarkers(credential);

  target.details = { outcome: 'failed', ...change };
  credential.updatedAt = new Date().toISOString();
  sealCredsRecord(store, input.id, credential);
  store[input.id] = credential;
  saveCredsStore(store);

  // Same read-back guarantee addCredential makes: a write whose value cannot be recovered is a
  // failed write, and the operator should learn that here rather than from an unrelated tool.
  const reread = loadCredsStore();
  const persisted = ownCredsEntry(reread, input.id);
  if (!persisted) {
    throw new Error(`Credential '${shown(input.id)}' vanished from the store after saving.`);
  }
  toRetrievedCredential(reread, input.id, persisted);

  auditLog('update', input.id, credential.type, target.actor, { fields: updated, ...change });
  return {
    success: true,
    message: `Credential '${shown(input.id)}' updated (${updated.join(', ')}).${pinnedNote(pinned)}`,
    id: input.id,
    updated,
  };
}

export function removeCredential(id: string, actor = 'unknown'): Promise<RemoveCredentialResult> {
  return audited({ action: 'remove', id, type: 'unknown', actor }, (target) => removeCredentialLocked(id, target));
}

function removeCredentialLocked(id: string, target: AuditTarget): RemoveCredentialResult {
  const store = loadCredsStore();
  const credential = requireEntry(store, target, true);
  target.details = { outcome: 'failed' };

  delete store[id];
  saveCredsStore(store);
  auditLog('remove', id, credential.type, target.actor);
  return {
    success: true,
    message: `Credential '${shown(id)}' removed.`,
  };
}

export function rotateKey(actor = 'unknown'): Promise<RotateKeyResult> {
  return audited({ action: 'rotate', id: 'ALL', type: 'system', actor }, rotateKeyLocked);
}

function rotateKeyLocked(target: AuditTarget): RotateKeyResult {
  // REFUSE rather than destroy the store. Rotation re-encrypts every value under a new key and
  // writes that key to CREDS_KEY_PATH — but getCredsKey() prefers MCP_CREDS_KEY whenever it is
  // set, and this process cannot change its own environment. So with MCP_CREDS_KEY configured,
  // rotation used to re-encrypt everything under a key that would never be read again, write it
  // to a file nothing consults, and report success. Every credential in the store became
  // permanently unreadable, and the operator found out later from an unrelated tool.
  if (process.env.MCP_CREDS_KEY) {
    throw new Error(
      'Refusing to rotate: the encryption key comes from MCP_CREDS_KEY, which takes precedence ' +
        'over the key file, and this process cannot update its own environment. Rotating here ' +
        'would re-encrypt every credential under a key that is never read again and leave the ' +
        'store unrecoverable. To rotate: generate a new key (openssl rand -base64 32), then ' +
        're-add the credentials under it, then set MCP_CREDS_KEY to the new value and restart. ' +
        'Alternatively unset MCP_CREDS_KEY to manage the key via the key file, where rotation ' +
        'is safe.',
    );
  }

  // Under the lock, and through the journaled protocol in rotateCredsStoreKey: the new key goes to
  // a journal file first, then the re-encrypted store replaces the old one, then the journal
  // replaces the key. This used to write the key and then the store, so a crash between the two
  // left every credential under a key that was no longer on disk. Any crash now resolves, on the
  // next load, to the one key the store on disk is actually under.
  target.details = { outcome: 'failed' };
  rotateCredsStoreKey((oldKey, newKey) => {
    const store = loadCredsStore();
    for (const [id, credential] of credsEntries(store)) {
      const plain = readForRotation(store, id, credential, oldKey);
      for (const [field, value] of plain) {
        credential[field] = sealCredsSecret(store, id, credential, field, value, newKey);
      }
      sealCredsRecord(store, id, credential, newKey);
    }
    return store;
  });
  auditLog('rotate', 'ALL', 'system', target.actor);
  return {
    success: true,
    message: 'Encryption key rotated. All credentials re-encrypted.',
  };
}

/** Every secret of a record. One that cannot be read stops the rotation, and the error says which. */
function readForRotation(
  store: CredentialStore,
  id: string,
  credential: StoredCredentialEntry,
  key: Buffer,
): [(typeof SECRET_FIELDS)[number], string][] {
  assertCredsRecordIntact(store, id, credential, key);
  const plain: [(typeof SECRET_FIELDS)[number], string][] = [];
  for (const field of SECRET_FIELDS) {
    try {
      const value = openCredsSecret(store, id, credential, field, key);
      if (value !== undefined) {
        plain.push([field, value]);
      }
    } catch (error) {
      throw new Error(
        `The key was not rotated, because the ${field} of credential '${shown(id)}' cannot be decrypted: ` +
          `${error instanceof Error ? error.message : String(error)}. Nothing was changed. Enter that secret ` +
          `again with mcp_od_credentials_update, or remove the credential, and rotate again.`,
        { cause: error },
      );
    }
  }
  return plain;
}
