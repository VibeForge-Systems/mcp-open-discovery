'use strict';

/**
 * A private key in a file. Only an encrypted one is accepted: a bare key on disk is one copied file away
 * from being someone else's key.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');

module.exports = {
  apiVersion: 1,
  name: 'file',
  title: 'A passphrase-protected key file',
  key: 'the private key file (PEM)',
  options: {
    'passphrase-stdin': { type: 'boolean', help: 'read the passphrase from standard input instead of asking' },
  },
  create(host) {
    const { key: file } = host.options;
    if (!file) host.refuse('--key is required: the passphrase-protected private key file.');
    const pem = fs.readFileSync(file, 'utf8');
    if (!needsPassphrase(pem)) {
      host.refuse(`${file} is not a passphrase-protected private key. The guide shows how to make one.`);
    }
    let key;
    const unlock = () => {
      if (key) return key;
      const fromStdin = host.options['passphrase-stdin'];
      const passphrase = fromStdin ? fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '') : askHidden(host);
      try {
        key = crypto.createPrivateKey({ key: pem, passphrase });
      } catch {
        host.refuse('The key file could not be opened. Check the passphrase.');
      }
      return key;
    };
    return {
      publicKey: () => crypto.createPublicKey(unlock()),
      sign: (payload, publicKey) => crypto.sign(publicKey.algorithm === 'Ed25519' ? null : 'sha256', payload, unlock()),
    };
  },
};

/** Marked as encrypted, and really so: a bare key with those words in a comment still opens without one. */
function needsPassphrase(pem) {
  if (!/BEGIN ENCRYPTED PRIVATE KEY|Proc-Type: 4,ENCRYPTED/.test(pem)) return false;
  try {
    crypto.createPrivateKey(pem);
    return false;
  } catch {
    return true;
  }
}

/** Read a line from the terminal without showing it. */
function askHidden(host) {
  if (!process.stdin.isTTY) host.refuse('There is no terminal to ask for the passphrase on. Use --passphrase-stdin.');
  process.stderr.write('Passphrase: ');
  process.stdin.setRawMode(true);
  const typed = [];
  const byte = Buffer.alloc(1);
  try {
    for (;;) {
      let count;
      try {
        count = fs.readSync(0, byte, 0, 1, null);
      } catch (error) {
        if (error.code === 'EAGAIN') {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          continue;
        }
        throw error;
      }
      if (count === 0 || byte[0] === 0x0d || byte[0] === 0x0a) break;
      if (byte[0] === 0x03) host.refuse('Cancelled.');
      if (byte[0] === 0x7f || byte[0] === 0x08) {
        // Drop one whole character: its continuation bytes, then its first byte.
        while (typed.length > 0 && (typed[typed.length - 1] & 0xc0) === 0x80) typed.pop();
        typed.pop();
      } else {
        typed.push(byte[0]);
      }
    }
  } finally {
    process.stdin.setRawMode(false);
    process.stderr.write('\n');
  }
  return Buffer.from(typed).toString('utf8');
}
