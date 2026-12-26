# Signing A Plugin

This page is for whoever publishes a plugin and has to sign it: which keys work, how to sign with the
key service you already use, and how to add one the tool does not know. [Signing A
Bundle](PLUGIN_AUTHORING.md#signing-a-bundle) states what the server checks, and
[What a signature covers](SECURITY_MODEL.md#what-a-signature-covers) what that is worth to an operator.

`scripts/sign-plugin/` is the tool. It needs Node.js 22.15 or later and nothing else: no
`npm install`, no build. Copy the folder to the machine that signs if that is not the one that builds.

## In Short

```bash
# 1. The public key, once, to give to operators with the id you will sign under.
node scripts/sign-plugin/cli.cjs public-key --provider aws --key alias/plugin-signing > acme-2026.pub

# 2. Sign a packaged plugin.
node scripts/sign-plugin/cli.cjs sign my-plugin@1.0.0.zip --provider aws --key alias/plugin-signing \
  --key-id acme-2026 --out my-plugin@1.0.0.signed.zip

# 3. Check it as an operator would.
node scripts/sign-plugin/cli.cjs verify my-plugin@1.0.0.signed.zip --public-key acme-2026.pub
```

Without `--key-id` and `--out` the tool prints the signature as JSON and writes nothing.
`--help` lists every command, provider and option.

## What The Tool Checks

- **What is signed is the package in front of it.** The tool works out `dist.hash` from the files in
  the archive and signs that. It refuses an archive whose manifest declares another value, and it has
  no option to sign a hash somebody sends you.
- **The package can be read in one way only.** A zip can be built so that one program shows you harmless
  code and another unpacks something else. The tool refuses an archive that leaves room for that: one with a
  comment, zip64 records, data that belongs to no file, or two headers that disagree. (`git archive HEAD`
  writes a comment; `git archive HEAD^{tree}` does not.) It does not judge the code. If somebody else built
  the package, build it yourself from the source you read and compare the hashes.
- **Every signature is verified before you see it,** with the check the server makes. A signature by
  another key, with RSA-PSS padding, or over the text plus a line break is refused with that reason.
- **The signed copy is a new file.** Only `mcp-plugin.json` differs from the original. Signatures by
  other keys are kept, and one with the same key id is replaced.
- **The private key is never on a command line.** The cloud and HSM providers never see it at all.

## Which Key

| Key                                 | `algorithm` on the server | Where it is available                                           |
| ----------------------------------- | ------------------------- | --------------------------------------------------------------- |
| Ed25519                             | `Ed25519`                 | AWS KMS, Google Cloud KMS, Vault, OpenBao, key files, some HSMs |
| ECDSA P-256                         | `ECDSA-P256-SHA256`       | all of the providers below                                      |
| RSA, 3072 bits or more, PKCS#1 v1.5 | `RSA-SHA256`              | all of the providers below                                      |

Take Ed25519 where your key service has it. It is also the only kind an operator can put in the trust
store through the environment (`VIBEFORGE_PUBLIC_KEY_PEM`). The other two are added with
`mcp_od_registry_add_signing_key`, which needs `MCP_ALLOW_RUNTIME_TRUST_ANCHOR` on
([Installing A Plugin](PLUGIN_OPERATIONS.md#installing-a-plugin)).

RSA-PSS and other curves are refused, and so is an RSA key whose public exponent is not 65537. The
server also takes RSA keys from 2048 bits; the tool does not sign with one under 3072.

## Providers

The provider runs your vendor's own command-line tool, under the sign-in that tool already has. The
signing tool itself opens no network connection and reads no cloud credentials.

That tool runs in a temporary folder, so give full paths in its settings: `AWS_CONFIG_FILE=aws.cfg` or
a relative `VAULT_CACERT` is not found.

**How far each has been tested.** Vault 1.21, OpenBao 2.5, key files, SoftHSM 2 through OpenSC 0.25,
and Cosign 3.0 signed packages that the server accepted. AWS KMS signed with a real account, with
Ed25519, P-256 and RSA 3072 keys. The Google Cloud and Azure providers are tested against simulated
services, **not yet with a real account**.
No hardware HSM has been tested, and neither has the tool on Windows. A signature that is wrong for
any reason is refused, so the risk with an untested one is that it does not work, not that it
produces a bad package. Reports are welcome either way.

### AWS KMS

Needs the AWS CLI. Create an asymmetric key with the usage `SIGN_VERIFY` and one of the specs
`ECC_NIST_EDWARDS25519`, `ECC_NIST_P256`, `RSA_3072` and `RSA_4096`. The signer needs
`kms:GetPublicKey` and `kms:Sign` on it.

```bash
aws kms create-key --key-usage SIGN_VERIFY --key-spec ECC_NIST_EDWARDS25519
aws kms create-alias --alias-name alias/plugin-signing --target-key-id KEY_ID
node scripts/sign-plugin/cli.cjs sign PACKAGE.zip --provider aws --key alias/plugin-signing
```

`--region` and `--profile` are passed on when given.

### Google Cloud KMS

Needs the Google Cloud CLI. Create a key with purpose `asymmetric-signing` and algorithm
`ec-sign-ed25519`, `ec-sign-p256-sha256` or `rsa-sign-pkcs1-3072-sha256`. The `rsa-sign-pss-…`
algorithms do not work. The signer needs the roles Cloud KMS CryptoKey Signer and Public Key Viewer.
`--key` is the full name of one key version:

```bash
node scripts/sign-plugin/cli.cjs sign PACKAGE.zip --provider gcp \
  --key projects/PROJECT/locations/LOCATION/keyRings/RING/cryptoKeys/KEY/cryptoKeyVersions/1
```

### Azure Key Vault

Needs the Azure CLI. Create an `RSA` key of 3072 or 4096 bits, or an `EC` key on curve `P-256`; the
`-HSM` kinds work too. Key Vault has no Ed25519. The signer needs the get and sign permissions on
keys. `--key` is the key identifier with its version, as the portal and `az keyvault key show` print
it:

```bash
node scripts/sign-plugin/cli.cjs sign PACKAGE.zip --provider azure \
  --key https://VAULT.vault.azure.net/keys/KEY/VERSION
```

### HashiCorp Vault And OpenBao

Need the `vault` or `bao` command, signed in, and a transit key of type `ed25519`, `ecdsa-p256`,
`rsa-3072` or `rsa-4096`. The policy needs `read` on `transit/keys/NAME` and `update` on
`transit/sign/NAME`.

```bash
vault write -f transit/keys/plugin-signing type=ed25519
node scripts/sign-plugin/cli.cjs sign PACKAGE.zip --provider vault --key plugin-signing
```

Use `--provider openbao` for OpenBao, and `--mount` when transit is mounted elsewhere. The newest
version of the key signs, so rotating the key changes the public key: give operators the new one
under a new id first.

### PKCS#11

For hardware security modules, and for signing services that supply a PKCS#11 driver. Needs
`pkcs11-tool` from OpenSC and the path of the vendor's driver. `--key` is the key's id, not its label:
`pkcs11-tool --module DRIVER --list-objects` shows it. OpenSC ignores a label when it signs and takes
the first private key it finds.

```bash
node scripts/sign-plugin/cli.cjs sign PACKAGE.zip --provider pkcs11 --module /path/to/driver.so --key 01
```

You are asked for the PIN. In a pipeline, name the environment variable that holds it with
`--pin-env HSM_PIN`. `--token-label` picks a token when there are several. If the token keeps no public
key object, pass the public key with `--public-key`.

### A Key File

For trying things out, or where there is no key service. Only a passphrase-protected file is accepted:

```bash
openssl genpkey -algorithm ed25519 | openssl pkcs8 -topk8 -scrypt -out publisher.key
node scripts/sign-plugin/cli.cjs sign PACKAGE.zip --provider file --key publisher.key
```

`--passphrase-stdin` reads the passphrase from standard input instead of asking.

### Anything Else, In Two Runs

A central signing service with its own request form, or a machine that is offline. The first run writes
the exact text to sign, and the second takes the signature you made, checks it and puts it in the
package:

```bash
node scripts/sign-plugin/cli.cjs sign PACKAGE.zip --provider external --public-key signer.pub \
  --payload-out to-sign.txt
# Sign the bytes of to-sign.txt as they are, with SHA-256 for RSA and ECDSA keys.
node scripts/sign-plugin/cli.cjs sign PACKAGE.zip --provider external --public-key signer.pub \
  --signature signature.bin --key-id acme-2026 --out SIGNED.zip
```

The signature may be raw, base64 or base64url, and an ECDSA one DER or `r||s`.

**With Cosign,** and a key you hold (not keyless signing, which the server cannot verify). Cosign
uploads a record of what it signs to a public log unless told not to; these flags keep it local:

```bash
cosign sign-blob --key cosign.key --use-signing-config=false --tlog-upload=false \
  --bundle bundle.json -y to-sign.txt > signature.bin
```

`cosign.pub` is the public key. Notation and GPG signatures cannot be used: both sign an envelope of
their own and not the text.

## Proving You Hold A Key

Someone about to trust your key may ask you to prove it is yours. They give you a name for the
request, and you send back what this prints:

```bash
node scripts/sign-plugin/cli.cjs prove-key --for NAME-THEY-GAVE-YOU --provider aws --key alias/plugin-signing
```

The text signed is `mcpod-key-proof-v1:<name>:<SHA-256 of the public key's DER form>`. It names one
audience and one key, and it can never pass for a package's `dist.hash`.

A proof does not expire, and it says only that the holder of the key signed that name.

- **If you are asked for one,** check that the name is the asker's own and is about what you are doing with
  them. Someone who hands you a name they got from somebody else can use your answer there as theirs.
- **If you ask for one,** make up a name that starts with your own domain and says which account or request
  it is for, and accept it for that alone.

## Adding A Provider

Each provider is a plugin: one CommonJS file that finds a public key and asks for a signature. The
rest of the tool knows nothing about any vendor. `scripts/sign-plugin/lib/provider.cjs` is the
contract, and this is a complete provider for a service with a command called `acme-sign`:

```js
'use strict';

module.exports = {
  apiVersion: 1,
  name: 'acme',
  title: 'Acme Signing Service',
  key: 'the key name in Acme',
  options: { team: { type: 'string', help: 'the team that owns the key' } },
  create(host) {
    const key = host.option('key', /^[a-z0-9-]+$/, 'plugin-signing');
    const team = host.option('team', /^[a-z0-9-]+$/, 'platform');
    return {
      publicKey: () => Buffer.from(host.run('acme-sign', ['public-key', key, '--team', team])),
      sign: (payload) =>
        host.runJson('acme-sign', ['sign', key, '--team', team, '--base64', payload.toString('base64')]).signature,
    };
  },
};
```

- **To keep it private,** save the file anywhere and name it:
  `--provider-file /opt/signing/acme.cjs --key plugin-signing --team platform`.
- **To contribute it,** add it as `scripts/sign-plugin/providers/acme.cjs`, with a stand-in for its
  command in `testing/test_sign_plugin_tool.js` and a section on this page. `--provider acme` and
  `--help` find it by its file name.

The tool loads only the provider you ask for. It never looks in the current folder or in an
environment variable for one, because a provider is code that runs beside your key: read one before you
use it. The tool checks the signature a provider returns, so a provider's mistake does not get out. That is
no defence against a provider that means harm.
