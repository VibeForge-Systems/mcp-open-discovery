'use strict';

// The two formats of the credential store, the operator command that takes a store from one to the
// other, and what happens when the plugins that share the store are not of the same age.
//
//   1. In a bound store a change made outside the server costs the record it was made to: the record is
//      not used, and says so. Weaker value formats are refused in either store.
//   2. scripts/creds-store.js migrate converts every record in one step, after a backup, or nothing.
//   3. The plugins write a plain store until then, and a plugin from before the bound format reads what
//      they write. After it, such a plugin fails and changes nothing.
//   4. A rotation that cannot read a secret says which, and changes nothing.
//   5. Old key files and backups can be listed and deleted, except a key that is still needed.
//
// The older plugins are the real ones: testing/fixtures/creds-plugins-plain-store-only.json holds the
// built files of both as they were before the bound format. Every step is a process of its own, because
// a plugin reads DATA_DIR when it loads. No network.
//
//   node test_credentials_store_format.js                          the suite
//   node test_credentials_store_format.js call <store.js> <json>   run store functions, print the answers
//   node test_credentials_store_format.js use <client.js> <id>     use a credential as the proxmox plugin does
//   node test_credentials_store_format.js module <json>            change a store with its own functions
//   node test_credentials_store_format.js start <plugin>           start a plugin

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const SCRIPT = path.join(REPO, 'scripts', 'creds-store.js');
const built = (plugin, file) => path.join(REPO, 'plugins', 'src', plugin, 'dist', file);
const KEY_FILE = 'mcp_creds_key';
const STORE_FILE = 'mcp_creds_store.json';

// ---------------------------------------------------------------------------------------------
// The children.
// ---------------------------------------------------------------------------------------------

/** Each step is [function, ...arguments]. A step that throws answers { error }. */
async function childCall(file, steps) {
  const store = require(file);
  const answers = [];
  for (const [name, ...args] of steps) {
    try {
      answers.push({ value: await store[name](...args) });
    } catch (error) {
      answers.push({ error: error.message });
    }
  }
  process.stdout.write(JSON.stringify(answers));
}

/** Read and decrypt a credential the way every Proxmox tool does. The address refuses connections. */
async function childUse(file, id) {
  const client = require(file);
  let error;
  try {
    await client.proxmoxApiRequest('/api2/json/nodes', id, 'test');
  } catch (thrown) {
    error = thrown;
  }
  process.stdout.write(JSON.stringify([{ error: error?.message }]));
}

/**
 * Put values the server would not write into records whose mac is right, so that what is refused is
 * refused for the value alone.
 */
function childModule({ swap, set }) {
  const creds = require(built('credentials', 'creds-crypto.js'));
  const store = creds.readCredsStoreFile();
  if (swap) {
    const [[idA, fieldA], [idB, fieldB]] = swap;
    [store[idA][fieldA], store[idB][fieldB]] = [store[idB][fieldB], store[idA][fieldA]];
  }
  if (set) {
    store[set.id][set.field] = set.value;
  }
  for (const [id, entry] of creds.credsEntries(store)) {
    creds.sealCredsRecord(store, id, entry);
  }
  creds.writeCredsStoreFile(store);
}

async function childStart(plugin) {
  const { createPlugin } = require(built(plugin, 'index.js'));
  let registered = 0;
  await createPlugin({ registerTool: () => (registered += 1) });
  process.stdout.write(String(registered));
}

// ---------------------------------------------------------------------------------------------
// The suite.
// ---------------------------------------------------------------------------------------------

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-creds-format-'));
const older = (plugin, file) => path.join(root, 'older', plugin, file);
let failures = 0;

function check(label, fn) {
  const dir = path.join(root, `data-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir);
  try {
    fn(dir);
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.stack || error.message}`);
  }
}

function run(dir, args, { env = {}, ...options } = {}) {
  const childEnv = { ...process.env, DATA_DIR: dir, NODE_PATH: path.join(REPO, 'node_modules'), ...env };
  if (env.MCP_CREDS_KEY === undefined) {
    delete childEnv.MCP_CREDS_KEY;
  }
  return spawnSync(process.execPath, args, { env: childEnv, encoding: 'utf8', timeout: 60_000, ...options });
}

function answersOf(result) {
  assert.equal(result.status, 0, `the child failed (signal ${result.signal}): ${result.stderr}`);
  return result.stdout ? JSON.parse(result.stdout) : undefined;
}

const call = (dir, file, ...steps) => answersOf(run(dir, [__filename, 'call', file, JSON.stringify(steps)]));
const now = (dir, ...steps) => call(dir, built('credentials', 'store.js'), ...steps);
const before = (dir, ...steps) => call(dir, older('credentials', 'store.js'), ...steps);
const use = (dir, file, id) => answersOf(run(dir, [__filename, 'use', file, id]))[0].error;
const alter = (dir, change) => answersOf(run(dir, [__filename, 'module', JSON.stringify(change)]));
const command = (dir, args, options) => run(dir, [...(options?.node ?? []), SCRIPT, ...args], options);

function migrate(dir, options) {
  const result = command(dir, ['migrate'], options);
  assert.equal(result.status, 0, `migrate failed: ${result.stderr}`);
  return result.stdout;
}

const storePath = (dir) => path.join(dir, STORE_FILE);
const readRaw = (dir) => fs.readFileSync(storePath(dir), 'utf8');
/** The records as they are in the file, whichever format it has. */
function records(dir) {
  const content = JSON.parse(readRaw(dir));
  return Array.isArray(content) ? content[1] : content;
}
/** Change the records in the file, as somebody with access to the disk and without the key would. */
function editRecords(dir, change) {
  const content = JSON.parse(readRaw(dir));
  change(Array.isArray(content) ? content[1] : content);
  fs.writeFileSync(storePath(dir), JSON.stringify(content));
}
const named = (dir, part) => fs.readdirSync(dir).filter((name) => name.includes(part));

function reaches(message) {
  assert.match(message, /ECONNREFUSED/, 'the credential should have been read and sent to its address');
}

const PROXMOX_URL = 'https://127.0.0.1:1';
const SECRETS = { a: 'synthetic-secret-a', b: 'synthetic-secret-b', bKey: 'synthetic-key-b' };
const RECORDS = [
  { id: 'proxmox-a', type: 'password', username: 'user-a', password: SECRETS.a, url: PROXMOX_URL, realm: 'pve' },
  { id: 'proxmox-b', type: 'password', username: 'user-b', password: SECRETS.b, apiKey: SECRETS.bKey },
];

function seed(dir, write = now) {
  for (const answer of write(dir, ...RECORDS.map((record) => ['addCredential', record]))) {
    assert.equal(answer.error, undefined);
  }
}

function seedBound(dir) {
  seed(dir);
  migrate(dir);
}

function assertAllReadable(dir, read = now) {
  const [a, b] = read(dir, ['getCredential', 'proxmox-a', true], ['getCredential', 'proxmox-b', true]);
  assert.equal(a.value?.password, SECRETS.a, a.error);
  assert.equal(b.value?.password, SECRETS.b, b.error);
  assert.equal(b.value?.apiKey, SECRETS.bKey);
}

/** A value as an early version wrote it. */
function cbc(plain, key) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  return `${iv.toString('base64')}:${cipher.update(plain, 'utf8', 'base64')}${cipher.final('base64')}`;
}

function shortenTag(value) {
  const parts = value.split(':');
  parts[2] = Buffer.from(parts[2], 'base64').subarray(0, 4).toString('base64');
  return parts.join(':');
}

const UNVERIFIED = /does not verify: it was changed outside the server/;

function testProtection() {
  console.log('a change made outside the server:');

  const edits = {
    url: 'https://127.0.0.2:1',
    username: 'somebody-else',
    realm: 'pam',
    verify_ssl: false,
    notes: 'proxmox',
    type: 'custom',
    customField1: '127.0.0.2',
    mac: undefined,
  };
  check('to any field of a bound record is noticed by both plugins, and the record is not used', (dir) => {
    seedBound(dir);
    const intact = readRaw(dir);
    for (const [field, value] of Object.entries(edits)) {
      fs.writeFileSync(storePath(dir), intact);
      editRecords(dir, (store) => {
        store['proxmox-a'][field] = value;
      });
      const [got, updated, other, listed] = now(
        dir,
        ['getCredential', 'proxmox-a'],
        ['updateCredential', { id: 'proxmox-a', notes: 'n' }],
        ['getCredential', 'proxmox-b', true],
        ['listCredentials'],
      );
      assert.match(got.error ?? '', UNVERIFIED, `get, ${field}`);
      assert.match(updated.error ?? '', UNVERIFIED, `update, ${field}: an update must not make the change good`);
      assert.match(use(dir, built('proxmox', 'client.js'), 'proxmox-a'), UNVERIFIED, `proxmox, ${field}`);
      assert.equal(other.value?.password, SECRETS.b, 'the other record still works');
      const [a, b] = listed.value.credentials;
      assert.equal(a.unverified, true, `list, ${field}`);
      assert.equal('url' in a || 'username' in a, false, 'the list repeats what it cannot vouch for');
      assert.equal(b.unverified, undefined);
    }
    const audit = fs.readFileSync(path.join(dir, 'mcp_creds_audit.log'), 'utf8');
    assert.match(audit, /"outcome":"unverified".*"plugin":"proxmox"|"plugin":"proxmox".*"outcome":"unverified"/);
  });

  check('a record that does not verify can be removed', (dir) => {
    seedBound(dir);
    editRecords(dir, (store) => {
      store['proxmox-a'].url = 'https://127.0.0.2:1';
    });
    assert.equal(now(dir, ['removeCredential', 'proxmox-a'])[0].error, undefined);
    assert.deepEqual(Object.keys(records(dir)), ['proxmox-b']);
  });

  check('two swapped passwords decrypt for neither record', (dir) => {
    seedBound(dir);
    editRecords(dir, (store) => {
      const [a, b] = [store['proxmox-a'], store['proxmox-b']];
      [a.password, b.password] = [b.password, a.password];
    });
    for (const answer of now(dir, ['getCredential', 'proxmox-a', true], ['getCredential', 'proxmox-b', true])) {
      assert.match(answer.error ?? '', UNVERIFIED);
    }
  });

  check('a value moved to another record or field does not decrypt even where the mac is right', (dir) => {
    seedBound(dir);
    const intact = readRaw(dir);
    for (const swap of [
      [
        ['proxmox-a', 'password'],
        ['proxmox-b', 'password'],
      ],
      [
        ['proxmox-b', 'password'],
        ['proxmox-b', 'apiKey'],
      ],
    ]) {
      fs.writeFileSync(storePath(dir), intact);
      alter(dir, { swap });
      const [answer] = now(dir, ['getCredential', 'proxmox-b', true]);
      assert.match(answer.error ?? '', /unable to authenticate data/, JSON.stringify(swap));
    }
  });

  check('a value with a 4-byte tag, and one in the format of early versions, are refused in both stores', (dir) => {
    seed(dir);
    const key = fs.readFileSync(path.join(dir, KEY_FILE));
    const get = () => now(dir, ['getCredential', 'proxmox-a', true])[0].error ?? '';
    const whole = records(dir)['proxmox-a'].password;
    const set = (value) => alter(dir, { set: { id: 'proxmox-a', field: 'password', value } });

    set(shortenTag(whole));
    assert.match(get(), /expected a 12-byte IV and a 16-byte tag, got 12 and 4/);
    set(cbc(SECRETS.a, key));
    assert.match(get(), /read only when the store is migrated: node scripts\/creds-store\.js migrate/);
    set(whole);
    assert.equal(get(), '');

    migrate(dir);
    set(shortenTag(records(dir)['proxmox-a'].password));
    assert.match(get(), /expected a 12-byte IV and a 16-byte tag, got 12 and 4/);
    for (const value of [cbc(SECRETS.a, key), whole]) {
      set(value);
      assert.match(get(), /this store holds only gcm2 values/);
    }
  });

  check('a store from a version after this one is refused and left alone', (dir) => {
    fs.writeFileSync(storePath(dir), JSON.stringify(['mcp-od-creds-store/3', {}]));
    const content = readRaw(dir);
    for (const { error } of now(dir, ['listCredentials'], ['addCredential', RECORDS[0]], ['rotateKey'])) {
      assert.match(error ?? '', /a newer version wrote it/);
    }
    assert.equal(readRaw(dir), content);
  });
}

function testMigration() {
  console.log('the migration:');

  check('converts both formats and the settings in old notes, after a backup, and can be run again', (dir) => {
    seed(dir);
    const key = fs.readFileSync(path.join(dir, KEY_FILE));
    editRecords(dir, (store) => {
      store['proxmox-b'].apiKey = cbc(SECRETS.bKey, key);
      store['proxmox-b'].notes = 'realm:lab, verify_ssl:false';
      store['proxmox-b'].customField1 = '127.0.0.1';
      store['proxmox-b'].customField2 = 1;
    });
    const plain = readRaw(dir);

    const output = migrate(dir);
    assert.match(output, /Migrated 2 record\(s\) with 3 secret\(s\), 1 of them from the format of early versions/);
    for (const secret of [...Object.values(SECRETS), key.toString('base64'), key.toString('hex')]) {
      assert.equal(output.includes(secret), false, 'the output holds a secret');
    }
    const [backup, ...more] = named(dir, '.backup-');
    assert.deepEqual(more, []);
    assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), plain, 'the backup is the store as it was');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dir, backup)).mode & 0o777, 0o600);
      assert.equal(fs.statSync(storePath(dir)).mode & 0o777, 0o600);
    }

    assertAllReadable(dir);
    for (const record of Object.values(records(dir))) {
      for (const field of ['password', 'apiKey']) {
        assert.ok(record[field] === undefined || record[field].startsWith('gcm2:'), field);
      }
    }
    assert.equal(records(dir)['proxmox-b'].customField1, '127.0.0.1', 'fields this version does not write are kept');
    assert.equal(records(dir)['proxmox-b'].realm, 'lab');
    assert.equal(records(dir)['proxmox-b'].verify_ssl, false);
    for (const id of ['proxmox-a', 'proxmox-b']) {
      reaches(use(dir, built('proxmox', 'client.js'), id));
    }

    const migrated = readRaw(dir);
    assert.match(migrate(dir), /already migrated\. All 2 record\(s\) verify\. Nothing was changed/);
    assert.equal(readRaw(dir), migrated);
    assert.equal(named(dir, '.backup-').length, 1, 'a second run needs no backup');
  });

  check('run again on a store that was changed since, it says which record does not verify', (dir) => {
    seedBound(dir);
    editRecords(dir, (store) => {
      store['proxmox-a'].url = 'https://127.0.0.2:1';
    });
    const result = command(dir, ['migrate']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /1 of 2 record\(s\) do not verify:\s+"proxmox-a"/);
  });

  check('leaves everything as it was when one secret cannot be read, and names it', (dir) => {
    seed(dir);
    editRecords(dir, (store) => {
      store['proxmox-b'].apiKey = cbc(SECRETS.bKey, crypto.randomBytes(32)).replace(/:.*/, ':AAAA');
      store['proxmox-a'].password = shortenTag(store['proxmox-a'].password);
    });
    const files = fs.readdirSync(dir).sort();
    const content = readRaw(dir);
    const result = command(dir, ['migrate']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /nothing was changed/);
    assert.match(result.stderr, /the password of "proxmox-a" cannot be decrypted/);
    assert.match(result.stderr, /the apiKey of "proxmox-b" cannot be decrypted/);
    assert.equal(readRaw(dir), content);
    assert.deepEqual(fs.readdirSync(dir).sort(), files);
  });

  check('refuses to start without the key, or with another one, and creates none', (dir) => {
    const environmentKey = crypto.randomBytes(32).toString('base64');
    const steps = JSON.stringify([['addCredential', RECORDS[0]]]);
    answersOf(
      run(dir, [__filename, 'call', built('credentials', 'store.js'), steps], {
        env: { MCP_CREDS_KEY: environmentKey },
      }),
    );
    const content = readRaw(dir);
    const without = command(dir, ['migrate']);
    assert.equal(without.status, 1);
    assert.match(without.stderr, /There is no key: MCP_CREDS_KEY is not set/);
    assert.equal(fs.existsSync(path.join(dir, KEY_FILE)), false);
    const wrong = command(dir, ['migrate'], { env: { MCP_CREDS_KEY: crypto.randomBytes(32).toString('base64') } });
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, /cannot be decrypted/);
    assert.equal(readRaw(dir), content);
    migrate(dir, { env: { MCP_CREDS_KEY: environmentKey } });
  });

  if (process.getuid?.() === 0) {
    check('refuses to run as an account the data directory does not belong to', (dir) => {
      seed(dir);
      fs.chownSync(dir, 65534, 65534);
      const result = command(dir, ['migrate']);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /belongs to uid 65534, and this runs as uid 0/);
      assert.equal(Array.isArray(JSON.parse(readRaw(dir))), false);
    });
  } else {
    console.log('  skip the check of the account: only root can give a directory away');
  }

  check('killed at any step, leaves a store that reads, and finishes when run again', (dir) => {
    // Kills the process before the write to the disk whose number is in KILL_AT.
    const hook = path.join(root, 'kill-at.js');
    fs.writeFileSync(
      hook,
      `const fs = require('node:fs');
       let count = 0;
       for (const name of ['writeFileSync', 'fsyncSync', 'renameSync', 'linkSync', 'unlinkSync', 'chmodSync']) {
         const real = fs[name];
         fs[name] = (...args) => {
           count += 1;
           if (count === Number(process.env.KILL_AT)) process.kill(process.pid, 'SIGKILL');
           return real(...args);
         };
       }
       process.on('exit', () => fs.writeSync(2, 'steps=' + count));`,
    );
    const attempt = (target, step) =>
      command(target, ['migrate'], { node: ['-r', hook], env: { KILL_AT: String(step) } });
    seed(dir);
    const copy = (name) => {
      const target = `${dir}-${name}`;
      fs.cpSync(dir, target, { recursive: true });
      return target;
    };
    const steps = Number(/steps=(\d+)/.exec(attempt(copy('count'), 0).stderr)?.[1]);
    assert.ok(steps > 8, `fixture: the migration writes in several steps (counted ${steps})`);
    const formats = new Set();
    for (let step = 1; step <= steps; step += 1) {
      const target = copy(step);
      assert.equal(attempt(target, step).signal, 'SIGKILL', `step ${step}`);
      formats.add(Array.isArray(JSON.parse(readRaw(target))));
      assertAllReadable(target);
      migrate(target);
      assertAllReadable(target);
      assert.deepEqual(named(target, '.tmp-'), [], `step ${step}: nothing half-written is left`);
    }
    assert.equal(formats.size, 2, 'fixture: some steps are before the store is replaced and some after');
  });
}

function testSkew() {
  console.log('plugins of different age on one store:');
  const oldStore = () => older('credentials', 'store.js');
  const oldClient = () => older('proxmox', 'client.js');

  check('before the migration each reads what the other writes, after a rotation by either too', (dir) => {
    seed(dir, before);
    assertAllReadable(dir, now);
    reaches(use(dir, built('proxmox', 'client.js'), 'proxmox-a'));
    for (const [write, read, client] of [
      [now, before, oldClient()],
      [before, now, built('proxmox', 'client.js')],
    ]) {
      const password = `synthetic-${crypto.randomBytes(4).toString('hex')}`;
      const [updated, rotated] = write(dir, ['updateCredential', { id: 'proxmox-a', password }], ['rotateKey']);
      assert.equal(updated.error ?? rotated.error, undefined);
      assert.equal(read(dir, ['getCredential', 'proxmox-a', true])[0].value?.password, password);
      reaches(use(dir, client, 'proxmox-a'));
    }
    for (const record of Object.values(records(dir))) {
      assert.match(record.password, /^gcm:/, 'the store stays plain');
      assert.equal('mac' in record, false);
    }
  });

  const everyOperation = [
    ['listCredentials'],
    ['getCredential', 'proxmox-a', true],
    ['addCredential', { id: 'new', type: 'password', password: 'p' }],
    ['updateCredential', { id: 'proxmox-a', notes: 'n' }],
    ['removeCredential', 'proxmox-a'],
    ['rotateKey'],
  ];
  const olderFails = (dir) => {
    const content = readRaw(dir);
    const key = fs.readFileSync(path.join(dir, KEY_FILE));
    const next = named(dir, `${KEY_FILE}.`);
    call(dir, oldStore(), ...everyOperation).forEach(({ error }, index) => {
      assert.match(error ?? '', /expected a JSON object, got an array/, everyOperation[index][0]);
    });
    assert.match(use(dir, oldClient(), 'proxmox-a'), /expected a JSON object, got an array/);
    assert.equal(readRaw(dir), content, 'the older plugin changed the store');
    assert.deepEqual(fs.readFileSync(path.join(dir, KEY_FILE)), key, 'the older plugin changed the key');
    assert.deepEqual(named(dir, `${KEY_FILE}.`), next);
  };

  check('after it, every operation of an older plugin fails and changes neither the store nor the key', (dir) => {
    seedBound(dir);
    olderFails(dir);
    assertAllReadable(dir);
  });

  check('with the backup put back, an older plugin reads and writes the store again', (dir) => {
    seedBound(dir);
    const [backup] = named(dir, '.backup-');
    fs.copyFileSync(path.join(dir, backup), storePath(dir));
    assertAllReadable(dir, before);
    reaches(use(dir, oldClient(), 'proxmox-a'));
    assert.equal(before(dir, ['updateCredential', { id: 'proxmox-a', notes: 'n' }])[0].error, undefined);
    assertAllReadable(dir, now);
  });

  check('nor does an older plugin touch a rotation of a bound store that was interrupted', (dir) => {
    seedBound(dir);
    const oldKey = fs.readFileSync(path.join(dir, KEY_FILE));
    assert.equal(now(dir, ['rotateKey'])[0].error, undefined);
    // As a crash leaves it: the store is under the new key, which is still in the journal.
    fs.renameSync(path.join(dir, KEY_FILE), path.join(dir, `${KEY_FILE}.next`));
    fs.writeFileSync(path.join(dir, KEY_FILE), oldKey, { mode: 0o600 });
    olderFails(dir);
    assertAllReadable(dir);
    assert.equal(named(dir, '.superseded-').length, 1, 'this version finished the rotation');
  });
}

function testRotation() {
  console.log('a rotation that cannot read a secret:');
  for (const bound of [false, true]) {
    check(`names the credential and changes nothing (${bound ? 'bound' : 'plain'} store)`, (dir) => {
      (bound ? seedBound : seed)(dir);
      const intact = records(dir)['proxmox-b'].apiKey;
      const last = intact.at(-5) === 'A' ? 'B' : 'A';
      const value = intact.slice(0, -5) + last + intact.slice(-4);
      alter(dir, { set: { id: 'proxmox-b', field: 'apiKey', value } });
      const content = readRaw(dir);
      const key = fs.readFileSync(path.join(dir, KEY_FILE));
      const { error } = now(dir, ['rotateKey'])[0];
      assert.match(error ?? '', /not rotated, because the apiKey of credential 'proxmox-b' cannot be decrypted/);
      assert.equal(readRaw(dir), content);
      assert.deepEqual(fs.readFileSync(path.join(dir, KEY_FILE)), key);
      assert.deepEqual(named(dir, `${KEY_FILE}.`), []);
      const [fixed, rotated] = now(dir, ['updateCredential', { id: 'proxmox-b', apiKey: SECRETS.bKey }], ['rotateKey']);
      assert.equal(fixed.error ?? rotated.error, undefined);
      assertAllReadable(dir);
    });
  }

  check('names a record that was changed outside the server', (dir) => {
    seedBound(dir);
    editRecords(dir, (store) => {
      store['proxmox-b'].url = 'https://127.0.0.2:1';
    });
    assert.match(now(dir, ['rotateKey'])[0].error ?? '', /'proxmox-b' does not verify/);
  });
}

function testOldFiles() {
  console.log('old key files and backups:');

  check('are listed, and deleted by age when that is confirmed', (dir) => {
    seedBound(dir);
    const old = Date.now() - 40 * 24 * 60 * 60 * 1000;
    const files = [`${KEY_FILE}.superseded-${old}-abc123`, `${KEY_FILE}.next.discarded-${old}-abc123`];
    for (const name of files) {
      fs.writeFileSync(path.join(dir, name), crypto.randomBytes(32));
    }
    const all = fs.readdirSync(dir).sort();

    const list = command(dir, ['old-files']);
    assert.equal(list.status, 0, list.stderr);
    assert.match(list.stdout, /3 file\(s\)/);
    assert.match(list.stdout, /superseded-\d+-abc123 {2}\(old key, 40 day\(s\) old\)/);
    assert.match(list.stdout, /backup-.* {2}\(store backup, 0 day\(s\) old\)/);

    const dry = command(dir, ['purge', '--older-than-days', '30']);
    assert.match(dry.stdout, /Would delete 2 file\(s\)[^]*Nothing was deleted/);
    assert.deepEqual(fs.readdirSync(dir).sort(), all);

    const purged = command(dir, ['purge', '--older-than-days', '30', '--yes']);
    assert.match(purged.stdout, /Deleted 2 file\(s\)/);
    assert.deepEqual(
      fs.readdirSync(dir).sort(),
      all.filter((name) => !files.includes(name)),
    );
    assertAllReadable(dir);
  });

  check('a key that a stored secret still needs is kept', (dir) => {
    seed(dir);
    const oldKey = fs.readFileSync(path.join(dir, KEY_FILE));
    const underOldKey = records(dir)['proxmox-a'].password;
    now(dir, ['rotateKey']);
    alter(dir, { set: { id: 'proxmox-a', field: 'password', value: underOldKey } });
    const name = `${KEY_FILE}.superseded-1000000000000-abc123`;
    fs.writeFileSync(path.join(dir, name), oldKey);
    assert.match(command(dir, ['old-files']).stdout, /STILL NEEDED by password of "proxmox-a"/);
    const purged = command(dir, ['purge', '--older-than-days', '0', '--yes']);
    assert.match(purged.stdout, /Deleted 0 file\(s\)[^]*Kept/);
    assert.ok(fs.existsSync(path.join(dir, name)));
  });

  check('a command that is not complete is refused', (dir) => {
    for (const args of [
      [],
      ['purge'],
      ['purge', '--yes'],
      ['purge', '--older-than-days', 'x'],
      ['migrate', '--force'],
    ]) {
      const result = command(dir, args);
      assert.equal(result.status, 2, args.join(' '));
      assert.match(result.stderr, /^usage:/);
    }
  });
}

function testStart() {
  console.log('a key that is not exactly one key:');
  const key = crypto.randomBytes(32).toString('base64');
  for (const plugin of ['credentials', 'proxmox']) {
    check(`is refused when the ${plugin} plugin starts`, (dir) => {
      const start = (value) => run(dir, [__filename, 'start', plugin], { env: { MCP_CREDS_KEY: value } });
      for (const good of [key, `${key}\n`, key.replace('=', ''), key.replaceAll('+', '-').replaceAll('/', '_')]) {
        assert.equal(start(good).status, 0, `${JSON.stringify(good.length)}: ${start(good).stderr}`);
      }
      for (const bad of [`"${key}"`, `${key.slice(0, 9)}!${key.slice(9)}`, `${key}${key}`, key.slice(4)]) {
        const result = start(bad);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /MCP_CREDS_KEY must be 32 bytes base64-encoded and nothing else/);
        assert.equal(result.stderr.includes(key.slice(9, 40)), false, 'the message repeats the key');
      }
    });
  }
}

function main() {
  const files = require('./fixtures/creds-plugins-plain-store-only.json');
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, 'older', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  try {
    testProtection();
    testMigration();
    testSkew();
    testRotation();
    testOldFiles();
    testStart();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  if (failures > 0) {
    console.error(`\n${failures} credential store format check(s) failed`);
    process.exit(1);
  }
  console.log('\nPASS test_credentials_store_format');
}

async function child(mode, args) {
  if (mode === 'call') {
    await childCall(args[0], JSON.parse(args[1]));
  } else if (mode === 'use') {
    await childUse(args[0], args[1]);
  } else if (mode === 'module') {
    childModule(JSON.parse(args[0]));
  } else {
    await childStart(args[0]);
  }
}

if (process.argv[2]) {
  child(process.argv[2], process.argv.slice(3)).catch((error) => {
    console.error(error);
    process.exit(1);
  });
} else {
  main();
}
