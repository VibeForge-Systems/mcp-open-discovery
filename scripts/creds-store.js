#!/usr/bin/env node
'use strict';

/**
 * Look after the credential store. For an operator with a shell on the host; no MCP tool does this.
 *
 *   node scripts/creds-store.js migrate                          bind every record to its contents
 *   node scripts/creds-store.js old-files                        list old key files and backups
 *   node scripts/creds-store.js purge --older-than-days <n> --yes  delete them
 *
 * Run it as the account the server runs as and with the server's environment (DATA_DIR, and
 * MCP_CREDS_KEY where that is set). docs/OPERATIONS.md has the command line for each kind of install.
 *
 * MIGRATE. The credentials and proxmox plugins read the same store with their own copy of the code, and
 * an old copy cannot read the bound format. So the server never changes the format by itself. Update
 * both plugins, then run this once. It takes the store lock, writes a backup, converts everything in
 * memory, reads the result back, and replaces the file in one step. A value it cannot read stops it, and
 * nothing is changed. On a store that is already bound it checks every record and changes nothing.
 *
 * This is also the only code that reads the AES-256-CBC values of early versions. Such a value has no
 * authentication, so what comes out of one is checked for being text and for nothing else.
 *
 * Prints ids, field names and file names. Never a secret, and never a key.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DAY_MS = 24 * 60 * 60 * 1000;

const USAGE = `usage: node scripts/creds-store.js <command>

  migrate                               convert the store so that a change made to it outside the
                                        server is noticed; takes a backup first
  old-files                             list key files that rotations left, and backups
  purge --older-than-days <n> [--yes]   delete those; without --yes, only say which

Uses DATA_DIR and MCP_CREDS_KEY from the environment. Point them at the server's store, and run as
the account the server runs as.`;

class Refusal extends Error {}

function loadStoreModule() {
  if (!process.env.DATA_DIR) {
    throw new Refusal('DATA_DIR is not set. Set it to the data directory of the server.');
  }
  try {
    return require(path.join(__dirname, '..', 'dist-ts', 'plugins', 'src', 'credentials', 'src', 'creds-crypto.js'));
  } catch (error) {
    throw new Refusal(`Could not load the credential store module. Run npm run build first. ${error.message}`);
  }
}

/** A file this writes belongs to whoever runs it, and the server could then not read its own store. */
function assertRunsAsOwner(directory) {
  const uid = process.getuid?.();
  const owner = fs.statSync(directory).uid;
  if (uid !== undefined && uid !== owner) {
    throw new Refusal(`${directory} belongs to uid ${owner}, and this runs as uid ${uid}. Run it as the owner.`);
  }
}

/** Without this a missing key file would be created, and every record reported as damaged. */
function assertKeyIsThere(creds) {
  if (!creds.credsKeyFromEnvironment() && !fs.existsSync(creds.CREDS_KEY_PATH)) {
    throw new Refusal(
      `There is no key: MCP_CREDS_KEY is not set and ${creds.CREDS_KEY_PATH} does not exist. ` +
        `If the server gets MCP_CREDS_KEY from an environment file, run this with the same file.`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// migrate
// ---------------------------------------------------------------------------------------------

/** Read <iv>:<ciphertext>, AES-256-CBC, as early versions wrote it. */
function decryptCbc(value, key) {
  const [iv, ciphertext] = value.split(':');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(iv, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]);
  // A wrong key gets past the padding check once in about 256 values. It rarely gets past this too.
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plain);
}

function isCbc(value) {
  const parts = value.split(':');
  return parts.length === 2 && Buffer.from(parts[0], 'base64').length === 16;
}

function convert(creds, store, key) {
  const bound = creds.newBoundCredsStore();
  const problems = [];
  let values = 0;
  let cbc = 0;
  for (const [id, record] of Object.entries(store)) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      problems.push(`${JSON.stringify(id)} is not a credential record`);
      continue;
    }
    const entry = { ...record };
    delete entry.mac;
    creds.pinNotesMarkers(entry);
    for (const field of creds.CREDS_SECRET_FIELDS) {
      const value = record[field];
      if (value === undefined || value === null || value === '') {
        continue;
      }
      try {
        const legacy = isCbc(String(value));
        const plain = legacy ? decryptCbc(value, key) : creds.decryptWith(String(value), key);
        entry[field] = creds.sealCredsSecret(bound, id, entry, field, plain, key);
        values += 1;
        cbc += legacy ? 1 : 0;
      } catch (error) {
        problems.push(`the ${field} of ${JSON.stringify(id)} cannot be decrypted (${error.message})`);
      }
    }
    creds.sealCredsRecord(bound, id, entry, key);
    bound[id] = entry;
  }
  return { bound, problems, values, cbc };
}

/** What does not verify in a bound store: ids of records, and fields that do not decrypt. */
function faults(creds, store, key) {
  const found = [];
  for (const [id, entry] of Object.entries(store)) {
    try {
      creds.assertCredsRecordIntact(store, id, entry ?? {}, key);
      for (const field of creds.CREDS_SECRET_FIELDS) {
        creds.openCredsSecret(store, id, entry, field, key);
      }
    } catch (error) {
      found.push(`${JSON.stringify(id)}: ${error.message}`);
    }
  }
  return found;
}

function backUp(creds) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = `${creds.CREDS_STORE_PATH}.backup-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
  creds.writeFileAtomicSync(file, fs.readFileSync(creds.CREDS_STORE_PATH));
  return file;
}

function migrate(creds) {
  const store = creds.readCredsStoreFile();
  const count = Object.keys(store).length;
  if (count > 0) {
    assertKeyIsThere(creds);
  }
  const key = creds.getCredsKey();

  if (creds.isBoundCredsStore(store)) {
    const found = faults(creds, store, key);
    if (found.length > 0) {
      throw new Refusal(
        `The store is already migrated, and ${found.length} of ${count} record(s) do not verify:\n  ${found.join('\n  ')}`,
      );
    }
    return [`The store is already migrated. All ${count} record(s) verify. Nothing was changed.`];
  }

  const { bound, problems, values, cbc } = convert(creds, store, key);
  if (problems.length > 0) {
    throw new Refusal(
      `The store was not migrated, and nothing was changed:\n  ${problems.join('\n  ')}\n` +
        `Check that this is the key the server uses. A credential that cannot be read by the server either ` +
        `has to be entered again or removed first.`,
    );
  }
  const found = faults(creds, bound, key);
  if (found.length > 0) {
    throw new Error(`the converted records do not read back: ${found.join('; ')}`);
  }

  const backup = fs.existsSync(creds.CREDS_STORE_PATH) ? backUp(creds) : undefined;
  creds.writeCredsStoreFile(bound);
  creds.appendCredsAudit({
    action: 'migrate',
    id: 'ALL',
    type: 'system',
    actor: 'host-script',
    plugin: 'creds-store',
    count,
  });
  return [
    `Migrated ${count} record(s) with ${values} secret(s), ${cbc} of them from the format of early versions.`,
    ...(backup
      ? [
          `Backup of the store as it was: ${backup}`,
          'To go back, stop the server and put that file in place of the store.',
          creds.credsKeyFromEnvironment()
            ? 'Once every credential works, delete the backup: whoever can put it back undoes the protection.'
            : 'Once every credential works, delete the backup and rotate the key, so that no older copy of the ' +
              'store can be used in place of this one.',
        ]
      : []),
  ];
}

// ---------------------------------------------------------------------------------------------
// old-files and purge
// ---------------------------------------------------------------------------------------------

function listOldFiles(creds) {
  const kinds = [
    [`${path.basename(creds.CREDS_KEY_PATH)}.superseded-`, 'old key'],
    [`${path.basename(creds.CREDS_KEY_NEXT_PATH)}.discarded-`, 'unused key'],
    [`${path.basename(creds.CREDS_STORE_PATH)}.backup-`, 'store backup'],
  ];
  const files = [];
  for (const name of fs.readdirSync(creds.DATA_DIR).sort()) {
    const kind = kinds.find(([prefix]) => name.startsWith(prefix))?.[1];
    const file = path.join(creds.DATA_DIR, name);
    const stats = kind ? fs.lstatSync(file) : undefined;
    if (stats?.isFile()) {
      files.push({ name, file, kind, ageDays: ageOf(name, stats) / DAY_MS, neededBy: [] });
    }
  }
  return files;
}

/**
 * The age of the file, from the time in its name where it has one. An old key is a second name for the
 * key file as it was, so its own time is when that key was made and not when it was replaced.
 */
function ageOf(name, stats) {
  const stamp = Number(/-(\d{13})-[0-9a-f]+$/.exec(name)?.[1]);
  return Math.max(0, Date.now() - (stamp || stats.mtimeMs));
}

/** Which stored secrets only this old key can read. Deleting it would lose them for good. */
function markNeededKeys(creds, files) {
  const keys = files.filter(({ kind }) => kind !== 'store backup');
  if (keys.length === 0) {
    return;
  }
  const store = creds.readCredsStoreFile();
  const current = creds.getCredsKey();
  const reads = (id, entry, field, key) => {
    try {
      return creds.openCredsSecret(store, id, entry, field, key) !== undefined;
    } catch {
      return false;
    }
  };
  for (const [id, entry] of creds.credsEntries(store)) {
    for (const field of creds.CREDS_SECRET_FIELDS) {
      if (!entry[field] || reads(id, entry, field, current)) {
        continue;
      }
      for (const old of keys) {
        const key = fs.readFileSync(old.file);
        if (key.length === 32 && reads(id, entry, field, key)) {
          old.neededBy.push(`${field} of ${JSON.stringify(id)}`);
        }
      }
    }
  }
}

function describe({ name, kind, ageDays, neededBy }) {
  const needed = neededBy.length > 0 ? `; STILL NEEDED by ${neededBy.join(', ')}` : '';
  return `  ${name}  (${kind}, ${Math.floor(ageDays)} day(s) old${needed})`;
}

function oldFiles(creds) {
  const files = listOldFiles(creds);
  if (files.length === 0) {
    return [`There are no old key files or backups in ${creds.DATA_DIR}.`];
  }
  assertKeyIsThere(creds);
  markNeededKeys(creds, files);
  return [`${files.length} file(s) in ${creds.DATA_DIR}:`, ...files.map(describe)];
}

function purge(creds, { olderThanDays, confirmed }) {
  const files = listOldFiles(creds).filter(({ ageDays }) => ageDays >= olderThanDays);
  if (files.length === 0) {
    return [`There is no old key file or backup of ${olderThanDays} day(s) or more in ${creds.DATA_DIR}.`];
  }
  assertKeyIsThere(creds);
  markNeededKeys(creds, files);
  const kept = files.filter(({ neededBy }) => neededBy.length > 0);
  const removable = files.filter(({ neededBy }) => neededBy.length === 0);
  if (confirmed) {
    for (const { file } of removable) {
      fs.unlinkSync(file);
    }
    creds.appendCredsAudit({
      action: 'purge-old-files',
      id: 'ALL',
      type: 'system',
      actor: 'host-script',
      plugin: 'creds-store',
      count: removable.length,
    });
  }
  return [
    `${confirmed ? 'Deleted' : 'Would delete'} ${removable.length} file(s):`,
    ...removable.map(describe),
    ...(kept.length > 0 ? ['Kept, because a stored secret can be read with no other key:', ...kept.map(describe)] : []),
    ...(confirmed ? [] : ['Nothing was deleted. Add --yes to delete them.']),
  ];
}

// ---------------------------------------------------------------------------------------------

function parseArguments([command, ...rest]) {
  if ((command === 'migrate' || command === 'old-files') && rest.length === 0) {
    return { command };
  }
  if (command === 'purge') {
    const confirmed = rest.includes('--yes');
    const [flag, days, ...extra] = rest.filter((argument) => argument !== '--yes');
    if (flag === '--older-than-days' && /^\d{1,5}$/.test(days ?? '') && extra.length === 0) {
      return { command, olderThanDays: Number(days), confirmed };
    }
  }
  return undefined;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (!options) {
    console.error(USAGE);
    return 2;
  }
  try {
    const creds = loadStoreModule();
    if (!fs.existsSync(creds.DATA_DIR)) {
      throw new Refusal(`DATA_DIR is ${creds.DATA_DIR}, which does not exist.`);
    }
    assertRunsAsOwner(creds.DATA_DIR);
    const run = { migrate, 'old-files': oldFiles, purge }[options.command];
    const lines = await creds.withCredsLock(() => run(creds, options));
    console.log(lines.join('\n'));
    return 0;
  } catch (error) {
    console.error(`error: ${error instanceof Refusal ? error.message : error.stack}`);
    return 1;
  }
}

main().then((code) => {
  process.exitCode = code;
});
