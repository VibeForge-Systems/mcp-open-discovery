'use strict';

// A process waiting for the credential-store lock must never remove a lock another process has just
// taken, because the name is then free for a third and two processes write the store at once.
//
// THE DEFECTS THESE GUARD (plugins/scripts/creds-crypto-canonical.ts, before this suite existed):
//
//   1. A lock released between the failed publish and the stat that judges it was called stale. The
//      waiter then renamed aside whatever was at the path by then.
//   2. A lock that really was stale could be judged by two processes. The slower one then renamed
//      aside the live lock the faster one had put in its place.
//   3. A holder whose lock had been broken could delete its successor's lock when it released.
//
// HOW IT IS PROVED. No timing. The real built module runs with fs hooks that place the other
// processes' file operations at the exact point between two of its own calls. The other processes'
// records carry the pid of a process that really is alive (this suite's) or really is dead. Where two
// real processes must interleave, one starts the other from inside its hook and waits for it.
// Every scenario runs against both plugins that carry the module.
//
//   node test_credentials_lock_race.js                              the suite
//   node test_credentials_lock_race.js <scenario> <plugin> [json]   one child process of it

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PLUGINS = ['credentials', 'proxmox'];
const LOCK_NAME = 'mcp_creds_store.lock';
const WAITED = 7;

function record(token, pid, more = {}) {
  return JSON.stringify({ token, pid, hostname: os.hostname(), takenAt: Date.now(), ...more });
}

function writeAged(file, content, ageMs) {
  fs.writeFileSync(file, content);
  const then = new Date(Date.now() - ageMs);
  fs.utimesSync(file, then, then);
}

// ---------------------------------------------------------------------------------------------
// The child: one process that takes the lock while the hooks play the other processes.
// ---------------------------------------------------------------------------------------------

async function child(scenario, plugin, args) {
  const lock = path.join(process.env.DATA_DIR, LOCK_NAME);
  const { withCredsLock } = require(path.join(__dirname, '..', 'plugins', 'src', plugin, 'dist', 'creds-crypto.js'));
  const real = { ...fs };
  const livePid = process.ppid;

  // The other processes' locks that are held right now. Two at once, or one while the operation under
  // test runs, is the loss of mutual exclusion this suite is about.
  const held = new Set();
  const seen = [];
  function otherTakesLock(name) {
    try {
      real.writeFileSync(lock, record(name, livePid), { flag: 'wx' });
    } catch (error) {
      if (error.code === 'EEXIST') {
        return;
      }
      throw error;
    }
    held.add(name);
    seen.push(name);
    assert.ok(held.size === 1, `two processes hold the lock at once: ${[...held].join(' and ')}`);
  }
  function otherReleasesLock(name) {
    held.delete(name);
    real.unlinkSync(lock);
  }
  // Run `fn` once, right after the first call of fs[name] on the lock file that `when` accepts.
  function onceAfter(name, when, fn) {
    let fired = false;
    fs[name] = function hooked(...callArgs) {
      let result;
      let thrown;
      try {
        result = real[name](...callArgs);
      } catch (error) {
        thrown = error;
      }
      if (!fired && when(callArgs, thrown)) {
        fired = true;
        fn();
      }
      if (thrown) {
        throw thrown;
      }
      return result;
    };
    return () => fired;
  }
  const onLock = (callArgs) => callArgs[0] === lock;
  const absent = (callArgs, thrown) => onLock(callArgs) && thrown?.code === 'ENOENT';

  // As soon as a live lock is renamed aside its name is free, and a third process takes it.
  function thirdProcessIsWaiting() {
    onceAfter('renameSync', onLock, () => otherTakesLock('third'));
  }
  // The second process finishes once the module has gone to sleep waiting for it.
  function secondReleasesWhenWaitedFor() {
    const realSetTimeout = globalThis.setTimeout;
    let waits = 0;
    globalThis.setTimeout = (...callArgs) => {
      waits += 1;
      if (held.has('second')) {
        otherReleasesLock('second');
      }
      return realSetTimeout(...callArgs);
    };
    return () => waits;
  }
  async function operate() {
    let ran = false;
    await withCredsLock(() => {
      ran = true;
      assert.deepEqual([...held], [], 'the operation ran while another process held the lock');
    });
    assert.ok(ran);
  }

  if (scenario === 'released-before-judged') {
    // first holds the lock; it releases after our publish fails, and second takes it after our stat.
    real.writeFileSync(lock, record('first', livePid));
    onceAfter(
      'linkSync',
      (callArgs, thrown) => callArgs[1] === lock && thrown?.code === 'EEXIST',
      () => real.unlinkSync(lock),
    );
    const judged = onceAfter('statSync', absent, () => otherTakesLock('second'));
    thirdProcessIsWaiting();
    const waits = secondReleasesWhenWaitedFor();
    await operate();
    assert.ok(judged(), 'fixture: the absent lock must have been examined');
    assert.deepEqual(seen, ['second'], 'no third process may get the lock while the second holds it');
    assert.ok(waits() > 0, 'the waiter waited for the second process');
    return;
  }

  if (scenario === 'broken-after-judged') {
    // The lock is stale. After we read it, second breaks it and takes the lock before we act.
    real.writeFileSync(lock, args.content);
    if (args.aged) {
      writeAged(lock, args.content, 60_000);
    }
    const judged = onceAfter(args.aged ? 'statSync' : 'readFileSync', onLock, () => {
      real.unlinkSync(lock);
      otherTakesLock('second');
    });
    thirdProcessIsWaiting();
    secondReleasesWhenWaitedFor();
    await operate();
    assert.ok(judged(), 'fixture: the stale lock must have been judged');
    assert.deepEqual(seen, ['second'], 'no third process may get the lock while the second holds it');
    return;
  }

  if (scenario === 'break-is-exclusive') {
    // We are about to remove a stale lock. A second real process must not be able to remove it too.
    real.writeFileSync(lock, record('crashed', args.deadPid));
    let rival;
    fs.renameSync = (from, to) => {
      if (from === lock && !rival) {
        rival = run('take-or-wait', plugin, process.env.DATA_DIR);
      }
      return real.renameSync(from, to);
    };
    await operate();
    assert.ok(rival, 'fixture: the stale lock must have been renamed aside');
    assert.equal(rival.status, WAITED, `the rival must wait, not break the lock as well: ${rival.stderr}`);
    return;
  }

  if (scenario === 'take-or-wait') {
    globalThis.setTimeout = () => process.exit(WAITED);
    await operate();
    return;
  }

  if (scenario === 'release-after-broken') {
    // Our lock is broken while we run. As we release and find it gone, second takes the name.
    let gone;
    await withCredsLock(() => {
      real.unlinkSync(lock);
      gone = onceAfter('readFileSync', absent, () => otherTakesLock('second'));
    });
    assert.ok(gone(), 'fixture: the release must have looked for its lock');
    assert.equal(JSON.parse(real.readFileSync(lock, 'utf8')).token, 'second', "the successor's lock must survive");
    return;
  }

  if (scenario === 'crash-at') {
    // SIGKILL immediately before the Nth filesystem mutation of taking a stale lock.
    let count = 0;
    for (const name of [
      'openSync',
      'writeFileSync',
      'fsyncSync',
      'renameSync',
      'linkSync',
      'unlinkSync',
      'chmodSync',
    ]) {
      fs[name] = (...callArgs) => {
        count += 1;
        if (count === args.step) {
          process.kill(process.pid, 'SIGKILL');
        }
        return real[name](...callArgs);
      };
    }
    await operate();
    process.stdout.write(String(count));
    return;
  }

  if (scenario === 'waits-without-blocking') {
    // Another process holds the lock for a while. This one goes on with other work until it is free.
    otherTakesLock('second');
    let turns = 0;
    const ticker = setInterval(() => {
      turns += 1;
      if (turns === 20) {
        otherReleasesLock('second');
      }
    }, 5);
    await operate();
    clearInterval(ticker);
    assert.ok(turns >= 20, `the event loop turned ${turns} time(s) during the wait`);
    return;
  }

  if (scenario === 'many-waiters') {
    // Many calls in one process, first waiting for another process and then all at once with the lock
    // free. None may take the lock of another for one that its own process left behind.
    let broken = 0;
    fs.renameSync = (from, to) => {
      broken += from === lock ? 1 : 0;
      return real.renameSync(from, to);
    };
    const order = [];
    const callMany = () =>
      Array.from({ length: 50 }, () =>
        withCredsLock(() => {
          assert.equal(JSON.parse(real.readFileSync(lock, 'utf8')).pid, process.pid, 'the lock is ours');
          assert.deepEqual([...held], [], 'the operation ran while another process held the lock');
          order.push(order.length);
        }),
      );
    otherTakesLock('second');
    const waiting = callMany();
    setTimeout(() => otherReleasesLock('second'), 50);
    await Promise.all(waiting);
    await Promise.all(callMany());
    assert.equal(order.length, 100);
    assert.equal(broken, 0, 'a live lock was broken');
    return;
  }

  if (scenario === 'refuses-a-promise') {
    await assert.rejects(
      withCredsLock(async () => undefined),
      /must not be asynchronous/,
    );
    assert.equal(real.existsSync(lock), false, 'the lock is released all the same');
    return;
  }

  throw new Error(`unknown scenario ${scenario}`);
}

function run(scenario, plugin, dir, args = {}) {
  const env = { ...process.env, DATA_DIR: dir };
  delete env.MCP_CREDS_KEY;
  return spawnSync(process.execPath, [__filename, scenario, plugin, JSON.stringify(args)], {
    env,
    encoding: 'utf8',
    timeout: 60_000,
  });
}

// ---------------------------------------------------------------------------------------------
// The suite.
// ---------------------------------------------------------------------------------------------

function main() {
  let failures = 0;
  function check(label, fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-creds-lock-'));
    try {
      fn(dir);
      console.log(`  ok ${label}`);
    } catch (error) {
      failures += 1;
      console.error(`  FAIL ${label}: ${error.stack || error.message}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  function mustSucceed(result, what) {
    assert.equal(result.status, 0, `${what} failed (signal ${result.signal}): ${result.stderr}`);
  }
  const lockFiles = (dir) => fs.readdirSync(dir).filter((entry) => entry.startsWith(LOCK_NAME));

  const { pid: deadPid } = spawnSync(process.execPath, ['-e', '']);

  for (const plugin of PLUGINS) {
    console.log(`${plugin}:`);

    check('a lock released before it is judged is not stale, and its successor keeps the lock', (dir) => {
      mustSucceed(run('released-before-judged', plugin, dir), 'released-before-judged');
      assert.deepEqual(lockFiles(dir), []);
    });

    check('a stale lock another process broke first is not broken again', (dir) => {
      mustSucceed(
        run('broken-after-judged', plugin, dir, { content: record('crashed', deadPid) }),
        'broken-after-judged',
      );
      assert.deepEqual(lockFiles(dir), []);
    });

    check('nor is one that held no readable record', (dir) => {
      mustSucceed(run('broken-after-judged', plugin, dir, { content: '', aged: true }), 'broken-after-judged');
      assert.deepEqual(lockFiles(dir), []);
    });

    check('two processes cannot both be breaking one stale lock', (dir) => {
      mustSucceed(run('break-is-exclusive', plugin, dir, { deadPid }), 'break-is-exclusive');
      assert.deepEqual(lockFiles(dir), []);
    });

    check("a holder whose lock was broken leaves its successor's lock alone", (dir) => {
      mustSucceed(run('release-after-broken', plugin, dir), 'release-after-broken');
    });

    check('a lock file with no readable record is broken once it is old', (dir) => {
      writeAged(path.join(dir, LOCK_NAME), '', 60_000);
      mustSucceed(run('crash-at', plugin, dir), 'taking an old, empty lock');
      assert.deepEqual(lockFiles(dir), []);
    });

    check('a lock dated in the future is broken once its file is old, whoever is said to hold it', (dir) => {
      const future = { takenAt: Date.now() + 24 * 60 * 60 * 1000 };
      for (const more of [{ hostname: 'another-host.example.com' }, {}]) {
        // An old file, and one that is itself dated ahead.
        for (const age of [60_000, -24 * 60 * 60 * 1000]) {
          writeAged(path.join(dir, LOCK_NAME), record('future', process.pid, { ...future, ...more }), age);
          mustSucceed(run('take-or-wait', plugin, dir), `taking a lock dated in the future (${age})`);
          assert.deepEqual(lockFiles(dir), []);
        }
      }
    });

    check('but not while its file is new, nor when it is ahead by no more than clocks differ', (dir) => {
      const other = { hostname: 'another-host.example.com' };
      const lock = path.join(dir, LOCK_NAME);
      fs.writeFileSync(lock, record('ahead', 1, { ...other, takenAt: Date.now() + 24 * 60 * 60 * 1000 }));
      assert.equal(run('take-or-wait', plugin, dir).status, WAITED, 'a new lock with a wrong date is waited for');
      writeAged(lock, record('skewed', 1, { ...other, takenAt: Date.now() + 4000 }), 60_000);
      assert.equal(run('take-or-wait', plugin, dir).status, WAITED, 'a lock a few seconds ahead is waited for');
    });

    check('the wait for another process does not block this one', (dir) => {
      mustSucceed(run('waits-without-blocking', plugin, dir), 'waits-without-blocking');
      assert.deepEqual(lockFiles(dir), []);
    });

    check('calls of one process that wait together run one after another', (dir) => {
      mustSucceed(run('many-waiters', plugin, dir), 'many-waiters');
      assert.deepEqual(lockFiles(dir), []);
    });

    check('an operation that would outlive the lock is refused', (dir) => {
      mustSucceed(run('refuses-a-promise', plugin, dir), 'refuses-a-promise');
    });

    check('a crash at any step of breaking a stale lock leaves one the next process can take', (dir) => {
      const lock = path.join(dir, LOCK_NAME);
      fs.writeFileSync(lock, record('crashed', deadPid));
      const counted = run('crash-at', plugin, dir);
      mustSucceed(counted, 'counting the steps');
      const total = Number(counted.stdout);
      assert.ok(total > 10, `fixture: breaking a stale lock takes several steps (counted ${total})`);

      for (let step = 1; step <= total; step += 1) {
        fs.writeFileSync(lock, record('crashed', deadPid));
        const crashed = run('crash-at', plugin, dir, { step });
        assert.equal(crashed.signal, 'SIGKILL', `step ${step}: the breaker must die: ${crashed.stderr}`);
        mustSucceed(run('crash-at', plugin, dir), `step ${step}/${total}: the next process`);

        // What is left is litter that no lock depends on, and it goes once it is old.
        const left = lockFiles(dir);
        assert.ok(!left.includes(LOCK_NAME), `step ${step}/${total}: the lock is released`);
        const old = new Date(Date.now() - 60_000);
        left.forEach((entry) => fs.utimesSync(path.join(dir, entry), old, old));
        mustSucceed(run('crash-at', plugin, dir), `step ${step}/${total}: the process after that`);
        assert.deepEqual(lockFiles(dir), [], `step ${step}/${total}: nothing outlives the clean-up`);
      }
    });
  }

  if (failures) {
    console.error(`\n${failures} credential lock check(s) failed`);
    process.exit(1);
  }
  console.log('\nPASS test_credentials_lock_race');
}

if (process.argv[2]) {
  child(process.argv[2], process.argv[3], process.argv[4] ? JSON.parse(process.argv[4]) : {}).catch((error) => {
    console.error(error);
    process.exit(1);
  });
} else {
  main();
}
