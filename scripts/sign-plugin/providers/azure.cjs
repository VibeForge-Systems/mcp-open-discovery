'use strict';

/**
 * Through `az rest`, which prints the service's own answer. `az rest` sends your access token to the
 * address it is given, so that address has to be on one of Azure's own vault domains.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const KEY =
  /^https:\/\/[A-Za-z0-9-]+\.((?:vault|managedhsm)\.(?:azure\.net|azure\.cn|usgovcloudapi\.net))\/keys\/[A-Za-z0-9-]+\/[0-9a-f]{32}$/;
const KEY_EXAMPLE = 'https://VAULT.vault.azure.net/keys/KEY/VERSION';

module.exports = {
  apiVersion: 1,
  name: 'azure',
  title: 'Azure Key Vault',
  key: `the key identifier, version included, ${KEY_EXAMPLE}`,
  options: {},
  create(host) {
    const url = host.option('key', KEY, KEY_EXAMPLE);
    const resource = `https://${KEY.exec(url)[1]}`;
    const rest = (method, address, ...more) => {
      const args = ['rest', '--method', method, '--url', `${address}?api-version=7.4`, '--resource', resource, ...more];
      return host.runJson('az', args, { install: 'the Azure CLI', windowsShim: true });
    };
    return {
      publicKey() {
        const jwk = rest('get', url).key ?? {};
        // A key held in an HSM is "RSA-HSM" or "EC-HSM" here. Its public half is the same.
        return crypto.createPublicKey({ key: { ...jwk, kty: String(jwk.kty).replace(/-HSM$/, '') }, format: 'jwk' });
      },
      sign(payload, publicKey) {
        const alg = { 'RSA-SHA256': 'RS256', 'ECDSA-P256-SHA256': 'ES256' }[publicKey.algorithm];
        if (!alg) host.refuse('Azure Key Vault has no Ed25519 signing. Use an RSA 3072 or a P-256 key.');
        const value = crypto.createHash('sha256').update(payload).digest('base64url');
        fs.writeFileSync(path.join(host.cwd, 'request.json'), JSON.stringify({ alg, value }));
        return String(rest('post', `${url}/sign`, '--body', '@request.json').value ?? '');
      },
    };
  },
};
