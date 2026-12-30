import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * install.lock.json is NOT a verification record. It is archive content.
 *
 * Three marketplace tools used to read `<extractionRoot>/install.lock.json` and echo its
 * `signatureVerified` / `signerKeyId` straight back to the operator as the signature section of
 * their output. Nothing in this repository has ever written that file — those reads were its only
 * references — and the extraction root IS the extracted archive. So the file the operator's only
 * signature readout came from was supplied by the very plugin being audited: ship
 * `{"signatureVerified": true, "signerKeyId": "vibeforge-primary-v1"}` in the zip and the audit
 * tool reports the plugin as signed by the first-party key.
 *
 * The truthful source is the `signature_verified` / `signer_key_id` columns on the `plugins`
 * table, written from `verifySignatures()` during install. Those are what the tools read now.
 *
 * This module exists for the OTHER half of the decision: what to do when the file is there
 * anyway. Silently ignoring it would throw away a signal. A file that nothing writes, appearing
 * in an extraction root, is either a plugin author's confusion or a forgery aimed at exactly the
 * readout that used to exist — and when its claims contradict the database it is the latter until
 * proven otherwise. So it is surfaced, always labelled as an untrusted archive-supplied CLAIM,
 * and never as a result.
 *
 * Field naming here is load-bearing. Every claim-carrying field is prefixed `claimed*` so that no
 * consumer — a dashboard, a grep, a future maintainer skimming JSON — can mistake it for the
 * verdict. The verdict lives beside it under `verified`, sourced from the database.
 */

/**
 * - `absent`     — no file. The expected state.
 * - `unexpected` — a file that nothing in this server writes is present, but its claims (if any)
 *                  do not contradict the database.
 * - `unreadable` — present, and a link, not a regular file, oversized or not parseable JSON. Still
 *                  unexpected.
 * - `tampering`  — present AND its signature claims contradict the database row.
 */
export type InstallLockStatus = 'absent' | 'unexpected' | 'unreadable' | 'tampering';

export interface DatabaseSignatureTruth {
  /** `plugins.signature_verified`, written by verifySignatures() at install time. */
  verified: boolean;
  /** `plugins.signer_key_id`, or null when no signature verified. */
  signerKeyId: string | null;
}

export interface InstallLockFinding {
  present: boolean;
  status: InstallLockStatus;
  /**
   * Always false, and deliberately not a computed value: there is no configuration, no signer and
   * no code path under which content from the extraction root becomes trustworthy. It is emitted
   * so the untrustworthiness travels with the data into whatever renders it.
   */
  trusted: false;
  sizeBytes: number | null;
  /** sha256 of the file as found, so an operator can chase it without us rendering its text. */
  sha256: string | null;
  claimedSignatureVerified: boolean | null;
  claimedSignerKeyId: string | null;
  note: string;
}

/**
 * A lock file is a few hundred bytes. The cap is here because this path reads a file an attacker
 * chose the size of, and readFileSync on a 4 GB "lock file" is a denial of service that arrives
 * dressed as an audit.
 */
const MAX_LOCK_BYTES = 64 * 1024;

const ABSENT_NOTE =
  'No install.lock.json in the extraction root, which is the expected state: nothing in this server writes that file.';

const UNEXPECTED_NOTE =
  'An install.lock.json is present in the extraction root. Nothing in this server writes that file, so it was supplied by the plugin archive. Its contents are an untrusted claim, not a verification result. The signature verdict above comes from the plugin database.';

const UNREADABLE_NOTE =
  'An install.lock.json is present in the extraction root but is not a regular file holding JSON within the size cap. Nothing in this server writes that file, so it was supplied by the plugin archive. The signature verdict above comes from the plugin database.';

const TAMPERING_NOTE =
  'TAMPERING SIGNAL: the archive-supplied install.lock.json makes signature claims that contradict the plugin database. Nothing in this server writes that file, and the database row is the authority. Treat this archive as hostile and investigate its origin.';

// O_NOFOLLOW: a link swapped in after the lstat is refused, not followed. O_NONBLOCK: a FIFO does not
// hang the open; fstat then refuses it.
const LOCK_OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/** The file's content, or null when it is not a regular file of at most MAX_LOCK_BYTES. */
function readBoundedFile(filePath: string): Buffer | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, LOCK_OPEN_FLAGS);
    if (!fs.fstatSync(fd).isFile()) {
      return null;
    }
    // One byte more than the cap, so a file over it is seen as one whatever its stated size.
    const content = Buffer.alloc(MAX_LOCK_BYTES + 1);
    let length = 0;
    while (length < content.length) {
      const read = fs.readSync(fd, content, length, content.length - length, null);
      if (read === 0) {
        break;
      }
      length += read;
    }
    return length > MAX_LOCK_BYTES ? null : content.subarray(0, length);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/** Parse to a JSON OBJECT or nothing. A bare `true` or `"x"` is not a lock file. */
function parseJsonObject(raw: Buffer): Record<string, unknown> | null {
  try {
    const candidate: unknown = JSON.parse(raw.toString('utf8'));
    return candidate !== null && typeof candidate === 'object' ? (candidate as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function claimedBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/**
 * A claimed key id is attacker-chosen text that ends up in an operator's terminal, so it is
 * bounded. The truncation marker is deliberate: it cannot equal a real signer key id, so trimming
 * the output can never turn a disagreement into agreement in the comparison below.
 */
const MAX_CLAIM_CHARS = 128;

function claimedString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  return value.length <= MAX_CLAIM_CHARS ? value : `${value.slice(0, MAX_CLAIM_CHARS)}…(truncated)`;
}

/**
 * Inspect `<rootDir>/install.lock.json` and describe it as a claim, never as a verdict.
 *
 * `truth` is the database row. It is passed in rather than looked up here so that this stays a
 * pure comparison — the caller has already read the authoritative record and this function cannot
 * accidentally become a second, competing source of signature state.
 */
export function inspectInstallLock(rootDir: string, truth: DatabaseSignatureTruth): InstallLockFinding {
  const lockPath = path.join(rootDir, 'install.lock.json');
  const absent: InstallLockFinding = {
    present: false,
    status: 'absent',
    trusted: false,
    sizeBytes: null,
    sha256: null,
    claimedSignatureVerified: null,
    claimedSignerKeyId: null,
    note: ABSENT_NOTE,
  };

  // lstat, so a link is seen as a link: its target is not opened, and nothing about it is reported.
  const entry = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!entry) {
    return absent;
  }

  const raw = entry.isFile() ? readBoundedFile(lockPath) : null;
  if (raw === null) {
    return {
      present: true,
      status: 'unreadable',
      trusted: false,
      sizeBytes: entry.isFile() ? entry.size : null,
      sha256: null,
      claimedSignatureVerified: null,
      claimedSignerKeyId: null,
      note: UNREADABLE_NOTE,
    };
  }

  const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
  const parsed = parseJsonObject(raw);

  if (parsed === null) {
    return {
      present: true,
      status: 'unreadable',
      trusted: false,
      sizeBytes: raw.byteLength,
      sha256,
      claimedSignatureVerified: null,
      claimedSignerKeyId: null,
      note: UNREADABLE_NOTE,
    };
  }

  const claimedSignatureVerified = claimedBoolean(parsed.signatureVerified);
  const claimedSignerKeyId = claimedString(parsed.signerKeyId);

  // A claim contradicts the database when it OVERSTATES (the classic forgery: claims signed while
  // the row says unsigned), when it UNDERSTATES, or when it names a different signer than the key
  // the install actually verified against. All three are the same event — a file disagreeing with
  // the authority — and none of them are worth a separate severity.
  const contradicts =
    (claimedSignatureVerified !== null && claimedSignatureVerified !== truth.verified) ||
    (claimedSignerKeyId !== null && claimedSignerKeyId !== truth.signerKeyId);

  return {
    present: true,
    status: contradicts ? 'tampering' : 'unexpected',
    trusted: false,
    sizeBytes: raw.byteLength,
    sha256,
    claimedSignatureVerified,
    claimedSignerKeyId,
    note: contradicts ? TAMPERING_NOTE : UNEXPECTED_NOTE,
  };
}

/** The one-line operator summary for a finding, for the markdown/table renderings. */
export function describeInstallLock(finding: InstallLockFinding): string {
  switch (finding.status) {
    case 'absent':
      return 'none (expected)';
    case 'unexpected':
      return 'archive-supplied file present (claims are not verification)';
    case 'unreadable':
      return 'archive-supplied file present but unreadable';
    case 'tampering':
      return 'TAMPERING: archive-supplied claims contradict the database';
    default:
      return 'unknown';
  }
}
