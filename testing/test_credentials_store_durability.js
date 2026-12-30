'use strict';

// The credential store must survive a crash at any instant, and two writers must not lose each
// other's updates.
//
// THE DEFECTS THESE GUARD (plugins/src/credentials/src/store.ts, before this suite existed):
//
//   1. saveCredsStore wrote the store IN PLACE with writeFileSync and no lock. A crash mid-write left
//      a truncated store, and two processes doing read-modify-write raced, so one update was
//      silently lost, with success reported to both callers.
//   2. rotateKey wrote the new key BEFORE the re-encrypted store. A crash between the two left every
//      credential encrypted under a key that was no longer on disk: the whole store unreadable.
//
// HOW IT IS PROVED. Every scenario runs the real built plugin in a child process with its own
// DATA_DIR. Crashes are SIGKILL delivered from inside an fs hook immediately before the Nth
// filesystem mutation, for EVERY N the operation performs, plus a torn variant that writes half of a
// data write first. After each crash a fresh process reads the store twice: through the proxmox
// plugin's vendored crypto, which takes no lock and finalises nothing (so a reader must resolve the
// right key on its own), and then through the credentials plugin, which must finalise. Every
// credential must come back with its exact plaintext. The SIGKILLed child leaves its lock file
// behind, so every scenario also proves stale-lock recovery. All values are obvious fakes.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const WORKER = path.join(__dirname, 'helpers', 'creds_store_worker.js');

const FIXTURE = [
  { id: 'alpha', type: 'password', username: 'synthetic-alpha', password: 'synthetic-alpha-password' },
  { id: 'beta', type: 'apiKey', url: 'https://beta.invalid', apiKey: 'synthetic-beta-api-key' },
  {
    id: 'gamma',
    type: 'password',
    password: 'synthetic-gamma-password',
    sshKey: 'synthetic-gamma-ssh-key',
    oauthToken: 'synthetic-gamma-token',
    certificate: 'synthetic-gamma-certificate',
  },
];
// Written in the format of an early version where the store is then migrated (see the worker's seed).
const LEGACY = { id: 'alpha', field: 'apiKey', value: 'synthetic-alpha-legacy-key' };
const SECRET_FIELDS = ['password', 'apiKey', 'sshKey', 'oauthToken', 'certificate'];

function expectedSecrets() {
  const expected = {};
  for (const credential of FIXTURE) {
    expected[credential.id] = {};
    for (const field of SECRET_FIELDS) {
      if (credential[field]) {
        expected[credential.id][field] = credential[field];
      }
    }
  }
  expected[LEGACY.id][LEGACY.field] = LEGACY.value;
  return expected;
}

// The whole suite runs once for each format of the store, in a process each: plain, and bound, which a
// store has after its migration.
const FORMATS = ['plain', 'bound'];
const bound = process.argv[2] === 'bound';

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.stack || error.message}`);
  }
}

// For the concurrent scenarios: a worker that dies must fail its scenario, not abort the suite.
async function checkAsync(label, fn) {
  try {
    await fn();
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.stack || error.message}`);
  }
}

function freshDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-creds-durability-'));
}

function childEnv(dir) {
  const env = { ...process.env, DATA_DIR: dir };
  delete env.MCP_CREDS_KEY;
  return env;
}

function runWorker(dir, mode, args = {}) {
  return spawnSync(process.execPath, [WORKER, mode, JSON.stringify(args)], {
    env: childEnv(dir),
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function mustSucceed(result, what) {
  assert.equal(result.status, 0, `${what} failed (signal ${result.signal}): ${result.stderr}`);
  return result.stdout ? JSON.parse(result.stdout) : null;
}

function seed(dir) {
  mustSucceed(runWorker(dir, 'seed', { credentials: FIXTURE, legacy: LEGACY, bound }), 'seed');
}

function secretsOf(view) {
  const out = {};
  for (const [id, credential] of Object.entries(view)) {
    out[id] = {};
    for (const field of SECRET_FIELDS) {
      if (credential[field]) {
        out[id][field] = credential[field];
      }
    }
  }
  return out;
}

function assertNoDebris(dir, label) {
  const left = fs.readdirSync(dir).filter((entry) => /\.tmp-|\.next$|\.lock$|\.stale-/.test(entry));
  assert.deepEqual(left, [], `${label}: no temporary, journal or lock file may outlive recovery`);
}

// Read the store as a reader and then as the writer, and compare both to `expected`.
function assertRecovers(dir, expected, label) {
  const { proxmoxView, view } = mustSucceed(runWorker(dir, 'view'), `${label}: view`);
  assert.deepEqual(proxmoxView, expected, `${label}: the proxmox reader must decrypt every credential`);
  assert.deepEqual(secretsOf(view), expected, `${label}: the credentials plugin must decrypt every credential`);
  assertNoDebris(dir, label);
}

function countMutations(op) {
  const dir = freshDir();
  try {
    seed(dir);
    return mustSucceed(runWorker(dir, 'op', op), `count ${op.op}`).mutations;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Run `op` crashing at every mutation it performs (and once past the end, where it completes), and
// hand each outcome to `verify`.
function crashAtEveryStep(op, kind, verify) {
  const total = countMutations(op);
  assert.ok(total > 3, `fixture: ${op.op} must perform several filesystem mutations (counted ${total})`);
  for (let step = 1; step <= total + 1; step += 1) {
    const dir = freshDir();
    try {
      seed(dir);
      const result = runWorker(dir, 'op', { ...op, [kind]: step });
      const crashed = result.signal === 'SIGKILL';
      if (!crashed) {
        assert.equal(result.status, 0, `${op.op} ${kind} ${step}: ${result.stderr}`);
      }
      verify(dir, `${op.op} ${kind} ${step}/${total}${crashed ? ' (killed)' : ''}`, crashed);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return total;
}

async function runConcurrently(dir, jobs) {
  const startFile = path.join(dir, 'go');
  const children = jobs.map(
    (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [WORKER, args.mode, JSON.stringify({ ...args, startFile })], {
          env: childEnv(dir),
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('exit', (code, signal) => resolve({ code, signal, stderr }));
      }),
  );
  // Every worker has loaded the plugin and is spinning on the start file; release them together.
  await new Promise((resolve) => setTimeout(resolve, 750));
  fs.writeFileSync(startFile, '');
  const results = await Promise.all(children);
  fs.rmSync(startFile, { force: true });
  for (const result of results) {
    assert.equal(result.code, 0, `a concurrent worker failed (signal ${result.signal}): ${result.stderr}`);
  }
}

async function main() {
  console.log('acceptance 1: concurrent writers lose nothing');

  await checkAsync('concurrent updates', async () => {
    const dir = freshDir();
    try {
      seed(dir);
      const workers = 6;
      const rounds = 15;
      const origin = 'https://shared.invalid';
      const sharedFields = ['username', 'url', 'notes', 'realm', 'password', 'apiKey'];
      const own = Array.from({ length: workers }, (_, i) => `own-${i}`);
      mustSucceed(
        runWorker(dir, 'seed', {
          credentials: [
            { id: 'shared', type: 'password', password: 'synthetic-shared-initial', url: origin },
            ...own.map((id) => ({ id, type: 'password', password: `synthetic-${id}` })),
          ],
        }),
        'seed shared',
      );
      await runConcurrently(
        dir,
        own.map((id, worker) => ({
          mode: 'updates',
          worker: `w${worker}`,
          origin,
          rounds,
          // Each worker owns one field of the shared credential and one whole credential, so every
          // final value is known and any lost update shows up as a stale one.
          targets: [
            { id: 'shared', field: sharedFields[worker] },
            { id, field: 'notes' },
          ],
        })),
      );
      const { view } = mustSucceed(runWorker(dir, 'view'), 'view after concurrent updates');
      const last = rounds - 1;
      check(`${workers} processes x ${rounds} rounds updating one credential lose no field`, () => {
        sharedFields.forEach((field, worker) => {
          const value = `w${worker}-${field}-${last}`;
          assert.equal(view.shared[field], field === 'url' ? `${origin}/${value}` : value, `shared.${field}`);
        });
      });
      check(`${workers} processes updating their own credentials in one store lose no update`, () => {
        own.forEach((id, worker) => {
          assert.equal(view[id].notes, `w${worker}-notes-${last}`, `${id}.notes`);
        });
        assert.deepEqual(secretsOf(view).alpha, expectedSecrets().alpha, 'untouched credentials survive');
      });
      check('no lock or temporary file is left behind', () => assertNoDebris(dir, 'concurrent updates'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await checkAsync('concurrent first adds', async () => {
    const dir = freshDir();
    try {
      // An EMPTY data directory: the first write also creates the key, so this races key creation.
      const ids = Array.from({ length: 6 }, (_, i) => `first-${i}`);
      await runConcurrently(
        dir,
        ids.map((id) => ({ mode: 'adds', id, password: `synthetic-${id}-password` })),
      );
      const { view, proxmoxView } = mustSucceed(runWorker(dir, 'view'), 'view after concurrent first adds');
      check('concurrent first writers to an empty store agree on one key and keep every credential', () => {
        for (const id of ids) {
          assert.equal(view[id]?.password, `synthetic-${id}-password`, id);
          assert.equal(proxmoxView[id]?.password, `synthetic-${id}-password`, `${id} via proxmox`);
        }
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log('acceptance 2: a crash at every step of rotation recovers every credential');

  const expected = expectedSecrets();
  check('rotation: SIGKILL before each filesystem mutation, then the next load', () => {
    const total = crashAtEveryStep({ op: 'rotate' }, 'crashAt', (dir, label) => {
      assertRecovers(dir, expected, label);
    });
    console.log(`    (${total + 1} crash points)`);
  });

  check('rotation: a torn write at each step, then the next load', () => {
    crashAtEveryStep({ op: 'rotate' }, 'tornAt', (dir, label) => {
      assertRecovers(dir, expected, label);
    });
  });

  check('a completed rotation really changed the key and kept the format', () => {
    const dir = freshDir();
    try {
      seed(dir);
      const keyBefore = fs.readFileSync(path.join(dir, 'mcp_creds_key'));
      mustSucceed(runWorker(dir, 'op', { op: 'rotate' }), 'rotate');
      assert.notDeepEqual(fs.readFileSync(path.join(dir, 'mcp_creds_key')), keyBefore, 'the key must change');
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'mcp_creds_store.json'), 'utf8'));
      const records = bound ? raw[1] : raw;
      assert.match(records[LEGACY.id][LEGACY.field], bound ? /^gcm2:/ : /^gcm:/, 'the store keeps its format');
      assertRecovers(dir, expected, 'completed rotation');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  check(
    'a crash after the new store lands, with one value still under the old key, keeps every other credential',
    () => {
      // The re-encrypted store has replaced the old one, the journal holds the new key, and one value
      // is under the OLD key: written by a process outside the lock (an older build during a rolling
      // upgrade), or damaged. Recovery must still promote the new key, which every other value needs,
      // and must not destroy the old one, which that value needs.
      const dir = freshDir();
      try {
        seed(dir);
        const keyFile = path.join(dir, 'mcp_creds_key');
        const oldKey = fs.readFileSync(keyFile);
        const result = runWorker(dir, 'op', { op: 'rotate', crashAfterRenameTo: 'mcp_creds_store.json' });
        assert.equal(
          result.signal,
          'SIGKILL',
          `fixture: the rotation must die after the store lands: ${result.stderr}`,
        );
        const newKey = fs.readFileSync(path.join(dir, 'mcp_creds_key.next'));
        assert.deepEqual(fs.readFileSync(keyFile), oldKey, 'fixture: the key file is still the old key');

        const storeFile = path.join(dir, 'mcp_creds_store.json');
        const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', oldKey, iv);
        const body = cipher.update('synthetic-foreign-value', 'utf8', 'base64') + cipher.final('base64');
        (bound ? raw[1] : raw).gamma.password =
          `gcm:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${body}`;
        fs.writeFileSync(storeFile, JSON.stringify(raw, null, 2));

        const expectedFields = {};
        for (const [id, fields] of Object.entries(expected)) {
          for (const [field, value] of Object.entries(fields)) {
            expectedFields[`${id}.${field}`] = value;
          }
        }
        // In a bound store the changed value costs its record, because the record no longer verifies.
        for (const name of Object.keys(expectedFields)) {
          if (bound ? name.startsWith('gamma.') : name === 'gamma.password') {
            expectedFields[name] = null;
          }
        }

        for (const pass of ['first load', 'second load']) {
          const { fields } = mustSucceed(runWorker(dir, 'view-fields'), `view after recovery (${pass})`);
          assert.deepEqual(fields, expectedFields, `${pass}: every value but the foreign one must decrypt`);
        }
        assert.deepEqual(fs.readFileSync(keyFile), newKey, 'the new key is promoted');
        const preserved = fs.readdirSync(dir).filter((entry) => entry.startsWith('mcp_creds_key.superseded-'));
        assert.equal(preserved.length, 1, `the old key is preserved aside, found ${preserved}`);
        assert.deepEqual(fs.readFileSync(path.join(dir, preserved[0])), oldKey, 'the preserved file is the old key');
        assertNoDebris(dir, 'foreign value recovery');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  check('a journal whose store never landed is set aside, not deleted', () => {
    const dir = freshDir();
    try {
      seed(dir);
      const oldKey = fs.readFileSync(path.join(dir, 'mcp_creds_key'));
      const result = runWorker(dir, 'op', { op: 'rotate', crashAfterRenameTo: 'mcp_creds_key.next' });
      assert.equal(result.signal, 'SIGKILL', `fixture: the rotation must die after the journal: ${result.stderr}`);
      const journal = fs.readFileSync(path.join(dir, 'mcp_creds_key.next'));
      assertRecovers(dir, expected, 'journal without store');
      assert.deepEqual(fs.readFileSync(path.join(dir, 'mcp_creds_key')), oldKey, 'the old key stays');
      const discarded = fs.readdirSync(dir).filter((entry) => entry.startsWith('mcp_creds_key.next.discarded-'));
      assert.equal(discarded.length, 1, `the unused journal is set aside, found ${discarded}`);
      assert.deepEqual(fs.readFileSync(path.join(dir, discarded[0])), journal);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log('acceptance 3: a crash during save leaves the old store or the new one');

  const updated = { id: 'beta', notes: 'synthetic-new-notes', password: 'synthetic-beta-new-password' };
  for (const kind of ['crashAt', 'tornAt']) {
    check(`update: ${kind === 'crashAt' ? 'SIGKILL before' : 'a torn write at'} each mutation`, () => {
      crashAtEveryStep({ op: 'update', input: updated }, kind, (dir, label) => {
        const { view } = mustSucceed(runWorker(dir, 'view'), `${label}: view`);
        const isOld = view.beta.notes === undefined && view.beta.password === undefined;
        const isNew = view.beta.notes === updated.notes && view.beta.password === updated.password;
        assert.ok(isOld || isNew, `${label}: beta must be wholly old or wholly new, got ${JSON.stringify(view.beta)}`);
        assert.equal(view.beta.apiKey, 'synthetic-beta-api-key', `${label}: untouched fields survive`);
        for (const id of ['alpha', 'gamma']) {
          assert.deepEqual(secretsOf(view)[id], expected[id], `${label}: ${id} survives`);
        }
        assertNoDebris(dir, label);
      });
    });
  }

  check('add: SIGKILL before each mutation leaves the store without it or with it, intact', () => {
    const input = { id: 'delta', type: 'password', password: 'synthetic-delta-password' };
    crashAtEveryStep({ op: 'add', input }, 'crashAt', (dir, label) => {
      const { view } = mustSucceed(runWorker(dir, 'view'), `${label}: view`);
      assert.ok(view.delta === undefined || view.delta.password === input.password, `${label}: delta`);
      const { delta: _ignored, ...rest } = secretsOf(view);
      assert.deepEqual(rest, expected, `${label}: every earlier credential survives`);
    });
  });

  if (failures) {
    console.error(`\n${failures} credential store durability check(s) failed`);
    process.exit(1);
  }
}

/** Run each format as a process of its own, side by side, and print one after the other. */
async function runFormats() {
  const results = await Promise.all(
    FORMATS.map(
      (format) =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, [__filename, format], { stdio: ['ignore', 'pipe', 'pipe'] });
          let output = '';
          for (const stream of [child.stdout, child.stderr]) {
            stream.on('data', (chunk) => {
              output += chunk;
            });
          }
          child.on('exit', (code) => resolve({ format, code, output }));
        }),
    ),
  );
  for (const { format, output } of results) {
    console.log(`${format} store:\n${output}`);
  }
  if (results.some(({ code }) => code !== 0)) {
    process.exit(1);
  }
  console.log('PASS test_credentials_store_durability');
}

(FORMATS.includes(process.argv[2]) ? main() : runFormats()).catch((error) => {
  console.error(error);
  process.exit(1);
});
