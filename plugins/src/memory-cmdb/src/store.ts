import fs from 'node:fs';
import path from 'node:path';

import { parseEnvFlag } from './env-flag';
import { DEFAULT_QUERY_LIMIT, MAX_MEMORY_KEY_LENGTH, MAX_QUERY_LIMIT, MAX_QUERY_PATTERN_LENGTH } from './types';
import type {
  CiValue,
  MemoryClearResult,
  MemoryGetResult,
  MemoryMigrateResult,
  MemoryMutationResult,
  MemoryQueryResult,
  MemorySaveResult,
  MemoryStatsResult,
} from './types';

type MemoryStoreRow = {
  ci_key: string;
  ci_data: string;
};

type StatsRow = {
  total_cis: number;
  total_size: number;
  oldest: string | null;
  newest: string | null;
};

type AuditRow = {
  count: number;
};

type Statement<Result = unknown> = {
  all: () => Result[];
  get: () => Result;
  run: (...args: unknown[]) => { changes: number };
};

type SQLiteDatabase = {
  pragma: (statement: string) => void;
  exec: (statement: string) => void;
  prepare: <Result = unknown>(statement: string) => Statement<Result>;
  transaction: <Result>(run: () => Result) => (() => Result) & { immediate: () => Result };
  close: () => void;
};

const Database = require('better-sqlite3') as new (databasePath: string) => SQLiteDatabase;

const GLOBAL_KEY = '__MCP_OD_MEMORY_CMDB__';
const DEFAULT_AUTO_SAVE_INTERVAL = 30000;
const AUTO_SAVE_INTERVAL = autoSaveInterval();
// On unless switched off with the repository's one boolean rule (env-flag.ts). It used to stay on
// for every value but the exact string 'false', so MEMORY_AUTO_SAVE=0 or =off persisted anyway.
const AUTO_SAVE_ENABLED = parseEnvFlag('MEMORY_AUTO_SAVE', process.env.MEMORY_AUTO_SAVE, true);

// How many rows memory_audit keeps. The newest stay.
const MAX_AUDIT_ROWS = 10000;
// How much stored JSON one query answer may hold. A single larger item is still returned alone.
const MAX_QUERY_PAGE_BYTES = 1024 * 1024;
const LEGACY_DATA_FILE = 'memory_data.json';
const MAX_LEGACY_FILE_BYTES = 50 * 1024 * 1024;

// setInterval runs every millisecond when it is given a delay it cannot use, so such a value means
// the default.
function autoSaveInterval(): number {
  const value = parseInt(process.env.MEMORY_AUTO_SAVE_INTERVAL ?? '', 10);
  return value >= 1 && value <= 2147483647 ? value : DEFAULT_AUTO_SAVE_INTERVAL;
}

function limitFromEnv(name: string, text: string | undefined, fallback: number): number {
  const raw = text?.trim();
  if (!raw) {
    return fallback;
  }
  const value = /^\d{1,9}$/.test(raw) ? Number(raw) : 0;
  if (value < 1) {
    throw new Error(`${name} must be a whole number from 1 to 999999999`);
  }
  return value;
}

type StoredCi = {
  value: CiValue;
  // The key and the JSON text, in UTF-8.
  bytes: number;
};

type GlobalMemoryState = {
  // A Map, so that no key can reach an object prototype.
  cis: Map<string, StoredCi>;
  totalBytes: number;
  // Keys whose value in memory is not in the database yet: empty unless a write failed.
  unsaved: Set<string>;
  memoryDb: MemoryDB;
  autoSaveTimer: NodeJS.Timeout | null;
};

const globalState = globalThis as typeof globalThis & {
  [GLOBAL_KEY]?: GlobalMemoryState;
};

/**
 * Remove a file's access for other accounts, and write access for its group. Group read is left
 * alone: an operator may have granted it.
 */
function closeToOthers(file: string): void {
  try {
    const mode = fs.statSync(file).mode & 0o777;
    if ((mode & 0o027) !== 0) {
      fs.chmodSync(file, mode & ~0o027);
    }
  } catch {
    // absent, not the owner, or no modes here
  }
}

class MemoryDB {
  private readonly db: SQLiteDatabase;

  constructor() {
    const dbPath =
      process.env.MEMORY_DB_PATH ||
      path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'mcp_memory.db');
    const dataDir = path.dirname(dbPath);

    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    }
    // Create the file before SQLite does, which would use the umask. SQLite gives the -wal and -shm
    // files the mode of the database file.
    if (dbPath !== ':memory:') {
      if (!fs.existsSync(dbPath)) {
        fs.closeSync(fs.openSync(dbPath, 'a', 0o600));
      }
      for (const suffix of ['', '-wal', '-shm']) {
        closeToOthers(`${dbPath}${suffix}`);
      }
    }

    this.db = new Database(dbPath);
    try {
      this.db.pragma('journal_mode = WAL');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS memory_store (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          ci_key     TEXT    UNIQUE NOT NULL,
          ci_data    TEXT    NOT NULL,
          ci_type    TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS memory_audit (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          action     TEXT    NOT NULL,
          ci_key     TEXT,
          details    TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        DROP TABLE IF EXISTS memory_keys;
      `);
      this.shrinkOldAudit();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  getMemoryData(): MemoryStoreRow[] {
    return this.db.prepare<MemoryStoreRow>('SELECT ci_key, ci_data FROM memory_store ORDER BY updated_at DESC').all();
  }

  /** Write the rows, each with one audit line, all of them or none. */
  storeMemoryData(rows: Array<{ key: string; data: string; type: string }>): void {
    const upsert = this.db.prepare(
      `
        INSERT INTO memory_store (ci_key, ci_data, ci_type, updated_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(ci_key) DO UPDATE SET ci_data=excluded.ci_data, ci_type=excluded.ci_type, updated_at=excluded.updated_at
      `,
    );
    this.db.transaction(() => {
      for (const { key, data, type } of rows) {
        upsert.run(key, data, type);
        this.audit('store', key, `type=${type}`);
      }
      this.pruneAudit();
    })();
  }

  clearAllData(): number {
    return this.db.transaction(() => {
      const result = this.db.prepare('DELETE FROM memory_store').run();
      this.audit('clear', 'ALL', 'Cleared all memory data');
      this.pruneAudit();
      return result.changes;
    })();
  }

  getStats(): StatsRow & { audit_entries: number } {
    const row = this.db
      .prepare<StatsRow>(
        'SELECT COUNT(*) as total_cis, COALESCE(SUM(LENGTH(CAST(ci_data AS BLOB))),0) as total_size, MIN(created_at) as oldest, MAX(updated_at) as newest FROM memory_store',
      )
      .get();
    const audit = this.db.prepare<AuditRow>('SELECT COUNT(*) as count FROM memory_audit').get();
    return {
      ...row,
      audit_entries: audit.count,
    };
  }

  private audit(action: string, ciKey: string, details: string): void {
    this.db.prepare('INSERT INTO memory_audit (action, ci_key, details) VALUES (?, ?, ?)').run(action, ciKey, details);
  }

  private pruneAudit(): void {
    this.db.exec(`DELETE FROM memory_audit WHERE id <= (SELECT MAX(id) FROM memory_audit) - ${MAX_AUDIT_ROWS}`);
  }

  /**
   * Older versions added a row for every item on every save, so the table can hold millions. Keep the
   * newest and give the space back. Copying the rows to keep takes a fraction of the time that
   * deleting all the others does.
   */
  private shrinkOldAudit(): void {
    const oldRows = (): boolean =>
      this.db.prepare<AuditRow>('SELECT COUNT(*) as count FROM memory_audit').get().count > MAX_AUDIT_ROWS;
    if (!oldRows()) {
      return;
    }
    // Immediate: the lock is taken, and waited for, before the first read. A transaction that starts
    // with a read fails at once when another server on this database writes in between.
    this.db
      .transaction(() => {
        if (oldRows()) {
          this.db.exec(`
            CREATE TEMP TABLE audit_to_keep AS SELECT * FROM memory_audit ORDER BY id DESC LIMIT ${MAX_AUDIT_ROWS};
            DELETE FROM memory_audit;
            INSERT INTO memory_audit SELECT * FROM audit_to_keep ORDER BY id;
            DROP TABLE audit_to_keep;
          `);
        }
      })
      .immediate();
    try {
      this.db.exec('VACUUM');
      this.db.pragma('wal_checkpoint(TRUNCATE)');
    } catch {
      // Another process has the database open, or the disk is full. SQLite reuses the space.
    }
  }
}

function determineCiType(value: CiValue): string {
  if (value.hostname || value.ip_address) {
    return 'host';
  }
  if (value.cluster_name || value.proxmox_version) {
    return 'cluster';
  }
  if (value.service_name || value.protocol) {
    return 'service';
  }
  if (value.network_range || value.gateway) {
    return 'network';
  }
  if (value.storage_type || value.total_capacity) {
    return 'storage';
  }
  return 'general';
}

function storedBytes(key: string, json: string): number {
  return Buffer.byteLength(key) + Buffer.byteLength(json);
}

function ensureInitialized(): GlobalMemoryState {
  const existing = globalState[GLOBAL_KEY];
  // Another version of this plugin may have run in this process and left its own form of the state.
  if (existing?.cis instanceof Map) {
    return existing;
  }
  if (existing?.autoSaveTimer) {
    clearInterval(existing.autoSaveTimer);
  }

  // Set only once everything is loaded, so that a failure here is tried again at the next call.
  const state: GlobalMemoryState = {
    cis: new Map(),
    totalBytes: 0,
    unsaved: new Set(),
    memoryDb: new MemoryDB(),
    autoSaveTimer: null,
  };
  let rows: MemoryStoreRow[];
  try {
    rows = state.memoryDb.getMemoryData();
  } catch (error) {
    state.memoryDb.close();
    throw error;
  }
  for (const row of rows) {
    try {
      // An older import could store a value that is not an object. It is still served.
      const value = JSON.parse(row.ci_data) as CiValue | null;
      if (value !== null) {
        keepInMemory(state, row.ci_key, { value, bytes: storedBytes(row.ci_key, row.ci_data) });
      }
    } catch {
      // not JSON: the row stays in the database and is not served
    }
  }

  if (AUTO_SAVE_ENABLED) {
    state.autoSaveTimer = setInterval(() => {
      try {
        writeUnsaved(state);
      } catch (error) {
        console.error(
          `[memory-cmdb] automatic save failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    }, AUTO_SAVE_INTERVAL);

    // unref so a periodic background save cannot, by itself, hold the process open. Without
    // this the timer is a live handle forever: merely requiring this module made a Node process
    // unable to exit on its own, which turns any graceful shutdown into a hang and made a
    // one-shot script that touched memory-cmdb wait for a SIGKILL. The timer still fires
    // normally for as long as the server is actually running.
    state.autoSaveTimer.unref?.();
  }

  globalState[GLOBAL_KEY] = state;
  return state;
}

function keepInMemory(state: GlobalMemoryState, key: string, ci: StoredCi): void {
  state.totalBytes += ci.bytes - (state.cis.get(key)?.bytes ?? 0);
  state.cis.set(key, ci);
}

/** Write the keys the database does not have yet, and nothing else. Returns how many. */
function writeUnsaved(state: GlobalMemoryState): number {
  if (state.unsaved.size === 0) {
    return 0;
  }
  const rows: Array<{ key: string; data: string; type: string }> = [];
  for (const key of state.unsaved) {
    const ci = state.cis.get(key);
    if (ci) {
      rows.push({ key, data: JSON.stringify(ci.value), type: determineCiType(ci.value) });
    }
  }
  state.memoryDb.storeMemoryData(rows);
  state.unsaved.clear();
  return rows.length;
}

export function getMemoryValue(key: string): MemoryGetResult {
  const state = ensureInitialized();
  return {
    key,
    value: state.cis.get(key)?.value ?? null,
  };
}

// Names an object's prototype answers to. A Map holds them safely, but an answer that carries one as
// a property name could mislead whatever reads it.
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Reads take any key that is already stored.
function assertWritableKey(key: string): void {
  if (key.length < 1) {
    throw new Error('key is empty');
  }
  if (key.length > MAX_MEMORY_KEY_LENGTH) {
    throw new Error(`key too long (max ${MAX_MEMORY_KEY_LENGTH} chars)`);
  }
  if (RESERVED_KEYS.has(key)) {
    throw new Error(`the key ${key} is reserved`);
  }
  // SQLite would store the same replacement character for each, so two keys could become one.
  if (/\p{Surrogate}/u.test(key)) {
    throw new Error('the key holds half of a surrogate pair');
  }
}

// Deeper values could be stored and then be too deep to send back.
const MAX_VALUE_DEPTH = 100;

function isTooDeep(value: unknown): boolean {
  let level: unknown[] = [value];
  for (let depth = 0; level.length > 0; depth += 1) {
    if (depth > MAX_VALUE_DEPTH) {
      return true;
    }
    level = level.flatMap((item) => (item !== null && typeof item === 'object' ? Object.values(item) : []));
  }
  return false;
}

/**
 * Check every item against the limits, then store them all. Nothing is stored when one is refused.
 *
 * What an older version stored over a limit stays, and can be replaced by something no larger.
 */
function store(state: GlobalMemoryState, items: Array<[key: string, value: CiValue]>): number {
  const maxValueBytes = limitFromEnv('MEMORY_MAX_VALUE_BYTES', process.env.MEMORY_MAX_VALUE_BYTES, 256 * 1024);
  const maxItems = limitFromEnv('MEMORY_MAX_ITEMS', process.env.MEMORY_MAX_ITEMS, 10000);
  const maxTotalBytes = limitFromEnv('MEMORY_MAX_TOTAL_BYTES', process.env.MEMORY_MAX_TOTAL_BYTES, 256 * 1024 * 1024);

  const accepted: Array<[string, StoredCi]> = [];
  let itemCount = state.cis.size;
  let totalBytes = state.totalBytes;
  for (const [key, value] of items) {
    assertWritableKey(key);
    if (isTooDeep(value)) {
      throw new Error(`the value of ${key} is nested more than ${MAX_VALUE_DEPTH} levels deep`);
    }
    const json = JSON.stringify(value);
    const valueBytes = Buffer.byteLength(json);
    const bytes = storedBytes(key, json);
    const before = state.cis.get(key);
    if (valueBytes > maxValueBytes && bytes > (before?.bytes ?? 0)) {
      throw new Error(
        `the value of ${key} would be ${valueBytes} bytes of JSON, and MEMORY_MAX_VALUE_BYTES allows ${maxValueBytes}`,
      );
    }
    itemCount += before ? 0 : 1;
    totalBytes += bytes - (before?.bytes ?? 0);
    accepted.push([key, { value, bytes }]);
  }
  if (itemCount > state.cis.size && itemCount > maxItems) {
    throw new Error(`that would make ${itemCount} items, and MEMORY_MAX_ITEMS allows ${maxItems}`);
  }
  if (totalBytes > state.totalBytes && totalBytes > maxTotalBytes) {
    throw new Error(`that would make ${totalBytes} bytes in all, and MEMORY_MAX_TOTAL_BYTES allows ${maxTotalBytes}`);
  }

  for (const [key, ci] of accepted) {
    keepInMemory(state, key, ci);
    state.unsaved.add(key);
  }
  try {
    return writeUnsaved(state);
  } catch (error) {
    throw new Error(
      'Kept in memory, but not written to the database yet. The next save tries again. The database said: ' +
        (error instanceof Error ? error.message : 'unknown error'),
      { cause: error },
    );
  }
}

export function setMemoryValue(key: string, value: CiValue): MemoryMutationResult {
  const state = ensureInitialized();
  const savedCount = store(state, [[key, value]]);
  return {
    success: true,
    key,
    savedCount,
    value,
  };
}

export function mergeMemoryValue(key: string, value: CiValue): MemoryMutationResult {
  const state = ensureInitialized();
  const merged = {
    ...state.cis.get(key)?.value,
    ...value,
  };
  const savedCount = store(state, [[key, merged]]);
  return {
    success: true,
    key,
    savedCount,
    value: merged,
  };
}

// How many steps (key length x pattern length) one query may take, which is about a second. It is far
// above what ordinary keys and patterns need.
const MAX_QUERY_STEPS = 500_000_000;

// Marks a '*' in a compiled pattern. Every other entry is a UTF-16 code unit, 0 to 0xffff.
const WILDCARD = -1;

// LF, CR, LINE SEPARATOR and PARAGRAPH SEPARATOR: the characters a '*' does not match.
function isLineTerminator(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

// Build a matcher from a caller-supplied wildcard pattern. Only '*' is a wildcard; every other
// character matches itself, and the pattern may match anywhere in the key, so 'host' matches
// 'ci:host:1'. A '*' matches any run of characters that holds no line terminator. That is what the
// '.*' of the regular expression this matcher replaced matched, so a pattern selects exactly the
// keys it selected before.
//
// The cost is bounded by the input lengths, whatever the pattern holds. A substring search for each
// literal piece first drops a key that lacks one. A key that holds them all is then matched in one
// left-to-right pass: at each character the matcher records which prefixes of the pattern can end
// there, one row of (pattern length + 1) entries computed from the row before it. Nothing backtracks
// or recurses, so the pass over one key takes at most (key length x pattern length) steps, and the
// substring searches are bounded the same way. A query pays that for each key it reads, up to
// MAX_QUERY_STEPS in all. MAX_QUERY_PATTERN_LENGTH caps the pattern, and MAX_MEMORY_KEY_LENGTH every key that set or merge
// writes.
//
// A run of '*' is one wildcard, and a leading or trailing '*' changes nothing in a match that may
// start and end anywhere, so the pattern reduces to the literal pieces between its stars. With no
// piece left it matches every key, and with one it is a substring test.
function globToMatcher(pattern: string): (key: string) => boolean {
  if (pattern.length > MAX_QUERY_PATTERN_LENGTH) {
    throw new Error(`pattern too long (max ${MAX_QUERY_PATTERN_LENGTH} chars)`);
  }
  const literals = pattern.split('*').filter((literal) => literal.length > 0);
  const [first] = literals;
  if (first === undefined) {
    return (): boolean => true;
  }
  if (literals.length === 1) {
    return (key: string): boolean => key.includes(first);
  }

  const codes: number[] = [];
  for (const literal of literals) {
    if (codes.length > 0) {
      codes.push(WILDCARD);
    }
    for (let index = 0; index < literal.length; index += 1) {
      codes.push(literal.charCodeAt(index));
    }
  }
  const tokens = Int32Array.from(codes);
  const length = tokens.length;
  // previous[j] is 1 when the first j tokens match a run of the key that ends just before the
  // current character, and current[j] the same for a run that ends just after it.
  let previous = new Uint8Array(length + 1);
  let current = new Uint8Array(length + 1);
  let steps = 0;

  return (key: string): boolean => {
    // Each literal piece has to occur somewhere in a matching key, which rules most keys out cheaply.
    for (const literal of literals) {
      if (!key.includes(literal)) {
        return false;
      }
    }

    steps += key.length * length;
    if (steps > MAX_QUERY_STEPS) {
      throw new Error("the pattern takes too much work over the stored keys: use fewer '*', or a shorter pattern");
    }
    previous.fill(0);
    previous[0] = 1;
    for (let position = 0; position < key.length; position += 1) {
      const code = key.charCodeAt(position);
      const wildcardMayTake = !isLineTerminator(code);
      // The empty prefix ends everywhere: a match may start at any character.
      current[0] = 1;
      for (let j = 1; j <= length; j += 1) {
        const token = tokens[j - 1];
        let matched: boolean;
        if (token === WILDCARD) {
          // Either the '*' is empty here, or it grows by this character.
          matched = current[j - 1] === 1 || (wildcardMayTake && previous[j] === 1);
        } else {
          matched = previous[j - 1] === 1 && token === code;
        }
        current[j] = matched ? 1 : 0;
      }
      // The last token is always a literal, so the whole pattern has matched once it is reached.
      if (current[length] === 1) {
        return true;
      }
      const finished = previous;
      previous = current;
      current = finished;
    }
    return false;
  };
}

export function queryMemory(pattern?: string, limit = DEFAULT_QUERY_LIMIT, offset = 0): MemoryQueryResult {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_QUERY_LIMIT || !Number.isInteger(offset) || offset < 0) {
    throw new Error(`limit must be 1 to ${MAX_QUERY_LIMIT}, and offset 0 or more`);
  }
  const state = ensureInitialized();
  const matcher = pattern ? globToMatcher(pattern) : null;
  const page: Array<[string, CiValue]> = [];
  let pageBytes = 0;
  let pageIsFull = false;
  let count = 0;

  // An item keeps its place in the Map when it is updated, so the pages of one query stay in step.
  for (const [key, ci] of state.cis) {
    if (matcher && !matcher(key)) {
      continue;
    }
    if (count >= offset && !pageIsFull) {
      if (page.length > 0 && (page.length >= limit || pageBytes + ci.bytes > MAX_QUERY_PAGE_BYTES)) {
        pageIsFull = true;
      } else {
        page.push([key, ci.value]);
        pageBytes += ci.bytes;
      }
    }
    count += 1;
  }

  return {
    count,
    ...(pattern ? { pattern } : {}),
    offset,
    returned: page.length,
    ...(pageIsFull ? { nextOffset: offset + page.length } : {}),
    // fromEntries defines each key as an own property, whatever its name.
    matches: Object.fromEntries(page),
  };
}

export function clearMemory(): MemoryClearResult {
  const state = ensureInitialized();
  // The database first: if it refuses, nothing is cleared, rather than coming back at the next start.
  const clearedPersistentCount = state.memoryDb.clearAllData();
  const clearedMemoryCount = state.cis.size;
  state.cis.clear();
  state.unsaved.clear();
  state.totalBytes = 0;
  return {
    success: true,
    clearedMemoryCount,
    clearedPersistentCount,
  };
}

export function getMemoryStats(): MemoryStatsResult {
  const state = ensureInitialized();
  const stats = state.memoryDb.getStats();
  return {
    inMemoryCIs: state.cis.size,
    sqliteCIs: stats.total_cis,
    unsavedCIs: state.unsaved.size,
    totalSizeBytes: stats.total_size,
    auditEntries: stats.audit_entries,
    oldestCI: stats.oldest,
    newestCI: stats.newest,
    autoSave: {
      enabled: AUTO_SAVE_ENABLED,
      intervalMs: AUTO_SAVE_INTERVAL,
    },
  };
}

// Refuse rather than claim a rotation that never happens: this plugin has no cipher call. See
// docs/adr/ADR-memory-cmdb-encryption.md.
export function rotateMemoryKey(): never {
  throw new Error(
    'memory-cmdb does not encrypt data at rest, so there is no key to rotate. Memory is stored ' +
      'as plaintext JSON in the memory_store table of the SQLite database. Protect the database ' +
      'file with filesystem permissions and disk encryption, and do not place secrets in CMDB ' +
      'memory — use the credentials plugin, which does encrypt (AES-256-GCM). ' +
      'docs/adr/ADR-memory-cmdb-encryption.md weighs encrypting this database.',
  );
}

export function saveMemory(): MemorySaveResult {
  const state = ensureInitialized();
  return {
    success: true,
    savedCount: writeUnsaved(state),
    count: state.cis.size,
  };
}

/** The legacy file's text. Only a regular file is read: not what a symbolic link names. */
function readLegacyFile(sourcePath: string): string {
  let fd: number;
  try {
    if (!fs.lstatSync(sourcePath).isFile()) {
      throw new Error(`${LEGACY_DATA_FILE} is not a regular file`);
    }
    // O_NOFOLLOW and O_NONBLOCK do not exist on Windows.
    fd = fs.openSync(
      sourcePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`File not found: ${sourcePath}`, { cause: error });
    }
    throw error;
  }
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`${LEGACY_DATA_FILE} is not a regular file`);
    }
    if (stats.size > MAX_LEGACY_FILE_BYTES) {
      throw new Error(`Migration source exceeds maximum size of ${MAX_LEGACY_FILE_BYTES} bytes`);
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function isPlainObject(value: unknown): value is CiValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Import memory_data.json from the data directory: all of it, or nothing when one item is refused. */
export function migrateMemoryFromFilesystem(): MemoryMigrateResult {
  const state = ensureInitialized();
  const base = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
  const sourcePath = path.join(base, LEGACY_DATA_FILE);
  const text = readLegacyFile(sourcePath);

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    // The parser's message quotes the file, so it stays out of the answer.
    throw new Error(`${LEGACY_DATA_FILE} is not valid JSON`, { cause: error });
  }
  if (!isPlainObject(data)) {
    throw new Error(`${LEGACY_DATA_FILE} must hold one JSON object, with an object for each CI key`);
  }
  const items: Array<[string, CiValue]> = [];
  for (const [key, value] of Object.entries(data)) {
    if (!isPlainObject(value)) {
      throw new Error(`${LEGACY_DATA_FILE}: item ${items.length + 1} is not an object. Nothing was imported`);
    }
    items.push([key, value]);
  }
  store(state, items);

  return {
    success: true,
    migratedCount: items.length,
    sourcePath,
  };
}
