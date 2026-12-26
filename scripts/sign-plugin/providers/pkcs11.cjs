'use strict';

/** A hardware security module, or a signing service that supplies a PKCS#11 driver, through OpenSC. */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MECHANISMS = { Ed25519: 'EDDSA', 'RSA-SHA256': 'SHA256-RSA-PKCS', 'ECDSA-P256-SHA256': 'ECDSA' };

module.exports = {
  apiVersion: 1,
  name: 'pkcs11',
  title: 'PKCS#11 (HSMs and signing services)',
  key: 'the key\'s id in hexadecimal, as "pkcs11-tool --module DRIVER --list-objects" shows it',
  options: {
    module: { type: 'string', help: "the full path of your vendor's PKCS#11 driver (required)" },
    'token-label': { type: 'string', help: 'which token to use, when there is more than one' },
    'pin-env': { type: 'string', help: 'the environment variable holding the PIN, instead of being asked' },
  },
  create(host) {
    const { options } = host;
    if (!options.module) host.refuse('--module is required: the full path of the PKCS#11 driver your vendor supplies.');
    const common = ['--module', path.resolve(options.module)];
    if (options['token-label']) {
      common.push('--token-label', host.option('token-label', /^[^\p{Cc}]+$/u, 'my-token'));
    }
    // Only the id will do. pkcs11-tool ignores --label when it signs and takes the first private key it
    // finds (seen with OpenSC 0.25).
    common.push('--id', host.option('key', /^(?:[0-9A-Fa-f]{2})+$/, '01'));
    const tool = { install: 'OpenSC, which provides pkcs11-tool' };
    return {
      publicKey() {
        const args = [...common, '--read-object', '--type', 'pubkey', '--output-file', 'public.key'];
        host.run('pkcs11-tool', args, tool);
        return fs.readFileSync(path.join(host.cwd, 'public.key'));
      },
      sign(payload, publicKey) {
        // ECDSA on its own signs a digest, and every driver has it. Not all of them hash the text too.
        const digestFirst = publicKey.algorithm === 'ECDSA-P256-SHA256';
        const input = digestFirst ? crypto.createHash('sha256').update(payload).digest() : payload;
        fs.writeFileSync(path.join(host.cwd, 'payload.bin'), input);
        const args = [...common, '--login', '--sign', '--mechanism', MECHANISMS[publicKey.algorithm]];
        args.push('--input-file', 'payload.bin', '--output-file', 'signature.bin');
        // Other programs can read a command line, so the PIN is never put on one.
        if (options['pin-env']) {
          const variable = host.option('pin-env', /^[A-Za-z_][A-Za-z0-9_]*$/, 'HSM_PIN');
          if (!process.env[variable]) host.refuse(`The environment variable ${variable} is not set, or is empty.`);
          args.push('--pin', `env:${variable}`);
        } else {
          host.note('Enter the token PIN when asked.');
        }
        host.run('pkcs11-tool', args, tool);
        return fs.readFileSync(path.join(host.cwd, 'signature.bin'));
      },
    };
  },
};
