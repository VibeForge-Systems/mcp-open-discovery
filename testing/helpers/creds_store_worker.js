'use strict';

// Child-process worker for testing/test_credentials_store_durability.js.
//
//   node creds_store_worker.js <mode> [json-args]
//
// DATA_DIR comes from the environment and is read by the plugin at module load, which is why every
// scenario runs in its own process. Modes:
//
//   seed      add the fixture credentials; with bound, plant one value of an early version as well and
//             migrate the store
//   op        run one store operation (rotate | update | add), optionally crashing:
//               crashAt: N     SIGKILL this process immediately BEFORE the Nth filesystem mutation
//               tornAt:  N     at the Nth mutation, if it is a data write, write half the bytes,
//                              then SIGKILL (a torn write)
//             and print {"mutations": count} when it completes
//   updates   repeat updateCredential on the given fields, after waiting for a start file
//   view      print every credential, revealed, as read by the credentials plugin; and before that,
//             as read by the proxmox plugin's vendored crypto, which takes no lock and finalises
//             nothing, so it proves a READER resolves the right key mid-rotation on its own
//
// SIGKILL, not exit: no finally block, no exit handler, no flush. It is the closest a test can get to
// pulling the power, and it leaves the lock file behind the way a real crash does.

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const CREDENTIALS_STORE = path.join(ROOT, 'plugins', 'src', 'credentials', 'dist', 'store.js');
const PROXMOX_CRYPTO = path.join(ROOT, 'plugins', 'src', 'proxmox', 'dist', 'creds-crypto.js');

const MUTATORS = [
  'openSync',
  'writeFileSync',
  'writeSync',
  'fsyncSync',
  'renameSync',
  'linkSync',
  'unlinkSync',
  'chmodSync',
  'mkdirSync',
  'appendFileSync',
  'rmSync',
];

function isWriteOpen(flags) {
  return typeof flags === 'string' ? /[wa+]/.test(flags) : typeof flags === 'number' && flags !== fs.constants.O_RDONLY;
}

function armCrash({ crashAt, tornAt, crashAfterRenameTo }) {
  let count = 0;
  for (const name of MUTATORS) {
    const real = fs[name];
    fs[name] = function hooked(...args) {
      if (name === 'renameSync' && crashAfterRenameTo && path.basename(String(args[1])) === crashAfterRenameTo) {
        real.apply(fs, args);
        process.kill(process.pid, 'SIGKILL');
      }
      if (name === 'openSync' && !isWriteOpen(args[1])) {
        return real.apply(fs, args);
      }
      count += 1;
      if (count === crashAt) {
        process.kill(process.pid, 'SIGKILL');
      }
      if (count === tornAt && (name === 'writeFileSync' || name === 'writeSync')) {
        const data = args[1];
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
        real.call(fs, args[0], bytes.subarray(0, Math.floor(bytes.length / 2)));
        process.kill(process.pid, 'SIGKILL');
      }
      return real.apply(fs, args);
    };
  }
  return () => count;
}

function legacyCbc(plain, key) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  return `${iv.toString('base64')}:${cipher.update(plain, 'utf8', 'base64')}${cipher.final('base64')}`;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function main() {
  const mode = process.argv[2];
  const args = process.argv[3] ? JSON.parse(process.argv[3]) : {};

  if (mode === 'seed') {
    const store = require(CREDENTIALS_STORE);
    for (const credential of args.credentials) {
      await store.addCredential(credential);
    }
    if (args.bound) {
      // A value as an early version wrote it, which only the migration reads.
      const dataDir = process.env.DATA_DIR;
      const key = fs.readFileSync(path.join(dataDir, 'mcp_creds_key'));
      const file = path.join(dataDir, 'mcp_creds_store.json');
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw[args.legacy.id][args.legacy.field] = legacyCbc(args.legacy.value, key);
      fs.writeFileSync(file, JSON.stringify(raw, null, 2));
      execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'creds-store.js'), 'migrate']);
    } else if (args.legacy) {
      await store.updateCredential({ id: args.legacy.id, [args.legacy.field]: args.legacy.value });
    }
    return;
  }

  if (mode === 'op') {
    const store = require(CREDENTIALS_STORE);
    const mutations = armCrash(args);
    if (args.op === 'rotate') {
      await store.rotateKey();
    } else if (args.op === 'update') {
      await store.updateCredential(args.input);
    } else if (args.op === 'add') {
      await store.addCredential(args.input);
    } else {
      throw new Error(`unknown op ${args.op}`);
    }
    process.stdout.write(JSON.stringify({ mutations: mutations() }));
    return;
  }

  if (mode === 'updates') {
    const store = require(CREDENTIALS_STORE);
    while (!fs.existsSync(args.startFile)) {
      sleep(2);
    }
    for (let round = 0; round < args.rounds; round += 1) {
      for (const { id, field } of args.targets) {
        const value = `${args.worker}-${field}-${round}`;
        // Only the path of the url changes. Another origin would need the secrets in the same call.
        await store.updateCredential({ id, [field]: field === 'url' ? `${args.origin}/${value}` : value });
      }
    }
    return;
  }

  if (mode === 'adds') {
    const store = require(CREDENTIALS_STORE);
    while (!fs.existsSync(args.startFile)) {
      sleep(2);
    }
    await store.addCredential({ id: args.id, type: 'password', password: args.password });
    return;
  }

  if (mode === 'view') {
    // The proxmox view first: it must not depend on the credentials plugin having finalised.
    const proxmox = require(PROXMOX_CRYPTO);
    const stored = proxmox.readCredsStoreFile();
    const proxmoxView = {};
    for (const [id, entry] of Object.entries(stored)) {
      proxmoxView[id] = {};
      for (const field of proxmox.CREDS_SECRET_FIELDS) {
        if (entry[field]) {
          proxmoxView[id][field] = proxmox.openCredsSecret(stored, id, entry, field);
        }
      }
    }

    const store = require(CREDENTIALS_STORE);
    const view = {};
    for (const { id } of (await store.listCredentials()).credentials) {
      view[id] = await store.getCredential(id, true);
    }
    process.stdout.write(JSON.stringify({ proxmoxView, view }));
    return;
  }

  if (mode === 'view-fields') {
    // Field by field, recording a failure instead of stopping at it: for a store that holds a value
    // no key on disk can read, which must cost that value and nothing else.
    const proxmox = require(PROXMOX_CRYPTO);
    const stored = proxmox.readCredsStoreFile();
    const fields = {};
    for (const [id, entry] of Object.entries(stored)) {
      for (const field of proxmox.CREDS_SECRET_FIELDS) {
        if (!entry[field]) {
          continue;
        }
        try {
          fields[`${id}.${field}`] = proxmox.openCredsSecret(stored, id, entry, field);
        } catch {
          fields[`${id}.${field}`] = null;
        }
      }
    }
    // Then a locked operation through the credentials plugin, which finalises the rotation.
    await require(CREDENTIALS_STORE).listCredentials();
    process.stdout.write(JSON.stringify({ fields }));
    return;
  }

  throw new Error(`unknown mode ${mode}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
