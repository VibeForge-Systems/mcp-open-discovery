'use strict';

/**
 * Any signer there is no provider for: a central signing service, Cosign, a machine that is offline. The
 * first run writes the exact text to sign. The second takes the signature you made and has it checked.
 */

const fs = require('node:fs');

module.exports = {
  apiVersion: 1,
  name: 'external',
  title: 'Any other signer, in two runs',
  key: null,
  options: {
    'payload-out': { type: 'string', help: 'first run: write the exact text to sign to this file' },
    signature: { type: 'string', help: 'second run: the signature you made (raw or base64)' },
  },
  create(host) {
    const { signature, 'payload-out': target } = host.options;
    return {
      publicKey: () => host.refuse('This provider needs --public-key, the public half of the key you sign with.'),
      sign(payload, publicKey) {
        if (signature) return fs.readFileSync(signature);
        if (!target) host.refuse('Give --payload-out FILE to write the text to sign, or --signature FILE to use one.');
        host.writeNew(target, payload);
        host.note(
          `Wrote the text to sign to ${target}. Sign that file's exact bytes with ${publicKey.algorithm}, then run\n` +
            'the same command again with --signature FILE in place of --payload-out.',
        );
        return null;
      },
    };
  },
};
