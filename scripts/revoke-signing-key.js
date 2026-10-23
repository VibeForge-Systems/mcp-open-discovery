#!/usr/bin/env node
'use strict';

/**
 * Withdraw trust from a signing key.
 *
 *   node scripts/revoke-signing-key.js <key-id> "<reason>"
 *
 * Until this existed there was no way to stop trusting a key short of editing SQLite by hand.
 * verifySignatures has always skipped a key with is_active = 0 — the enforcement was there — but
 * nothing ever wrote that column, so every key an operator added was permanent.
 *
 * WHAT THIS DOES NOT DO, deliberately: it does not uninstall or deactivate plugins that were
 * installed while the key was trusted. Revocation changes what will verify from now on; it makes no
 * claim about what already happened. If a key leaked, the plugins it signed need their own
 * assessment — `mcp_od_registry_list_plugins` and the audit log are where that starts. Silently
 * tearing down running plugins from a key-management command would be a worse surprise than
 * leaving the decision explicit.
 *
 * Run it against the same DATA_DIR / PLUGIN_DB_PATH the server uses, or it will revoke a key in a
 * database nothing reads.
 */

const os = require('node:os');
const path = require('node:path');

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error('usage: node scripts/revoke-signing-key.js <key-id> "<reason>"');
  console.error('');
  console.error('  key-id   the id shown by mcp_od_registry_list_plugins / the trust store');
  console.error('  reason   stored trimmed in revoke_reason, at most 1024 characters and no control');
  console.error('           characters; write it for whoever reads it next');
  console.error('');
  console.error('Uses DATA_DIR / PLUGIN_DB_PATH from the environment — point them at the');
  console.error("server's database, not a scratch one.");
  process.exit(2);
}

const [keyId, reason] = process.argv.slice(2);
if (!keyId) usage('no key id given');
if (!reason || !reason.trim())
  usage('a reason is required — an unexplained revocation is a mystery to the next operator');

let db;
try {
  db = require(path.join(__dirname, '..', 'dist-ts', 'src', 'plugins', 'db', 'plugin-db'));
} catch (error) {
  console.error('Could not load the plugin database module. Run `npm run build` first.');
  console.error(error.message);
  process.exit(1);
}

// Stored values are printed through JSON.stringify: a reason written before the bounds existed can
// still carry an escape sequence, and this output lands in an operator's terminal.
const before = db.getTrustedKeyRecord(keyId);
if (!before) {
  console.error(`No trusted key with id ${JSON.stringify(keyId)}. Nothing was changed.`);
  process.exit(1);
}
if (!before.is_active) {
  console.error(
    `Key ${JSON.stringify(keyId)} was already revoked at ${before.revoked_at} by ${JSON.stringify(before.revoked_by ?? null)}: ` +
      JSON.stringify(before.revoke_reason),
  );
  console.error('Nothing was changed — the original reason is kept.');
  process.exit(1);
}

// The reason's bounds live in the database module, shared with the MCP tool, so a reason one path
// refuses the other cannot store. Checked first so a refusal reads as one, not as a database error.
try {
  db.normalizeRevokeReason(reason);
} catch (error) {
  usage(error.message);
}

// Recorded as revoked_by. The OS account is what this path can vouch for: whoever ran it had a
// shell on the host, which is the whole basis of trusting the out-of-band route.
function hostActor() {
  try {
    return `host-script:${os.userInfo().username}`;
  } catch {
    // userInfo throws for a uid with no passwd entry (some containers).
    return `host-script:uid-${typeof process.getuid === 'function' ? process.getuid() : 'unknown'}`;
  }
}

const changed = db.revokeTrustedKey(keyId, reason, hostActor());
if (!changed) {
  console.error(`Revocation of "${keyId}" reported no change. Nothing was written.`);
  process.exit(1);
}

const after = db.getTrustedKeyRecord(keyId);
console.log(`Revoked ${JSON.stringify(after.id)}.`);
console.log(`  key type : ${after.key_type}`);
console.log(`  algorithm: ${after.algorithm}`);
console.log(`  revoked  : ${after.revoked_at}`);
console.log(`  reason   : ${JSON.stringify(after.revoke_reason)}`);
console.log(`  by       : ${JSON.stringify(after.revoked_by)}`);
console.log('');
console.log('Signatures naming this key id no longer verify. If the same public key is trusted under');
console.log('another id, signatures naming that id still do — revoke each id it is held under.');
console.log('Plugins already installed under it are untouched and still running — assess them');
console.log('separately.');
