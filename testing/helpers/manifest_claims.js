'use strict';

// A MANIFEST DESCRIPTION THAT MENTIONS ENCRYPTION IS A SECURITY CLAIM, NOT MARKETING COPY.
//
// It is the text an operator reads in the marketplace and registry surfaces while deciding whether
// to trust a plugin with data. memory-cmdb's said "SQLite persistence and AES-256 encryption" for
// as long as it existed. The code retracted that claim — rotateMemoryKey now REFUSES and says
// plainly that nothing is encrypted, and test_memory_cmdb_claims.js pins it with a plaintext canary
// read back off disk — but the manifest kept advertising AES-256, because no test read the manifest.
// The retraction was invisible exactly where the decision to trust gets made.
//
// So this helper exists to let a test compare the two halves that drifted:
//   cryptoClaims(text)     — what the operator-facing text CLAIMS about encryption
//   hasCipherCall(source)  — whether the code actually performs any
//
// DELIBERATELY CLAUSE-SCOPED, NOT WORD-SCOPED. "not encrypted at rest" and "AES-256 encryption"
// both contain the word encryption and mean opposite things, so a bare word match would force the
// honest description to omit the word "encrypted" — and the honest description is the one that most
// needs to use it. A crypto term counts as a CLAIM only when no negator precedes it in the same
// clause; "NOT encrypted at rest" is a disclaimer, "AES-256 encryption" is a claim.
//
// The bias is toward false positives, on purpose. "AES-256 encryption is not used" reads as a claim
// here (the negator trails the term) and would fail a check built on this. That is the safe
// direction: a red test gets reworded, a missed claim ships.

const fs = require('node:fs');
const path = require('node:path');

// Cipher/mode names and the encrypt/decrypt word family. Note \b: "unencrypted" does NOT match,
// which is correct — it is a disclaimer, and NEGATOR below is what recognises it.
const CRYPTO_TERM =
  /\b(?:aes(?:[-\s]?(?:128|192|256))?(?:[-\s](?:gcm|cbc|ctr|ccm))?|encrypt(?:s|ed|ing|ion)?|decrypt(?:s|ed|ing|ion)?|cipher(?:s|ed|text)?)\b/i;

const NEGATOR =
  /\b(?:no|not|never|without|none|neither|nor|lacks?|lacking|refuses?|plaintext|plain[-\s]text|cleartext|clear[-\s]text|un-?encrypted)\b/i;

// Call-shaped, not word-shaped. Plugins that retracted an encryption claim now DISCUSS ciphers at
// length in their comments — memory-cmdb's store.ts says "there is not one cipher call in it" —
// so matching the words would report every retraction as an implementation.
const CIPHER_CALL = /\bcreate(?:Cipher|Decipher)(?:iv)?\s*\(|\bsubtle\s*\.\s*(?:encrypt|decrypt)\s*\(/;

/**
 * Split operator-facing text into clauses. Sentence punctuation plus the colon (which is how a
 * disclaimer is normally attached: "NOT encrypted at rest: values are stored as plaintext JSON")
 * and the spaced dash.
 */
function splitClauses(text) {
  return String(text ?? '')
    .split(/(?:[.;:!?]|\s[–—-]\s)+/)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);
}

/**
 * Classify every clause that mentions encryption as an affirmative claim or a disclaimer.
 *
 * Returns { affirmative: [{clause, term}], negated: [{clause, term, negatedBy}] }. Text with no
 * crypto vocabulary at all yields two empty arrays — most manifests, and not a finding either way.
 */
function cryptoClaims(text) {
  const affirmative = [];
  const negated = [];

  for (const clause of splitClauses(text)) {
    const term = CRYPTO_TERM.exec(clause);
    if (!term) continue;

    const negator = NEGATOR.exec(clause);
    if (negator && negator.index < term.index) {
      negated.push({ clause, term: term[0], negatedBy: negator[0] });
    } else {
      affirmative.push({ clause, term: term[0] });
    }
  }

  return { affirmative, negated };
}

/**
 * Does this source text actually perform encryption?
 *
 * IN-PLUGIN CALLS ONLY. A plugin that delegates crypto to a dependency reads as false here, and
 * that is a known limit rather than an oversight: if one ships, teach this function about it —
 * the fix is never to drop the assertion that uses it, because then nothing checks the claim again.
 */
function hasCipherCall(sourceText) {
  return CIPHER_CALL.test(String(sourceText ?? ''));
}

/**
 * Concatenate every .ts file under <pluginRoot>/src, recursively. Returns '' when there is no src
 * directory; callers that need a plugin to exist should assert that themselves rather than read a
 * silent '' as "no encryption".
 */
function readPluginSourceText(pluginRoot) {
  const srcDir = path.join(pluginRoot, 'src');
  if (!fs.existsSync(srcDir)) return '';

  const chunks = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) chunks.push(fs.readFileSync(full, 'utf8'));
    }
  };
  walk(srcDir);
  return chunks.join('\n');
}

module.exports = {
  CIPHER_CALL,
  CRYPTO_TERM,
  NEGATOR,
  cryptoClaims,
  hasCipherCall,
  readPluginSourceText,
  splitClauses,
};
