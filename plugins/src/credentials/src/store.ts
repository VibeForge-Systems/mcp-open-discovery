import fs from 'node:fs';

// The crypto and the store paths live in a canonical module vendored into every plugin that
// reads this store — see plugins/scripts/creds-crypto-canonical.ts. A second private copy here
// is exactly what killed the proxmox tool family: it kept reading CBC after this side moved to
// authenticated GCM, and every proxmox tool died on Invalid initialization vector.
import {
  AUDIT_LOG_PATH,
  CREDS_SECRET_FIELDS,
  decrypt,
  decryptWith,
  encrypt,
  encryptWith,
  ensureDataDir,
  readCredsStoreFile,
  rotateCredsStoreKey,
  withCredsLock,
  writeCredsStoreFile,
} from './creds-crypto';
import type {
  AddCredentialInput,
  AddCredentialResult,
  CredentialStore,
  CredentialType,
  ListCredentialsResult,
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

/**
 * Append one audit entry. Returns whether it was actually written.
 *
 * This used to be a bare `catch {}`. Under a read-only filesystem grant that meant a `get` with
 * reveal=true RETURNED THE PLAINTEXT SECRET AND WROTE NO AUDIT LINE, reporting success — measured,
 * not hypothetical. "Read-only" is therefore not a safe posture for a credential store: it permits
 * disclosure while disabling the only record that disclosure happened.
 *
 * It does not throw, because a full disk must not take every credential operation offline. It
 * reports instead, and returns false so a CALLER handling something irreversible can decide to
 * fail closed. See getCredential.
 */
function auditLog(action: string, id: string, type: CredentialType | 'system'): boolean {
  try {
    ensureDataDir();
    const entry = {
      timestamp: new Date().toISOString(),
      action,
      id,
      type,
      pid: process.pid,
    };
    fs.appendFileSync(AUDIT_LOG_PATH, `${JSON.stringify(entry)}\n`);
    return true;
  } catch (error) {
    // stderr, never the tool response: an audit failure is an operator problem, and routing it to
    // the caller would tell whoever triggered it exactly which record is not being kept.
    console.error(
      `[credentials] AUDIT WRITE FAILED for action='${action}' id='${id}': ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        `The audit log at ${AUDIT_LOG_PATH} is not recording.`,
    );
    return false;
  }
}

// The encrypted-at-rest fields, in one place so the write path, the read path and the key
// rotation cannot disagree about which fields hold secrets.
export const SECRET_FIELDS = CREDS_SECRET_FIELDS;

function toRetrievedCredential(entry: StoredCredentialEntry): RetrievedCredential {
  return {
    id: entry.id,
    type: entry.type,
    username: entry.username,
    url: entry.url,
    notes: entry.notes,
    realm: entry.realm,
    verify_ssl: entry.verify_ssl,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    password: entry.password ? decrypt(entry.password) : undefined,
    apiKey: entry.apiKey ? decrypt(entry.apiKey) : undefined,
    sshKey: entry.sshKey ? decrypt(entry.sshKey) : undefined,
    oauthToken: entry.oauthToken ? decrypt(entry.oauthToken) : undefined,
    certificate: entry.certificate ? decrypt(entry.certificate) : undefined,
  };
}

export function addCredential(input: AddCredentialInput): AddCredentialResult {
  return withCredsLock(() => addCredentialLocked(input));
}

function addCredentialLocked(input: AddCredentialInput): AddCredentialResult {
  if (!input.id || !input.type) {
    throw new Error('id and type are required');
  }

  const store = loadCredsStore();
  if (store[input.id]) {
    throw new Error(`Credential '${input.id}' already exists. Use a different id.`);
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
      entry[field] = encrypt(value);
    }
  }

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
    const persisted = loadCredsStore()[input.id];
    if (!persisted) {
      throw new Error('the record is absent from the store after saving');
    }
    toRetrievedCredential(persisted);
  } catch (error) {
    delete store[input.id];
    saveCredsStore(store);
    auditLog('add-failed', input.id, input.type);
    throw new Error(
      `Credential '${input.id}' was written but could not be read back, so it has been ` +
        `removed rather than left unreadable in the store: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  auditLog('add', input.id, input.type);

  return {
    success: true,
    message: `Credential '${input.id}' added successfully.`,
    id: input.id,
    type: input.type,
  };
}

// Keeps the last 4 characters so an operator can still tell two credentials apart or confirm a
// rotation landed, without the value itself entering the transcript. Short secrets reveal
// nothing at all rather than most of themselves.
function maskSecret(value: string): string {
  return value.length <= 8 ? '********' : `${'*'.repeat(8)}${value.slice(-4)}`;
}

export function getCredential(id: string, reveal = false): RetrievedCredential {
  return withCredsLock(() => getCredentialLocked(id, reveal));
}

function getCredentialLocked(id: string, reveal = false): RetrievedCredential {
  const store = loadCredsStore();
  const credential = store[id];
  if (!credential) {
    throw new Error(`Credential '${id}' not found.`);
  }

  // Distinguish the two in the audit log: a reveal is a materially different event from a
  // metadata read, and after the fact it is the only record that a secret left the store.
  const audited = auditLog(reveal ? 'get-reveal' : 'get', id, credential.type);

  // FAIL CLOSED on disclosure specifically. Handing back a plaintext secret is irreversible, so if
  // the one record that it happened cannot be written, the disclosure does not happen either.
  // Deliberately narrow: a metadata read is not irreversible and stays available with the failure
  // reported to the operator, because an unwritable log should not take the whole store offline.
  if (reveal && !audited) {
    throw new Error(
      `Refusing to reveal credential '${id}': the audit log could not be written, and a secret ` +
        `must not leave the store unrecorded. Check write access to the data directory.`,
    );
  }

  const retrieved = toRetrievedCredential(credential);
  if (reveal) {
    return retrieved;
  }

  for (const field of SECRET_FIELDS) {
    const value = retrieved[field];
    if (value) {
      retrieved[field] = maskSecret(value);
    }
  }
  return retrieved;
}

export function listCredentials(type?: CredentialType): ListCredentialsResult {
  return withCredsLock(() => listCredentialsLocked(type));
}

function listCredentialsLocked(type?: CredentialType): ListCredentialsResult {
  const store = loadCredsStore();
  return {
    credentials: Object.values(store)
      .filter((credential) => !type || credential.type === type)
      .map((credential) => ({
        id: credential.id,
        type: credential.type,
        username: credential.username,
        url: credential.url,
        realm: credential.realm,
        verify_ssl: credential.verify_ssl,
        createdAt: credential.createdAt,
      })),
  };
}

// Correcting a credential used to be impossible: addCredential refuses an existing id and
// nothing else could write, so changing one flag meant remove-and-re-add — which forced the
// operator to re-enter every secret just to fix a URL or a TLS setting. An OMITTED field is left
// alone rather than cleared, so a caller fixing verify_ssl cannot accidentally blank the notes.
export function updateCredential(input: UpdateCredentialInput): UpdateCredentialResult {
  return withCredsLock(() => updateCredentialLocked(input));
}

function updateCredentialLocked(input: UpdateCredentialInput): UpdateCredentialResult {
  const store = loadCredsStore();
  const credential = store[input.id];
  if (!credential) {
    throw new Error(`Credential '${input.id}' not found.`);
  }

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
      credential[field] = encrypt(value);
      updated.push(field);
    }
  }

  if (updated.length === 0) {
    throw new Error(
      `No fields given to update for '${input.id}'. Supply at least one of: username, url, notes, ` +
        `realm, verify_ssl, ${SECRET_FIELDS.join(', ')}.`,
    );
  }

  credential.updatedAt = new Date().toISOString();
  store[input.id] = credential;
  saveCredsStore(store);

  // Same read-back guarantee addCredential makes: a write whose value cannot be recovered is a
  // failed write, and the operator should learn that here rather than from an unrelated tool.
  const persisted = loadCredsStore()[input.id];
  if (!persisted) {
    throw new Error(`Credential '${input.id}' vanished from the store after saving.`);
  }
  toRetrievedCredential(persisted);

  auditLog('update', input.id, credential.type);
  return {
    success: true,
    message: `Credential '${input.id}' updated (${updated.join(', ')}).`,
    id: input.id,
    updated,
  };
}

export function removeCredential(id: string): RemoveCredentialResult {
  return withCredsLock(() => removeCredentialLocked(id));
}

function removeCredentialLocked(id: string): RemoveCredentialResult {
  const store = loadCredsStore();
  const credential = store[id];
  if (!credential) {
    throw new Error(`Credential '${id}' not found.`);
  }

  delete store[id];
  saveCredsStore(store);
  auditLog('remove', id, credential.type);
  return {
    success: true,
    message: `Credential '${id}' removed.`,
  };
}

export function rotateKey(): RotateKeyResult {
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
  withCredsLock(() =>
    rotateCredsStoreKey((oldKey, newKey) => {
      const store = loadCredsStore();
      for (const credential of Object.values(store)) {
        for (const field of SECRET_FIELDS) {
          const value = credential[field];
          if (!value) {
            continue;
          }

          // Decrypt with the OLD key (auto-detects legacy CBC vs GCM) and re-encrypt with the NEW
          // key as GCM — this also migrates any remaining legacy CBC values to the authenticated format.
          const plain = decryptWith(value, oldKey);
          credential[field] = encryptWith(plain, newKey);
        }
      }
      return store;
    }),
  );
  auditLog('rotate', 'ALL', 'system');
  return {
    success: true,
    message: 'Encryption key rotated. All credentials re-encrypted.',
  };
}
