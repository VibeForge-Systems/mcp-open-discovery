'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** No part may start with "-": each becomes an argument of its own. */
const KEY =
  /^projects\/([a-z0-9][a-z0-9.:-]*)\/locations\/([a-z0-9][a-z0-9-]*)\/keyRings\/(\w[\w-]*)\/cryptoKeys\/(\w[\w-]*)\/cryptoKeyVersions\/(\d+)$/;
const KEY_EXAMPLE = 'projects/PROJECT/locations/LOCATION/keyRings/RING/cryptoKeys/KEY/cryptoKeyVersions/1';

module.exports = {
  apiVersion: 1,
  name: 'gcp',
  title: 'Google Cloud KMS',
  key: `the key version's full name, ${KEY_EXAMPLE}`,
  options: {},
  create(host) {
    const [, project, location, keyring, key, version] = KEY.exec(host.option('key', KEY, KEY_EXAMPLE));
    const common = ['--project', project, '--location', location, '--keyring', keyring, '--key', key];
    const tool = { install: 'the Google Cloud CLI', windowsShim: true };
    return {
      publicKey() {
        const args = ['kms', 'keys', 'versions', 'get-public-key', version, ...common, '--output-file', 'public.pem'];
        host.run('gcloud', args, tool);
        return fs.readFileSync(path.join(host.cwd, 'public.pem'));
      },
      sign(payload, publicKey) {
        fs.writeFileSync(path.join(host.cwd, 'payload.bin'), payload);
        const args = ['kms', 'asymmetric-sign', '--version', version, ...common];
        args.push('--input-file', 'payload.bin', '--signature-file', 'signature.bin');
        // Without a digest algorithm gcloud sends the text itself, which is what an Ed25519 key signs.
        if (publicKey.algorithm !== 'Ed25519') args.push('--digest-algorithm', 'sha256');
        host.run('gcloud', args, tool);
        return fs.readFileSync(path.join(host.cwd, 'signature.bin'));
      },
    };
  },
};
