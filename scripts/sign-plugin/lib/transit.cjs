'use strict';

/** The transit engine of HashiCorp Vault and of OpenBao. The two command lines take the same arguments. */
function transitProvider({ name, title, command }) {
  return {
    apiVersion: 1,
    name,
    title,
    key: "the transit key's name",
    options: { mount: { type: 'string', help: 'where the engine is mounted (transit)' } },
    create(host) {
      const key = host.option('key', /^[\w.-]+$/, 'plugin-signing');
      const mount = host.options.mount
        ? host.option('mount', /^\w[\w./-]*$/, 'transit').replace(/\/+$/, '')
        : 'transit';
      const tool = { install: `the ${title} command-line tool` };
      let version;
      return {
        publicKey() {
          const { data } = host.runJson(command, ['read', '-format=json', `${mount}/keys/${key}`], tool);
          version = data?.latest_version;
          const value = String(data?.keys?.[version]?.public_key ?? '');
          if (!value) host.refuse(`${title} has no public key for "${key}". Is it a signing key?`);
          if (value.includes('-----BEGIN')) return Buffer.from(value);
          // Ed25519 comes back as the bare 32 bytes. This is the fixed header of the standard form.
          return Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(value, 'base64')]);
        },
        sign(payload, publicKey) {
          const args = ['write', '-format=json', `${mount}/sign/${key}`, `input=${payload.toString('base64')}`];
          if (version) args.push(`key_version=${version}`);
          if (publicKey.algorithm !== 'Ed25519') args.push('hash_algorithm=sha2-256');
          // Transit signs with RSA-PSS unless it is told otherwise.
          if (publicKey.algorithm === 'RSA-SHA256') args.push('signature_algorithm=pkcs1v15');
          // "vault:v1:<base64>"
          return String(host.runJson(command, args, tool).data?.signature ?? '')
            .split(':')
            .pop();
        },
      };
    },
  };
}

module.exports = { transitProvider };
