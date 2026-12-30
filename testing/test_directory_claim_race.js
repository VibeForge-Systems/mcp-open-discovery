'use strict';

// A process that finds a stale claim on a plugin directory must never remove a claim another process
// has just taken in its place, because the name is then free for a third and two of them work in one
// directory at once.
//
// HOW IT IS PROVED. No timing. The real built module runs with fs hooks that place the other
// processes' file operations at the exact point between two of its own calls. Every ordering runs
// with hard links and on a filesystem that refuses them. Crashes are real: a child process is killed
// before each of its file operations in turn.
//
//   node test_directory_claim_race.js                        the suite
//   node test_directory_claim_race.js crash <root> <links> <step>   one child process of it

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MODULE = path.join(__dirname, '..', 'dist-ts/src/plugins/directory-claims.js');
const NAME = 'probe@1.0.0';
const HOOKED = ['readFile', 'writeFile', 'stat', 'link', 'open', 'rename', 'rm'];
const real = Object.fromEntries(HOOKED.map((name) => [name, fsp[name]]));

/** A separate instance of the module holds its own claims, as another process does. */
function loadClaims() {
  delete require.cache[require.resolve(MODULE)];
  return require(MODULE);
}

const record = (token, pid) =>
  JSON.stringify({ token, pid, hostname: os.hostname(), operation: token, takenAt: new Date().toISOString() });

function refuseLinks() {
  fsp.link = async () => {
    throw Object.assign(new Error('hard links are not supported here'), { code: 'EPERM' });
  };
}

async function crashChild(root, links, step) {
  if (links === 'no-links') {
    refuseLinks();
  }
  let count = 0;
  for (const name of ['writeFile', 'link', 'open', 'rename', 'rm']) {
    const inner = fsp[name];
    fsp[name] = async (...args) => {
      count += 1;
      if (count === step) {
        process.kill(process.pid, 'SIGKILL');
      }
      const result = await inner(...args);
      if (name === 'open') {
        // The fallback publish writes through the handle, and can be killed with the file still empty.
        const write = result.writeFile.bind(result);
        result.writeFile = async (...rest) => {
          count += 1;
          if (count === step) {
            process.kill(process.pid, 'SIGKILL');
          }
          return write(...rest);
        };
      }
      return result;
    };
  }
  assert.equal(await loadClaims().acquireDirectoryClaim(root, NAME, 'a process that crashes'), true);
}

/** The other processes, and the hooks that say when they act. */
function stage(root) {
  const file = path.join(root, '.claims', `${NAME}.claim`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const seen = [];

  function takes(name) {
    try {
      fs.writeFileSync(file, record(name, process.pid), { flag: 'wx' });
      seen.push(name);
    } catch (error) {
      assert.equal(error.code, 'EEXIST');
    }
  }
  // Run `fn` once, right after the first call of one of `names` that `when` accepts.
  function onceAfter(names, when, fn) {
    let fired = false;
    for (const name of names) {
      const inner = fsp[name];
      fsp[name] = async (...args) => {
        let result;
        let thrown;
        try {
          result = await inner(...args);
        } catch (error) {
          thrown = error;
        }
        if (!fired && when(args, thrown)) {
          fired = true;
          await fn();
        }
        if (thrown) {
          throw thrown;
        }
        return result;
      };
    }
    return () => fired;
  }
  const onClaim = (args) => args[0] === file;
  // As soon as a live claim is moved aside or deleted its name is free, and a third process takes it.
  const thirdIsWaiting = () => onceAfter(['rename', 'rm'], onClaim, () => takes('third'));
  const holder = () => JSON.parse(fs.readFileSync(file, 'utf8')).token;
  return { file, seen, takes, onceAfter, onClaim, thirdIsWaiting, holder };
}

const ORDERINGS = {
  async 'a claim released before it is judged is not broken'(root) {
    const s = stage(root);
    fs.writeFileSync(s.file, record('first', process.pid));
    s.onceAfter(
      ['link', 'open'],
      (args, thrown) => args.includes(s.file) && thrown?.code === 'EEXIST',
      () => fs.unlinkSync(s.file),
    );
    const judged = s.onceAfter(
      ['stat'],
      (args, thrown) => s.onClaim(args) && thrown?.code === 'ENOENT',
      () => s.takes('second'),
    );
    s.thirdIsWaiting();
    assert.equal(await loadClaims().acquireDirectoryClaim(root, NAME, 'ours'), false);
    assert.ok(judged(), 'fixture: the absent claim must have been examined');
    assert.deepEqual(s.seen, ['second'], 'no third process may get the name while the second holds it');
    assert.equal(s.holder(), 'second');
  },

  async 'a name that is released while it is judged can still be taken'(root) {
    const s = stage(root);
    fs.writeFileSync(s.file, record('first', process.pid));
    s.onceAfter(
      ['link', 'open'],
      (args, thrown) => args.includes(s.file) && thrown?.code === 'EEXIST',
      () => fs.unlinkSync(s.file),
    );
    assert.equal(await loadClaims().acquireDirectoryClaim(root, NAME, 'ours'), true);
  },

  async 'a stale claim that was replaced after it was judged is not broken'(root, { deadPid }) {
    const s = stage(root);
    fs.writeFileSync(s.file, record('crashed', deadPid));
    s.onceAfter(['readFile'], s.onClaim, () => {
      fs.unlinkSync(s.file);
      s.takes('second');
    });
    s.thirdIsWaiting();
    // The replacement can reach us before or after the age check, so judge the outcome alone.
    assert.equal(await loadClaims().acquireDirectoryClaim(root, NAME, 'ours'), false);
    assert.deepEqual(s.seen, ['second'], 'no third process may get the name while the second holds it');
    assert.equal(s.holder(), 'second');
  },

  async 'an unreadable claim that was replaced after it was judged is not broken'(root) {
    const s = stage(root);
    fs.writeFileSync(s.file, '');
    const old = new Date(Date.now() - 2 * 60_000);
    fs.utimesSync(s.file, old, old);
    s.onceAfter(['stat'], s.onClaim, () => {
      fs.unlinkSync(s.file);
      s.takes('second');
    });
    s.thirdIsWaiting();
    assert.equal(await loadClaims().acquireDirectoryClaim(root, NAME, 'ours'), false);
    assert.deepEqual(s.seen, ['second'], 'no third process may get the name while the second holds it');
    assert.equal(s.holder(), 'second');
  },

  async 'only one process breaks a stale claim'(root, { deadPid }) {
    const s = stage(root);
    fs.writeFileSync(s.file, record('crashed', deadPid));
    const rename = fsp.rename;
    let rival;
    fsp.rename = async (from, to) => {
      if (from === s.file && rival === undefined) {
        rival = null;
        rival = await loadClaims().acquireDirectoryClaim(root, NAME, 'rival');
      }
      return rename(from, to);
    };
    const ours = await loadClaims().acquireDirectoryClaim(root, NAME, 'ours');
    assert.deepEqual({ ours, rival }, { ours: true, rival: false });
  },

  async 'a release leaves the claim that replaced a broken one'(root) {
    const s = stage(root);
    const claims = loadClaims();
    assert.equal(await claims.acquireDirectoryClaim(root, NAME, 'ours'), true);
    fs.unlinkSync(s.file);
    const gone = s.onceAfter(
      ['readFile'],
      (args, thrown) => s.onClaim(args) && thrown?.code === 'ENOENT',
      () => s.takes('second'),
    );
    await claims.releaseDirectoryClaim(root, NAME);
    assert.ok(gone(), 'fixture: the release must have looked for its claim');
    assert.equal(s.holder(), 'second');
  },

  async 'pruning leaves a claim taken after the stale one was judged'(root, { deadPid }) {
    const s = stage(root);
    const content = record('crashed', deadPid);
    fs.writeFileSync(s.file, content);
    // The judgement of a dead holder ends with a stat of its claim.
    s.onceAfter(['stat'], s.onClaim, () => {
      fs.unlinkSync(s.file);
      s.takes('second');
    });
    await loadClaims().pruneOrphanedClaims(root, new Set());
    assert.deepEqual(s.seen, ['second'], 'fixture: the stale claim must have been judged');
    assert.equal(s.holder(), 'second');
  },
};

/** Whatever step a breaker dies at, the next process gets the name and no file is left for good. */
async function crashesAreRecovered(root, { deadPid, links }) {
  const claims = loadClaims();
  let step = 1;
  for (; ; step += 1) {
    const dir = path.join(root, String(step));
    const claimsDir = path.join(dir, '.claims');
    fs.mkdirSync(claimsDir, { recursive: true });
    fs.writeFileSync(path.join(claimsDir, `${NAME}.claim`), record('crashed', deadPid));
    const child = spawnSync(process.execPath, [__filename, 'crash', dir, links, String(step)], { encoding: 'utf8' });
    if (child.status === 0) {
      break;
    }
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    const age = (ms) => {
      const then = new Date(Date.now() - ms);
      fs.readdirSync(claimsDir).forEach((entry) => fs.utimesSync(path.join(claimsDir, entry), then, then));
    };
    if (links === 'no-links') {
      age(2 * 60_000); // an empty file is honoured for a minute
    }
    assert.equal(await claims.acquireDirectoryClaim(dir, NAME, 'the next process'), true, `after step ${step}`);
    await claims.releaseDirectoryClaim(dir, NAME);
    age(16 * 60_000);
    await claims.pruneOrphanedClaims(dir, new Set());
    assert.deepEqual(fs.readdirSync(claimsDir), [], `files left behind after step ${step}`);
  }
  assert.ok(step > 5, `fixture: the child must have been killed inside the break, got ${step} steps`);
}

async function main() {
  const { pid: deadPid } = spawnSync(process.execPath, ['-e', '']);
  let failures = 0;
  for (const links of ['links', 'no-links']) {
    const cases = { ...ORDERINGS, 'a breaker that crashes at any step blocks nobody': crashesAreRecovered };
    for (const [label, run] of Object.entries(cases)) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-claim-race-'));
      if (links === 'no-links') {
        refuseLinks();
      }
      try {
        await run(root, { deadPid, links });
        console.log(`  ok ${label} (${links})`);
      } catch (error) {
        failures += 1;
        console.error(`  FAIL ${label} (${links}): ${error.message}`);
      } finally {
        Object.assign(fsp, real);
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
  if (failures > 0) {
    throw new Error(`${failures} case(s) failed`);
  }
  console.log('PASS test_directory_claim_race');
}

const [mode, root, links, step] = process.argv.slice(2);
(mode === 'crash' ? crashChild(root, links, Number(step)) : main()).catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
