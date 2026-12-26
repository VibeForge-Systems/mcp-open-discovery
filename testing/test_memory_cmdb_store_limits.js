'use strict';

// What memory-cmdb writes, how much it keeps, which file it imports, and who can open its database.
//
// Each check starts with an empty data directory. `restart` drops the state the plugin keeps on
// globalThis, so the next call opens and reads the database as a new process would.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');
const { runChecks } = require('./helpers/fake_programs');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const STORE = path.resolve(__dirname, '..', 'plugins', 'src', 'memory-cmdb', 'dist', 'store.js');
const LIMITS = ['MEMORY_MAX_VALUE_BYTES', 'MEMORY_MAX_ITEMS', 'MEMORY_MAX_TOTAL_BYTES'];

process.env.MEMORY_AUTO_SAVE_INTERVAL = '20';
const store = require(STORE);

let dir;
let dbPath;

function restart() {
  clearInterval(globalThis.__MCP_OD_MEMORY_CMDB__?.autoSaveTimer);
  delete globalThis.__MCP_OD_MEMORY_CMDB__;
}

function onDatabase(run) {
  const db = new Database(dbPath);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

const auditRows = () => onDatabase((db) => db.prepare('SELECT action, ci_key FROM memory_audit ORDER BY id').all());
const storedValue = (key) =>
  onDatabase((db) => {
    const row = db.prepare('SELECT ci_data FROM memory_store WHERE ci_key = ?').get(key);
    return row && JSON.parse(row.ci_data);
  });
const legacyFile = () => path.join(dir, 'memory_data.json');
const mode = (file) => fs.statSync(file).mode & 0o777;

function fresh(label, run) {
  return [
    label,
    async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-memstore-'));
      dbPath = path.join(dir, 'mcp_memory.db');
      process.env.DATA_DIR = dir;
      delete process.env.MEMORY_DB_PATH;
      try {
        await run();
      } finally {
        restart();
        for (const name of LIMITS) delete process.env[name];
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  ];
}

const checks = [
  fresh('a write stores and records only the item it changes', () => {
    for (let i = 0; i < 20; i += 1) store.setMemoryValue(`ci:host:${i}`, { i });
    assert.equal(store.mergeMemoryValue('ci:host:3', { up: true }).savedCount, 1);
    assert.equal(auditRows().length, 21);
    assert.deepEqual(auditRows().at(-1), { action: 'store', ci_key: 'ci:host:3' });
    assert.deepEqual(storedValue('ci:host:3'), { i: 3, up: true });
  }),

  fresh('a save with nothing to write writes nothing, by hand or on the timer', async () => {
    store.setMemoryValue('ci:host:1', { n: 1 });
    // A value another process wrote must not be put back.
    onDatabase((db) => db.prepare('UPDATE memory_store SET ci_data = ?').run('{"n":2}'));
    await new Promise((resolve) => setTimeout(resolve, 120));
    const saved = store.saveMemory();
    assert.deepEqual([saved.savedCount, saved.count], [0, 1]);
    assert.equal(auditRows().length, 1);
    assert.deepEqual(storedValue('ci:host:1'), { n: 2 });
  }),

  fresh('a write the database refuses is reported, kept, and written by the next save', async () => {
    store.setMemoryValue('ci:host:1', { n: 1 });
    onDatabase((db) =>
      db.exec("CREATE TRIGGER refuse BEFORE INSERT ON memory_store BEGIN SELECT RAISE(ABORT, 'refused here'); END"),
    );
    const realError = console.error;
    const errors = [];
    console.error = (line) => errors.push(line);
    try {
      assert.throws(() => store.setMemoryValue('ci:host:2', { n: 2 }), /Kept in memory, but not written.*refused here/);
      assert.deepEqual(store.getMemoryValue('ci:host:2').value, { n: 2 });
      assert.equal(store.getMemoryStats().unsavedCIs, 1);
      await new Promise((resolve) => setTimeout(resolve, 80));
    } finally {
      console.error = realError;
    }
    assert.match(errors[0] ?? '', /automatic save failed: refused here/);
    assert.equal(auditRows().length, 1, 'a write that did not happen is not recorded');
    onDatabase((db) => db.exec('DROP TRIGGER refuse'));
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(storedValue('ci:host:2'), { n: 2 });
    assert.equal(store.getMemoryStats().unsavedCIs, 0);
  }),

  fresh('a clear the database refuses clears nothing', () => {
    store.setMemoryValue('ci:host:1', { n: 1 });
    onDatabase((db) =>
      db.exec("CREATE TRIGGER refuse BEFORE DELETE ON memory_store BEGIN SELECT RAISE(ABORT, 'refused here'); END"),
    );
    assert.throws(() => store.clearMemory(), /refused here/);
    assert.deepEqual(store.getMemoryValue('ci:host:1').value, { n: 1 });
    onDatabase((db) => db.exec('DROP TRIGGER refuse'));
    assert.equal(store.clearMemory().clearedPersistentCount, 1);
    restart();
    assert.equal(store.queryMemory().count, 0);
  }),

  fresh('the audit table keeps its newest 10,000 rows, and a large old one gives its space back', () => {
    store.setMemoryValue('ci:host:1', { n: 1 });
    restart();
    onDatabase((db) =>
      db.exec(`
        WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 200000)
        INSERT INTO memory_audit (action, ci_key, details) SELECT 'store', 'ci:old:' || x, 'type=host' FROM n;
      `),
    );
    const before = fs.statSync(dbPath).size;
    assert.equal(store.getMemoryStats().auditEntries, 10000);
    assert.equal(auditRows().at(-1).ci_key, 'ci:old:200000');
    assert.ok(fs.statSync(dbPath).size < before / 5, 'the file did not shrink');
    store.setMemoryValue('ci:host:2', { n: 2 });
    assert.equal(auditRows().length, 10000);
    assert.equal(auditRows().at(-1).ci_key, 'ci:host:2');
    assert.deepEqual(store.getMemoryValue('ci:host:1').value, { n: 1 });
  }),

  fresh('servers that open the same old database at the same moment all succeed', async () => {
    store.setMemoryValue('ci:host:1', { n: 1 });
    restart();
    onDatabase((db) =>
      db.exec(`
        WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 1000000)
        INSERT INTO memory_audit (action, ci_key, details) SELECT 'store', 'ci:old:' || x, 'type=host' FROM n;
      `),
    );
    const source = `
      const store = require(${JSON.stringify(STORE)});
      process.stdout.write('ready');
      process.stdin.once('data', () => {
        process.stdout.write(' ' + store.getMemoryStats().auditEntries);
        process.exit(0);
      });
    `;
    const servers = Array.from({ length: 3 }, () => spawn(process.execPath, ['-e', source]));
    const answers = servers.map(
      (child) =>
        new Promise((resolve) => {
          let text = '';
          child.stdout.on('data', (chunk) => (text += chunk));
          child.stderr.on('data', (chunk) => (text += chunk));
          child.on('close', () => resolve(text));
        }),
    );
    await Promise.all(servers.map((child) => new Promise((resolve) => child.stdout.once('data', resolve))));
    for (const child of servers) child.stdin.write('go');
    assert.deepEqual(await Promise.all(answers), ['ready 10000', 'ready 10000', 'ready 10000']);
  }),

  fresh('an item over a limit from an older version can shrink, and any stored value is served', () => {
    store.getMemoryStats();
    restart();
    const old = { x: 'x'.repeat(200), y: 1 };
    onDatabase((db) => {
      const insert = db.prepare('INSERT INTO memory_store (ci_key, ci_data) VALUES (?, ?)');
      for (const [key, value] of Object.entries({ old, text: 'rack 4', list: [1, 2] })) {
        insert.run(key, JSON.stringify(value));
      }
    });
    process.env.MEMORY_MAX_VALUE_BYTES = '100';
    assert.equal(store.getMemoryValue('text').value, 'rack 4');
    assert.deepEqual(store.queryMemory('list').matches, { list: [1, 2] });
    assert.throws(() => store.mergeMemoryValue('old', { z: 1 }), /MEMORY_MAX_VALUE_BYTES/);
    assert.deepEqual(store.mergeMemoryValue('old', { y: 2 }).value, { ...old, y: 2 });
    store.setMemoryValue('old', { x: 'x'.repeat(150) });
  }),

  fresh('an answer is not much larger than the items in it, however they are nested', async () => {
    const nested = (depth, value) => (depth === 0 ? value : [nested(depth - 1, value)]);
    assert.throws(() => store.setMemoryValue('deep', { v: nested(100, 1) }), /more than 100 levels/);
    restart();
    const { tools } = await captureTypedPlugin('memory-cmdb');
    const call = (name, input) => {
      const tool = tools.find((each) => each.name === `mcp_od_memory_${name}`);
      return tool.handler(tool.inputSchema.parse(input));
    };
    const value = { v: nested(98, Array(100000).fill(0)) };
    const size = JSON.stringify(value).length;
    for (const response_format of ['json', 'markdown']) {
      for (const [name, input] of [
        ['set', { key: 'a', value }],
        ['merge', { key: 'a', value: { w: 1 } }],
        ['get', { key: 'a', response_format }],
        ['query', { response_format }],
      ]) {
        const answer = await call(name, input);
        assert.equal(answer.isError, undefined, name);
        assert.ok(answer.content[0].text.length < size + 1000, `${name}: ${answer.content[0].text.length}`);
      }
    }
    assert.equal((await call('query', {})).structuredContent, undefined);
  }),

  fresh('a database that cannot be read is closed again', () => {
    if (!fs.existsSync('/proc/self/fd')) return;
    onDatabase((db) => db.exec('CREATE TABLE memory_store (id INTEGER, updated_at TEXT)'));
    for (let i = 0; i < 5; i += 1) assert.throws(() => store.getMemoryValue('a'), /no such column/);
    const open = fs.readdirSync('/proc/self/fd').filter((fd) => {
      try {
        return fs.readlinkSync(`/proc/self/fd/${fd}`).startsWith(dbPath);
      } catch {
        return false;
      }
    });
    assert.deepEqual(open, []);
  }),

  fresh('a value over MEMORY_MAX_VALUE_BYTES is refused, counted after a merge and in UTF-8', () => {
    process.env.MEMORY_MAX_VALUE_BYTES = '100';
    store.setMemoryValue('a', { x: 'x'.repeat(92) });
    assert.throws(
      () => store.setMemoryValue('a', { x: 'x'.repeat(93) }),
      /101 bytes.*MEMORY_MAX_VALUE_BYTES allows 100/,
    );
    assert.throws(() => store.setMemoryValue('b', { x: '\u00e9'.repeat(50) }), /MEMORY_MAX_VALUE_BYTES/);
    assert.throws(() => store.mergeMemoryValue('a', { y: 1 }), /MEMORY_MAX_VALUE_BYTES/);
    assert.deepEqual(store.getMemoryValue('a').value, { x: 'x'.repeat(92) });
    assert.equal(store.queryMemory().count, 1);
    delete process.env.MEMORY_MAX_VALUE_BYTES;
    store.setMemoryValue('c', { x: 'x'.repeat(256 * 1024 - 8) });
    assert.throws(() => store.setMemoryValue('c', { x: 'x'.repeat(256 * 1024 - 7) }), /allows 262144/);
  }),

  fresh('MEMORY_MAX_ITEMS bounds new items only', () => {
    process.env.MEMORY_MAX_ITEMS = '2';
    store.setMemoryValue('a', { n: 1 });
    store.setMemoryValue('b', { n: 1 });
    assert.throws(() => store.setMemoryValue('c', { n: 1 }), /3 items, and MEMORY_MAX_ITEMS allows 2/);
    process.env.MEMORY_MAX_ITEMS = '1';
    assert.deepEqual(store.mergeMemoryValue('b', { m: 2 }).value, { n: 1, m: 2 });
    store.clearMemory();
    store.setMemoryValue('c', { n: 1 });
  }),

  fresh('MEMORY_MAX_TOTAL_BYTES bounds growth, over a restart and after a replacement', () => {
    process.env.MEMORY_MAX_TOTAL_BYTES = '30';
    store.setMemoryValue('a', { x: 'xxxxxx' }); // 1 + 14 bytes
    store.setMemoryValue('b', { x: 'xxxxxx' });
    restart();
    assert.throws(() => store.setMemoryValue('c', {}), /33 bytes in all, and MEMORY_MAX_TOTAL_BYTES allows 30/);
    store.setMemoryValue('b', { x: '' });
    store.setMemoryValue('c', {});
    process.env.MEMORY_MAX_TOTAL_BYTES = '10';
    store.setMemoryValue('a', { x: 'x' });
    assert.throws(() => store.setMemoryValue('a', { x: 'xx' }), /MEMORY_MAX_TOTAL_BYTES/);
    store.clearMemory();
    store.setMemoryValue('a', { x: 'x' });
  }),

  fresh('a limit that is not a whole number refuses writes and names the variable', () => {
    for (const name of LIMITS) {
      process.env[name] = 'lots';
      assert.throws(() => store.setMemoryValue('a', {}), new RegExp(`${name} must be a whole number`));
      assert.equal(store.queryMemory().count, 0);
      delete process.env[name];
    }
  }),

  fresh('a save interval that a timer cannot use means the default', () => {
    const used = process.env.MEMORY_AUTO_SAVE_INTERVAL;
    try {
      for (const [text, expected] of [
        ['-5', 30000],
        ['0', 30000],
        ['2147483648', 30000],
        ['often', 30000],
        ['1500', 1500],
      ]) {
        process.env.MEMORY_AUTO_SAVE_INTERVAL = text;
        delete require.cache[STORE];
        restart();
        assert.equal(require(STORE).getMemoryStats().autoSave.intervalMs, expected, text);
      }
    } finally {
      process.env.MEMORY_AUTO_SAVE_INTERVAL = used;
    }
  }),

  fresh('a query answers in pages', () => {
    for (let i = 0; i < 250; i += 1) store.setMemoryValue(`ci:host:${i}`, { i });
    store.setMemoryValue('ci:net:1', {});
    const first = store.queryMemory('host');
    assert.deepEqual([first.count, first.returned, first.offset, first.nextOffset], [250, 100, 0, 100]);
    store.setMemoryValue('ci:host:0', { updated: true });
    const seen = new Set(Object.keys(first.matches));
    for (let next = first.nextOffset; next !== undefined;) {
      const page = store.queryMemory('host', 100, next);
      for (const key of Object.keys(page.matches)) {
        assert.equal(seen.has(key), false, `${key} came twice`);
        seen.add(key);
      }
      next = page.nextOffset;
    }
    assert.equal(seen.size, 250);
    assert.equal('nextOffset' in store.queryMemory('host', 250), false);
    assert.equal(store.queryMemory('host', 10, 999).returned, 0);
    for (const [limit, offset] of [[0], [1001], [1.5], [10, -1], [10, 0.5]]) {
      assert.throws(() => store.queryMemory('host', limit, offset), /limit must be 1 to 1000/);
    }
  }),

  fresh('one answer holds about 1 MiB, and at least one item', () => {
    process.env.MEMORY_MAX_VALUE_BYTES = '2000000';
    for (const key of ['a', 'b', 'c']) store.setMemoryValue(key, { x: 'x'.repeat(500000) });
    store.setMemoryValue('d', { x: 'x'.repeat(1500000) });
    assert.deepEqual(Object.keys(store.queryMemory().matches), ['a', 'b']);
    assert.deepEqual(Object.keys(store.queryMemory(undefined, 100, 2).matches), ['c']);
    const last = store.queryMemory(undefined, 100, 3);
    assert.deepEqual([last.returned, last.nextOffset], [1, undefined]);
  }),

  fresh('a reserved key is refused, and one that is stored already reaches no other item', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      assert.throws(() => store.setMemoryValue(key, { shared: 1 }), /is reserved/);
      assert.throws(() => store.mergeMemoryValue(key, { shared: 1 }), /is reserved/);
      assert.equal(store.getMemoryValue(key).value, null);
    }
    onDatabase((db) =>
      db.prepare('INSERT INTO memory_store (ci_key, ci_data) VALUES (?, ?)').run('__proto__', '{"shared":{"n":1}}'),
    );
    restart();
    assert.equal(store.getMemoryValue('shared').value, null);
    assert.deepEqual(store.mergeMemoryValue('shared', { m: 1 }).value, { m: 1 });
    const { matches } = store.queryMemory();
    assert.deepEqual(Object.keys(matches).sort(), ['__proto__', 'shared']);
    assert.equal(Object.getPrototypeOf(matches), Object.prototype);
  }),

  fresh('a key with half a surrogate pair is refused, and sizes are counted in bytes', () => {
    assert.throws(() => store.setMemoryValue('h\ud800', {}), /surrogate/);
    store.setMemoryValue('h\ud83d\ude00', { x: '\u4e2d'.repeat(10) });
    assert.equal(store.getMemoryStats().totalSizeBytes, 38);
  }),

  fresh('the import reads memory_data.json and no other file', async () => {
    fs.writeFileSync(path.join(dir, 'other.json'), JSON.stringify({ secret: { n: 1 } }));
    assert.throws(() => store.migrateMemoryFromFilesystem('other.json'), /File not found: .*memory_data\.json/);
    assert.equal(store.queryMemory().count, 0);

    fs.symlinkSync(path.join(dir, 'other.json'), legacyFile());
    assert.throws(() => store.migrateMemoryFromFilesystem(), /not a regular file/);
    // The same when the file is swapped after the first look at it.
    const realLstat = fs.lstatSync;
    const afterSwap = (message) => {
      fs.lstatSync = () => ({ isFile: () => true });
      try {
        assert.throws(() => store.migrateMemoryFromFilesystem(), message);
      } finally {
        fs.lstatSync = realLstat;
      }
    };
    afterSwap(/ELOOP/);
    fs.unlinkSync(legacyFile());
    fs.mkdirSync(legacyFile());
    afterSwap(/not a regular file/);
    fs.rmdirSync(legacyFile());

    fs.writeFileSync(legacyFile(), JSON.stringify({ 'ci:host:1': { n: 1 }, 'ci:host:2': { n: 2 } }));
    assert.equal(store.migrateMemoryFromFilesystem().migratedCount, 2);
    assert.deepEqual(storedValue('ci:host:2'), { n: 2 });

    const { tools } = await captureTypedPlugin('memory-cmdb');
    const schema = tools.find((tool) => tool.name === 'mcp_od_memory_migrate_from_filesystem').inputSchema;
    assert.equal(schema.safeParse({}).success, true);
    assert.equal(schema.safeParse({ oldDataPath: 'other.json' }).success, false);
  }),

  fresh('an import with one item that is refused imports nothing', () => {
    process.env.MEMORY_MAX_VALUE_BYTES = '100';
    process.env.MEMORY_MAX_ITEMS = '3';
    const good = '"good":{"n":1}';
    for (const [text, message] of [
      [`{${good},"bad":null}`, /item 2 is not an object/],
      [`{${good},"bad":[1]}`, /item 2 is not an object/],
      [`{${good},"bad":"text"}`, /item 2 is not an object/],
      [`{${good},"__proto__":{"n":1}}`, /is reserved/],
      [`{${good},"":{"n":1}}`, /key is empty/],
      [`{${good},"${'k'.repeat(1025)}":{"n":1}}`, /key too long/],
      [`{${good},"bad":{"x":"${'x'.repeat(200)}"}}`, /MEMORY_MAX_VALUE_BYTES/],
      [`{${good},"b":{},"c":{},"d":{}}`, /MEMORY_MAX_ITEMS/],
      ['[{"n":1}]', /must hold one JSON object/],
      ['null', /must hold one JSON object/],
    ]) {
      fs.writeFileSync(legacyFile(), text);
      assert.throws(() => store.migrateMemoryFromFilesystem(), message);
      assert.equal(store.queryMemory().count, 0);
    }
    // The same when it is the database that refuses the second item.
    onDatabase((db) =>
      db.exec(
        "CREATE TRIGGER refuse BEFORE INSERT ON memory_store WHEN NEW.ci_key = 'b' BEGIN SELECT RAISE(ABORT, 'refused here'); END",
      ),
    );
    fs.writeFileSync(legacyFile(), `{${good},"b":{}}`);
    assert.throws(() => store.migrateMemoryFromFilesystem(), /refused here/);
    assert.equal(storedValue('good'), undefined);
    assert.deepEqual(auditRows(), []);

    fs.writeFileSync(legacyFile(), 'private words');
    assert.throws(
      () => store.migrateMemoryFromFilesystem(),
      (error) => error.message === 'memory_data.json is not valid JSON',
    );
    fs.truncateSync(legacyFile(), 50 * 1024 * 1024 + 1);
    assert.throws(() => store.migrateMemoryFromFilesystem(), /exceeds maximum size/);
  }),

  fresh('the database and a directory made for it are private, and an older database is closed to others', () => {
    if (process.platform === 'win32') return;
    const umask = process.umask(0o002);
    try {
      dir = path.join(dir, 'new');
      process.env.DATA_DIR = dir;
      dbPath = path.join(dir, 'mcp_memory.db');
      store.setMemoryValue('a', {});
      assert.equal(mode(dir), 0o700);
      for (const suffix of ['', '-wal', '-shm'])
        assert.equal(mode(dbPath + suffix), 0o600, `mode of ${suffix || 'db'}`);

      for (const suffix of ['', '-wal', '-shm']) fs.chmodSync(dbPath + suffix, 0o664);
      restart();
      store.setMemoryValue('b', {});
      for (const suffix of ['', '-wal', '-shm'])
        assert.equal(mode(dbPath + suffix), 0o640, `mode of ${suffix || 'db'}`);
    } finally {
      process.umask(umask);
      restart();
      dir = path.dirname(dir);
    }
  }),

  fresh('rotate_key takes no key, and the unused key table is gone', async () => {
    onDatabase((db) => db.exec('CREATE TABLE memory_keys (id INTEGER PRIMARY KEY, key_data TEXT)'));
    store.getMemoryStats();
    const tables = onDatabase((db) => db.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_keys'").all());
    assert.deepEqual(tables, []);
    const { tools } = await captureTypedPlugin('memory-cmdb');
    const tool = tools.find(({ name }) => name === 'mcp_od_memory_rotate_key');
    assert.deepEqual(Object.keys(tool.inputSchema.shape), []);
    const answer = await tool.handler({});
    assert.equal(answer.isError, true);
    assert.match(answer.content[0].text, /no key to rotate.*ADR-memory-cmdb-encryption\.md/s);
  }),

  fresh('a failed first open is tried again, and state from another version is not used', () => {
    fs.writeFileSync(dbPath, 'not a database, but long enough to be read as the header of one'.repeat(20));
    assert.throws(() => store.getMemoryValue('a'), /not a database/);
    fs.rmSync(dbPath);
    store.setMemoryValue('a', { n: 1 });
    restart();
    globalThis.__MCP_OD_MEMORY_CMDB__ = { ciMemory: { b: {} }, memoryDb: {}, autoSaveTimer: null };
    assert.deepEqual(store.getMemoryValue('a').value, { n: 1 });
    assert.equal(store.queryMemory().count, 1);
  }),
];

runChecks('test_memory_cmdb_store_limits', checks);
