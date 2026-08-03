// CANONICAL credential-store crypto. This file is the single source of truth; the per-plugin
// plugins/src/<name>/src/creds-crypto.ts copies are generated from it by
// plugins/scripts/sync-shared.js. Do NOT edit the per-plugin copies directly — edit this file
// and run: node plugins/scripts/sync-shared.js. The sync is enforced by
// testing/test_shared_ts_sync.js.
//
// WHY THIS FILE EXISTS. The credentials plugin and the proxmox plugin each carried their own
// copy of this crypto. When the store moved from AES-256-CBC to authenticated AES-256-GCM, only
// the credentials copy was updated. The proxmox copy kept reading every value as CBC, so it
// split a gcm:<iv>:<tag>:<ciphertext> value on the colon, base64-decoded the literal text gcm
// into a 2-byte buffer, and handed that to createDecipheriv as an IV. Node rejected it with
// ERR_CRYPTO_INVALID_IV, surfacing as Invalid initialization vector, and EVERY proxmox tool was
// dead for EVERY credential — while the credentials plugin read the same records perfectly.
// Two implementations of one wire format is the bug; the drift was only how it showed up.
//
// Note for anyone editing the comments in this file: plugins/scripts/build-blessed-plugins.js
// scans the COMPILED output for module specifiers with a regex that does not skip comments, so
// a quoted phrase in a comment here is read as a dependency and the bundle fails to build with
// Cannot find module. Keep prose unquoted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// DATA_DIR must be honoured, not assumed to be cwd/data. The systemd unit runs
// with WorkingDirectory=/opt/mcp-open-discovery under ProtectSystem=strict, so
// cwd is READ-ONLY and only DATA_DIR (/var/lib/mcp-open-discovery) is writable.
// Hardcoding cwd made every write here fail with EROFS on a hardened install.
export const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
export const CREDS_STORE_PATH = path.join(DATA_DIR, 'mcp_creds_store.json');
export const CREDS_KEY_PATH = path.join(DATA_DIR, 'mcp_creds_key');
export const AUDIT_LOG_PATH = path.join(DATA_DIR, 'mcp_creds_audit.log');

export function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

// AES-256 needs exactly 32 bytes. Buffer.from(x, 'base64') NEVER throws — it discards
// non-base64 characters and returns whatever it can — so a truncated value, or one that picked
// up a trailing newline from a systemd EnvironmentFile, silently yields a wrong-length key.
// Node then fails somewhere downstream with a message about the cipher rather than about the
// key, which is a long way from telling the operator their key is malformed.
const AES_256_KEY_BYTES = 32;

// AES-256-CBC used a 16-byte IV. Named so the legacy read path can state what it expected
// instead of letting Node reject the length with a message about the cipher.
const CBC_IV_BYTES = 16;

export function getCredsKey(): Buffer {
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
    const key = crypto.randomBytes(AES_256_KEY_BYTES);
    // 0600: only the owner may read the key file (no-op on Windows, harmless).
    fs.writeFileSync(CREDS_KEY_PATH, key, { mode: 0o600 });
    return key;
  }

  return fs.readFileSync(CREDS_KEY_PATH);
}

export function writeCredsKey(key: Buffer): void {
  ensureDataDir();
  fs.writeFileSync(CREDS_KEY_PATH, key, { mode: 0o600 });
  try {
    fs.chmodSync(CREDS_KEY_PATH, 0o600);
  } catch {
    // best-effort; chmod is unsupported/irrelevant on some platforms
  }
}

// AES-256-GCM (authenticated) with a version prefix so ciphertext tampering is detected.
// Format: gcm:<iv_b64>:<authTag_b64>:<ciphertext_b64>. Base64 contains no ':', so split is safe.
export function encryptWith(text: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(text, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  const authTag = cipher.getAuthTag();
  return `gcm:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted}`;
}

export function encrypt(text: string): string {
  return encryptWith(text, getCredsKey());
}

export function decryptWith(data: string, key: Buffer): string {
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
  // This branch used to be a CATCH-ALL: anything without a gcm: prefix was assumed to be CBC.
  // Because Buffer.from(x, 'base64') never throws, a value in neither format decoded to some
  // arbitrary length and createDecipheriv rejected it with Node's verbatim
  // Invalid initialization vector — a message describing this fallback's assumption rather
  // than the actual fault. So: validate the shape here and say what was actually wrong.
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

export function decrypt(data: string): string {
  return decryptWith(data, getCredsKey());
}
