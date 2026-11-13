import fs from 'node:fs';
import path from 'node:path';

import { parseEnvFlag } from './env-flag';
import { MAX_MEMORY_KEY_LENGTH, MAX_QUERY_PATTERN_LENGTH } from './types';
import type {
  CiValue,
  MemoryClearResult,
  MemoryGetResult,
  MemoryMigrateResult,
  MemoryMutationResult,
  MemoryQueryResult,
  MemoryRotateKeyResult,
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
};

const Database = require('better-sqlite3') as new (databasePath: string) => SQLiteDatabase;

const GLOBAL_KEY = '__MCP_OD_MEMORY_CMDB__';
const AUTO_SAVE_INTERVAL = parseInt(process.env.MEMORY_AUTO_SAVE_INTERVAL ?? '30000', 10) || 30000;
// On unless switched off with the repository's one boolean rule (env-flag.ts). It used to stay on
// for every value but the exact string 'false', so MEMORY_AUTO_SAVE=0 or =off persisted anyway.
const AUTO_SAVE_ENABLED = parseEnvFlag('MEMORY_AUTO_SAVE', process.env.MEMORY_AUTO_SAVE, true);

type GlobalMemoryState = {
  ciMemory: Record<string, CiValue>;
  memoryDb: MemoryDB | null;
  autoSaveTimer: NodeJS.Timeout | null;
};

const globalState = globalThis as typeof globalThis & {
  [GLOBAL_KEY]?: GlobalMemoryState;
};

if (!globalState[GLOBAL_KEY]) {
  globalState[GLOBAL_KEY] = {
    ciMemory: {},
    memoryDb: null,
    autoSaveTimer: null,
  };
}

function getState(): GlobalMemoryState {
  return globalState[GLOBAL_KEY] as GlobalMemoryState;
}

class MemoryDB {
  private readonly db: SQLiteDatabase;

  constructor() {
    const dbPath =
      process.env.MEMORY_DB_PATH ||
      path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'mcp_memory.db');
    const dataDir = path.dirname(dbPath);

    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }

    this.db = new Database(dbPath);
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
      CREATE TABLE IF NOT EXISTS memory_keys (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        key_data   TEXT    NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        active     INTEGER DEFAULT 1
      );
    `);
  }

  getMemoryData(): MemoryStoreRow[] {
    return this.db.prepare<MemoryStoreRow>('SELECT * FROM memory_store ORDER BY updated_at DESC').all();
  }

  storeMemoryData(ciKey: string, ciData: string, ciType: string): void {
    this.db
      .prepare(
        `
        INSERT INTO memory_store (ci_key, ci_data, ci_type, updated_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(ci_key) DO UPDATE SET ci_data=excluded.ci_data, ci_type=excluded.ci_type, updated_at=excluded.updated_at
      `,
      )
      .run(ciKey, ciData, ciType);
    this.audit('store', ciKey, `type=${ciType}`);
  }

  clearAllData(): number {
    const result = this.db.prepare('DELETE FROM memory_store').run();
    this.audit('clear', 'ALL', 'Cleared all memory data');
    return result.changes;
  }

  getStats(): StatsRow & { audit_entries: number } {
    const row = this.db
      .prepare<StatsRow>(
        'SELECT COUNT(*) as total_cis, COALESCE(SUM(LENGTH(ci_data)),0) as total_size, MIN(created_at) as oldest, MAX(updated_at) as newest FROM memory_store',
      )
      .get();
    const audit = this.db.prepare<AuditRow>('SELECT COUNT(*) as count FROM memory_audit').get();
    return {
      ...row,
      audit_entries: audit.count,
    };
  }

  storeMemoryKey(keyData: string): void {
    this.db.prepare('UPDATE memory_keys SET active = 0').run();
    this.db.prepare('INSERT INTO memory_keys (key_data, active) VALUES (?, 1)').run(keyData);
  }

  private audit(action: string, ciKey: string, details: string): void {
    try {
      this.db
        .prepare('INSERT INTO memory_audit (action, ci_key, details) VALUES (?, ?, ?)')
        .run(action, ciKey, details);
    } catch {}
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

function ensureInitialized(): GlobalMemoryState {
  const state = getState();

  if (!state.memoryDb) {
    state.memoryDb = new MemoryDB();
    for (const row of state.memoryDb.getMemoryData()) {
      try {
        state.ciMemory[row.ci_key] = JSON.parse(row.ci_data) as CiValue;
      } catch {}
    }

    if (AUTO_SAVE_ENABLED && !state.autoSaveTimer) {
      state.autoSaveTimer = setInterval(() => {
        try {
          triggerSave();
        } catch {}
      }, AUTO_SAVE_INTERVAL);

      // unref so a periodic background save cannot, by itself, hold the process open. Without
      // this the timer is a live handle forever: merely requiring this module made a Node process
      // unable to exit on its own, which turns any graceful shutdown into a hang and made a
      // one-shot script that touched memory-cmdb wait for a SIGKILL. The timer still fires
      // normally for as long as the server is actually running.
      state.autoSaveTimer.unref?.();
    }
  }

  return state;
}

export function getMemoryValue(key: string): MemoryGetResult {
  const state = ensureInitialized();
  return {
    key,
    value: state.ciMemory[key] ?? null,
  };
}

// Refuse a key over MAX_MEMORY_KEY_LENGTH on the way in. Reads take any key that is already stored.
function assertWritableKey(key: string): void {
  if (key.length > MAX_MEMORY_KEY_LENGTH) {
    throw new Error(`key too long (max ${MAX_MEMORY_KEY_LENGTH} chars)`);
  }
}

export function setMemoryValue(key: string, value: CiValue): MemoryMutationResult {
  assertWritableKey(key);
  const state = ensureInitialized();
  state.ciMemory[key] = value;
  const savedCount = triggerSave();
  return {
    success: true,
    key,
    savedCount,
    value,
  };
}

export function mergeMemoryValue(key: string, value: CiValue): MemoryMutationResult {
  assertWritableKey(key);
  const state = ensureInitialized();
  const existing = state.ciMemory[key] ?? {};
  const merged = {
    ...existing,
    ...value,
  };
  state.ciMemory[key] = merged;
  const savedCount = triggerSave();
  return {
    success: true,
    key,
    savedCount,
    value: merged,
  };
}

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
// substring searches are bounded the same way. A query pays that for each key it reads.
// MAX_QUERY_PATTERN_LENGTH caps the pattern, and MAX_MEMORY_KEY_LENGTH every key that set or merge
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

  return (key: string): boolean => {
    // Each literal piece has to occur somewhere in a matching key, which rules most keys out cheaply.
    for (const literal of literals) {
      if (!key.includes(literal)) {
        return false;
      }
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

export function queryMemory(pattern?: string): MemoryQueryResult {
  const state = ensureInitialized();
  const matches: Record<string, CiValue> = {};
  const matcher = pattern ? globToMatcher(pattern) : null;

  for (const [key, value] of Object.entries(state.ciMemory)) {
    if (!matcher || matcher(key)) {
      matches[key] = value;
    }
  }

  return {
    count: Object.keys(matches).length,
    ...(pattern ? { pattern } : {}),
    matches,
  };
}

export function clearMemory(): MemoryClearResult {
  const state = ensureInitialized();
  const clearedMemoryCount = Object.keys(state.ciMemory).length;
  state.ciMemory = {};
  const clearedPersistentCount = state.memoryDb?.clearAllData() ?? 0;
  return {
    success: true,
    clearedMemoryCount,
    clearedPersistentCount,
  };
}

export function getMemoryStats(): MemoryStatsResult {
  const state = ensureInitialized();
  const stats = state.memoryDb?.getStats();
  return {
    inMemoryCIs: Object.keys(state.ciMemory).length,
    sqliteCIs: stats?.total_cis ?? 0,
    totalSizeBytes: stats?.total_size ?? 0,
    auditEntries: stats?.audit_entries ?? 0,
    oldestCI: stats?.oldest ?? null,
    newestCI: stats?.newest ?? null,
    autoSave: {
      enabled: AUTO_SAVE_ENABLED,
      intervalMs: AUTO_SAVE_INTERVAL,
    },
  };
}

export function rotateMemoryKey(_newKey?: string): MemoryRotateKeyResult {
  // REFUSE rather than claim a rotation that never happens. This used to generate 32 random
  // bytes, INSERT them into the memory_keys table, and return
  //   success: true, message: Memory encryption key rotated successfully
  // — while this plugin performs NO ENCRYPTION AT ALL. There is not one cipher call in it:
  // storeMemoryData writes JSON.stringify(value) as plaintext into memory_store.ci_data, and
  // nothing anywhere reads key_data back. The key was write-only decoration.
  //
  // That is worse than a missing feature: a CMDB is where infrastructure detail accumulates, and
  // an operator calling a tool named rotate_key and being told the encryption key was rotated
  // reasonably concludes the data is encrypted at rest. It is not. Saying so is the fix; adding
  // real encryption is a separate decision with a migration attached, because every existing
  // SQLite store on disk is plaintext today.
  ensureInitialized();
  throw new Error(
    'memory-cmdb does not encrypt data at rest, so there is no key to rotate. Memory is stored ' +
      'as plaintext JSON in the memory_store table of the SQLite database; the key this tool ' +
      'used to write was never read by anything. This call previously reported success, which ' +
      'implied an encryption guarantee that does not exist. Protect the database file with ' +
      'filesystem permissions and disk encryption, and do not place secrets in CMDB memory — ' +
      'use the credentials plugin, which does encrypt (AES-256-GCM).',
  );
}

export function triggerSave(): number {
  const state = ensureInitialized();

  for (const [key, value] of Object.entries(state.ciMemory)) {
    state.memoryDb?.storeMemoryData(key, JSON.stringify(value), determineCiType(value));
  }

  return Object.keys(state.ciMemory).length;
}

export function saveMemory(): MemorySaveResult {
  return {
    success: true,
    count: triggerSave(),
  };
}

export function migrateMemoryFromFilesystem(oldDataPath?: string): MemoryMigrateResult {
  const state = ensureInitialized();
  // Confine the source to the app data directory: a caller-supplied oldDataPath must resolve
  // INSIDE the data dir, or an MCP caller could read any file the process can (e.g. /etc/passwd,
  // app secrets). Reject absolute paths and '..' escapes.
  const base = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
  const candidate = path.resolve(base, oldDataPath ?? 'memory_data.json');
  const rel = path.relative(base, candidate);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('oldDataPath must resolve within the data directory');
  }
  const sourcePath = candidate;

  if (!fs.existsSync(sourcePath)) {
    throw new Error(`File not found: ${sourcePath}`);
  }

  // Bound the read so a huge file cannot exhaust memory.
  const maxBytes = 50 * 1024 * 1024;
  if (fs.statSync(sourcePath).size > maxBytes) {
    throw new Error(`Migration source exceeds maximum size of ${maxBytes} bytes`);
  }

  const rawData = JSON.parse(fs.readFileSync(sourcePath, 'utf8')) as Record<string, CiValue>;
  let migratedCount = 0;

  for (const [key, value] of Object.entries(rawData)) {
    state.ciMemory[key] = value;
    state.memoryDb?.storeMemoryData(key, JSON.stringify(value), determineCiType(value));
    migratedCount += 1;
  }

  return {
    success: true,
    migratedCount,
    sourcePath,
  };
}
