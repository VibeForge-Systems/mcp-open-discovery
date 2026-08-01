import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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
} from './types';

// DATA_DIR must be honoured, not assumed to be cwd/data. The systemd unit runs
// with WorkingDirectory=/opt/mcp-open-discovery under ProtectSystem=strict, so
// cwd is READ-ONLY and only DATA_DIR (/var/lib/mcp-open-discovery) is writable.
// Hardcoding cwd made every write here fail with EROFS on a hardened install.
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const CREDS_STORE_PATH = path.join(DATA_DIR, 'mcp_creds_store.json');
const CREDS_KEY_PATH = path.join(DATA_DIR, 'mcp_creds_key');
const AUDIT_LOG_PATH = path.join(DATA_DIR, 'mcp_creds_audit.log');

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

// AES-256 needs exactly 32 bytes. Buffer.from(x, 'base64') NEVER throws — it discards
// non-base64 characters and returns whatever it can — so a truncated value, or one that picked
// up a trailing newline from a systemd EnvironmentFile, silently yields a wrong-length key.
// Node then fails somewhere downstream with a message about the cipher rather than about the
// key, which is a long way from telling the operator their key is malformed.
//
// Note for anyone editing the comments in this file: plugins/scripts/build-blessed-plugins.js
// scans the COMPILED output for module specifiers with a regex that does not skip comments, so
// a quoted phrase in a comment here is read as a dependency and the bundle fails to build with
// `Cannot find module '<your phrase>/package.json'`. Keep prose unquoted.
const AES_256_KEY_BYTES = 32;

function getCredsKey(): Buffer {
  if (process.env.MCP_CREDS_KEY) {
    const key = Buffer.from(process.env.MCP_CREDS_KEY, 'base64');
    if (key.length !== AES_256_KEY_BYTES) {
      throw new Error(
        `MCP_CREDS_KEY must be ${AES_256_KEY_BYTES} bytes base64-encoded, but decoded to ` +
          `${key.length}. Generate one with: openssl rand -base64 32. ` +
          `(A trailing newline or a truncated copy decodes to the wrong length without error.)`,
      );
    }
    return key;
  }

  if (!fs.existsSync(CREDS_KEY_PATH)) {
    ensureDataDir();
    const key = crypto.randomBytes(32);
    // 0600: only the owner may read the key file (no-op on Windows, harmless).
    fs.writeFileSync(CREDS_KEY_PATH, key, { mode: 0o600 });
    return key;
  }

  return fs.readFileSync(CREDS_KEY_PATH);
}

// AES-256-CBC used a 16-byte IV. Named so the legacy read path can state what it expected
// instead of letting Node reject the length with a message about the cipher.
const CBC_IV_BYTES = 16;

// AES-256-GCM (authenticated) with a version prefix so ciphertext tampering is detected.
// Format: gcm:<iv_b64>:<authTag_b64>:<ciphertext_b64>. Base64 contains no ':', so split is safe.
function encryptWith(text: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(text, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  const authTag = cipher.getAuthTag();
  return `gcm:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted}`;
}

function encrypt(text: string): string {
  return encryptWith(text, getCredsKey());
}

function decryptWith(data: string, key: Buffer): string {
  // New authenticated format.
  if (data.startsWith('gcm:')) {
    const [, ivB64, tagB64, ciphertext] = data.split(':');
    if (!ivB64 || !tagB64 || ciphertext === undefined) {
      throw new Error('Invalid encrypted data format');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    let plain = decipher.update(ciphertext, 'base64', 'utf8');
    plain += decipher.final('utf8'); // throws if the auth tag does not verify (tamper detected)
    return plain;
  }

  // Legacy AES-256-CBC format (iv_b64:ciphertext_b64) — read for back-compat; values are
  // re-encrypted as GCM on the next write/rotate. No re-entry required.
  //
  // This branch used to be a CATCH-ALL: anything without a `gcm:` prefix was assumed to be CBC.
  // Because Buffer.from(x, 'base64') never throws, a value in neither format decoded to some
  // arbitrary length and createDecipheriv rejected it with Node's verbatim
  // "Invalid initialization vector" — a message describing this fallback's assumption rather
  // than the actual fault. Four reproductions of that error on a live server told us only that
  // segment 0 was not 16 bytes; they could not distinguish a corrupt record from a foreign one
  // from a plaintext one. So: validate the shape here and say what was actually wrong.
  const parts = data.split(':');
  if (parts.length < 2 || parts[0] === undefined) {
    throw new Error(
      'Unrecognised credential format: expected `gcm:<iv>:<tag>:<ciphertext>` (current) or ' +
        '`<iv>:<ciphertext>` (legacy CBC), but the value contains no separator. ' +
        'This value was not written by this store.',
    );
  }
  const iv = Buffer.from(parts[0], 'base64');
  if (iv.length !== CBC_IV_BYTES) {
    throw new Error(
      `Unrecognised credential format: no \`gcm:\` prefix, so this was read as legacy CBC, but ` +
        `its first segment decodes to ${iv.length} bytes rather than ${CBC_IV_BYTES}. ` +
        `The value is in neither supported format — it is not merely encrypted with a ` +
        `different key, which would fail later with a decrypt error instead. Check that ` +
        `DATA_DIR resolves to the same store this credential was written to.`,
    );
  }
  const encrypted = parts.slice(1).join(':');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  let plain = decipher.update(encrypted, 'base64', 'utf8');
  plain += decipher.final('utf8');
  return plain;
}

function decrypt(data: string): string {
  return decryptWith(data, getCredsKey());
}

function loadCredsStore(): CredentialStore {
  if (!fs.existsSync(CREDS_STORE_PATH)) {
    return {};
  }

  try {
    return JSON.parse(fs.readFileSync(CREDS_STORE_PATH, 'utf8')) as CredentialStore;
  } catch {
    return {};
  }
}

function saveCredsStore(store: CredentialStore): void {
  ensureDataDir();
  fs.writeFileSync(CREDS_STORE_PATH, JSON.stringify(store, null, 2), { mode: 0o600 });
  // mode only applies on create; enforce 0600 on an existing file too (no-op on Windows).
  try {
    fs.chmodSync(CREDS_STORE_PATH, 0o600);
  } catch {
    // best-effort; chmod is unsupported/irrelevant on some platforms
  }
}

function auditLog(action: string, id: string, type: CredentialType | 'system'): void {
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
  } catch {
  }
}

function toRetrievedCredential(entry: StoredCredentialEntry): RetrievedCredential {
  return {
    id: entry.id,
    type: entry.type,
    username: entry.username,
    url: entry.url,
    notes: entry.notes,
    createdAt: entry.createdAt,
    password: entry.password ? decrypt(entry.password) : undefined,
    apiKey: entry.apiKey ? decrypt(entry.apiKey) : undefined,
    sshKey: entry.sshKey ? decrypt(entry.sshKey) : undefined,
    oauthToken: entry.oauthToken ? decrypt(entry.oauthToken) : undefined,
    certificate: entry.certificate ? decrypt(entry.certificate) : undefined,
  };
}

export function addCredential(input: AddCredentialInput): AddCredentialResult {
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
    createdAt: new Date().toISOString(),
  };

  if (input.password) {
    entry.password = encrypt(input.password);
  }

  if (input.type === 'apiKey' && input.url) {
    entry.apiKey = encrypt(input.url);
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

export function getCredential(id: string): RetrievedCredential {
  const store = loadCredsStore();
  const credential = store[id];
  if (!credential) {
    throw new Error(`Credential '${id}' not found.`);
  }

  auditLog('get', id, credential.type);
  return toRetrievedCredential(credential);
}

export function listCredentials(type?: CredentialType): ListCredentialsResult {
  const store = loadCredsStore();
  return {
    credentials: Object.values(store)
      .filter((credential) => !type || credential.type === type)
      .map((credential) => ({
        id: credential.id,
        type: credential.type,
        username: credential.username,
        url: credential.url,
        createdAt: credential.createdAt,
      })),
  };
}

export function removeCredential(id: string): RemoveCredentialResult {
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
  const store = loadCredsStore();
  const oldKey = getCredsKey();
  const newKey = crypto.randomBytes(32);

  for (const credential of Object.values(store)) {
    for (const field of ['password', 'apiKey', 'sshKey', 'oauthToken', 'certificate'] as const) {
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

  fs.writeFileSync(CREDS_KEY_PATH, newKey, { mode: 0o600 });
  try {
    fs.chmodSync(CREDS_KEY_PATH, 0o600);
  } catch {
    // best-effort
  }
  saveCredsStore(store);
  auditLog('rotate', 'ALL', 'system');
  return {
    success: true,
    message: 'Encryption key rotated. All credentials re-encrypted.',
  };
}