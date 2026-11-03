import fs from 'node:fs';
import path from 'node:path';

import { parseEnvFlag } from './env-flag';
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

export function setMemoryValue(key: string, value: CiValue): MemoryMutationResult {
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

// Build a matcher from a caller-supplied wildcard pattern. Only '*' is a wildcard (matches any
// sequence); every other character is treated as a literal. All regex metacharacters are escaped
// first, so a caller cannot inject regex (ReDoS / catastrophic backtracking / semantic injection).
// The match stays unanchored (partial match) to preserve the existing 'host' -> 'ci:host:1' behavior.
function globToMatcher(pattern: string): (key: string) => boolean {
  if (pattern.length > 512) {
    throw new Error('pattern too long (max 512 chars)');
  }
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const translated = escaped.replace(/\\\*/g, '.*');
  const regex = new RegExp(translated);
  return (key: string): boolean => regex.test(key);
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
