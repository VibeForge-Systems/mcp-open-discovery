#!/usr/bin/env node
'use strict';

/**
 * Sign a packaged plugin with a key you already hold.
 *
 *   node scripts/sign-plugin/cli.cjs sign my-plugin@1.0.0.zip --provider aws --key alias/plugin-signing
 *
 * docs/PLUGIN_SIGNING.md is the guide, and `--help` lists every command and option.
 *
 * WHY IT LOOKS LIKE THIS. Whoever runs a signing tool has to be able to read what runs beside the key. So
 * this folder needs Node.js and nothing else, and it can be copied to a locked-down machine on its own.
 * The core is here and in lib/; each key service is a plugin in providers/, held to the contract in
 * lib/provider.cjs. The tool opens no network connection: a provider reaches a cloud or a hardware token
 * by running that vendor's own command-line tool, under the sign-in the vendor's tool already has.
 *
 * WHAT IS SIGNED is the package's dist.hash string, which is what a server verifies
 * (src/plugins/integrity/signature-verifier.ts). The hash is worked out here from the files in the
 * package. It is never taken from an option, because a person who signs a hash someone else shows them
 * has signed whatever that person chose. A package whose manifest declares another hash is refused.
 *
 * NOTHING UNVERIFIED IS PRINTED. Every signature a provider returns goes through the server's own check
 * first, so a wrong padding or a wrong key stops here instead of at somebody's install. That catches a
 * provider's mistakes. It is no defence against a hostile one, which is code running in this process.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { describePublicKey, normaliseSignature, proofPayload, verifies } = require('./lib/keys.cjs');
const { openSignablePackage, withSignature } = require('./lib/package.cjs');
const { builtinNames, createHost, loadProvider, writeNew } = require('./lib/provider.cjs');
const { Refusal, printable, quote, refuse } = require('./lib/refusal.cjs');

const text = { type: 'string' };
const CORE_OPTIONS = {
  provider: text,
  'provider-file': text,
  key: text,
  'public-key': text,
  for: text,
  'key-id': text,
  out: text,
  help: { type: 'boolean', short: 'h' },
};

const HELP = `Sign a packaged plugin with a key you already hold. Guide: docs/PLUGIN_SIGNING.md

  cli.cjs sign PACKAGE.zip --provider NAME --key KEY [--key-id ID --out SIGNED.zip]
      Print a signature. With --key-id and --out, also write a copy of the package that carries it.
  cli.cjs public-key --provider NAME --key KEY
      Print the public key, to give to operators.
  cli.cjs prove-key --for NAME --provider NAME --key KEY
      Prove you hold the key, to someone who asked. --for is the exact name they gave you.
  cli.cjs verify PACKAGE.zip --public-key KEY.pem
      Check a signed package.

--public-key KEY.pem works with every provider, and saves asking the provider for it.
--provider-file FILE.cjs uses a provider of your own. lib/provider.cjs describes the contract.

Providers:
`;

function help(ownFile) {
  const providers = builtinNames().map((name) => loadProvider({ name }));
  if (ownFile) providers.push(loadProvider({ file: ownFile }));
  const lines = providers.flatMap((provider) => [
    `  ${provider.name.padEnd(10)}${provider.title}`,
    ...(provider.key ? [`      --key KEY: ${provider.key}`] : []),
    ...Object.entries(provider.options ?? {}).map(([name, entry]) => `      --${name}: ${entry.help ?? ''}`),
  ]);
  process.stdout.write(`${HELP}${lines.join('\n')}\n`);
}

/**
 * The public key and, when `makePayload` is given, its text signed. Null when the provider has no
 * signature yet and has said what to do next.
 */
async function signWith(provider, options, makePayload) {
  const given = options['public-key'] && describePublicKey(fs.readFileSync(options['public-key']));
  const own = ['key', ...Object.keys(provider.options ?? {})].filter((name) => options[name] !== undefined);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-plugin-'));
  try {
    const host = createHost({ options: Object.fromEntries(own.map((name) => [name, options[name]])), cwd });
    const signer = await provider.create(host);
    const publicKey = given || describePublicKey(await signer.publicKey());
    if (!makePayload) return { publicKey };
    const payload = makePayload(publicKey);
    // Copies, so the check below uses the core's own text and key, whatever the provider does to these.
    const answer = await signer.sign(Buffer.from(payload), Object.freeze({ ...publicKey }));
    if (answer === null) return null;
    return { publicKey, signature: normaliseSignature(publicKey, payload, Buffer.from(answer)) };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

const printJson = (value) => process.stdout.write(`${printable(JSON.stringify(value, null, 2))}\n`);

const COMMANDS = {
  async 'public-key'(options, provider) {
    const { publicKey } = await signWith(provider, options);
    process.stderr.write(`${publicKey.algorithm}, SHA-256 fingerprint ${publicKey.sha256}\n`);
    process.stdout.write(publicKey.pem);
  },

  async 'prove-key'(options, provider) {
    const signed = await signWith(provider, options, (publicKey) => proofPayload(options.for, publicKey));
    if (!signed) return;
    printJson({
      type: 'mcpod-key-proof-v1',
      for: options.for,
      algorithm: signed.publicKey.algorithm,
      publicKeySha256: signed.publicKey.sha256,
      publicKey: signed.publicKey.pem,
      signature: signed.signature.toString('base64'),
    });
  },

  async sign(options, provider, file) {
    const { 'key-id': keyId, out } = options;
    if ((keyId === undefined) !== (out === undefined)) {
      refuse('--key-id and --out go together: the id servers trust this key under, and the signed copy to write.');
    }
    // Counted as a server counts it when the key is added there.
    if (keyId !== undefined && (!/^[^\p{Cc}]+$/u.test(keyId) || keyId.length > 200)) {
      refuse('--key-id takes 1 to 200 characters, and no control characters.');
    }
    if (out !== undefined && fs.existsSync(out)) refuse(`${out} already exists. Choose another name or remove it.`);

    const opened = openSignablePackage(fs.readFileSync(file));
    const label = `${opened.manifest.name}@${opened.manifest.version}`;
    process.stderr.write(`Package ${quote(label)}, ${opened.fileCount} files\nHash    ${opened.hash}\n`);
    const signed = await signWith(provider, options, () => Buffer.from(opened.hash, 'utf8'));
    if (!signed) return;
    const { algorithm, sha256 } = signed.publicKey;
    const signature = signed.signature.toString('base64');
    if (out !== undefined) {
      writeNew(out, withSignature(opened, { alg: algorithm, keyId, signature }));
      process.stderr.write(`Wrote   ${out}, signed as ${quote(keyId)}\n`);
    }
    printJson({
      type: 'mcpod-plugin-signature-v1',
      plugin: label,
      distHash: opened.hash,
      algorithm,
      publicKeySha256: sha256,
      signature,
    });
  },

  async verify(options, provider, file) {
    if (!options['public-key']) refuse('verify needs --public-key, the key to check against.');
    const publicKey = describePublicKey(fs.readFileSync(options['public-key']));
    const { manifest, hash } = openSignablePackage(fs.readFileSync(file));
    // A server finds the key by the entry's id, so an entry without one counts for nothing there or here.
    const match = (manifest.signatures ?? []).find(
      (entry) =>
        typeof entry?.keyId === 'string' &&
        entry.keyId !== '' &&
        typeof entry.signature === 'string' &&
        verifies(publicKey, Buffer.from(hash, 'utf8'), Buffer.from(entry.signature, 'base64')),
    );
    if (!match) refuse('No signature in this package was made by that key.');
    process.stdout.write(`Good signature by key ${publicKey.sha256}, under the id ${quote(match.keyId)}.\n`);
  },
};

async function main(args) {
  // A first, loose reading finds the provider, because the provider adds options of its own. Everything
  // else comes from the strict reading after it.
  // Which file runs has to be beyond doubt before it runs, so neither option may be there twice: one of the two
  // could be the value of another option, which only the strict reading can tell.
  const { values: loose, tokens } = parseArgs({ args, options: CORE_OPTIONS, strict: false, tokens: true });
  for (const name of ['provider', 'provider-file']) {
    const given = tokens.filter((token) => token.kind === 'option' && token.name === name);
    if (given.length > 1) refuse(`--${name} is there more than once.`);
    if (given.length === 1 && typeof given[0].value !== 'string') refuse(`--${name} needs a value.`);
  }
  if (loose.help || args.length === 0) return help(loose['provider-file']);
  const chosen = { name: loose.provider, file: loose['provider-file'], coreOptions: Object.keys(CORE_OPTIONS) };
  const provider = chosen.name === undefined && chosen.file === undefined ? null : loadProvider(chosen);
  const own = Object.entries(provider?.options ?? {}).map(([name, { type }]) => [name, { type }]);
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ...CORE_OPTIONS, ...Object.fromEntries(own) },
  });

  const [command, ...files] = positionals;
  if (!Object.hasOwn(COMMANDS, command ?? '')) {
    refuse('Name a command: sign, public-key, prove-key or verify. Run with --help for the list.');
  }
  const wanted = command === 'sign' || command === 'verify' ? 1 : 0;
  if (files.length !== wanted) {
    refuse(`Usage: ${command}${wanted ? ' PACKAGE.zip' : ''} [options]. Run with --help for the list.`);
  }
  if (command === 'verify' && provider) refuse('verify takes no provider, only --public-key.');
  if (command !== 'verify' && !provider) loadProvider(chosen); // Refuses, and lists the providers there are.
  return COMMANDS[command](values, provider, files[0]);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    // A file that is missing or cannot be read (syscall) and a mistyped option are the caller's to fix.
    // Anything else is a defect, in the tool or in a provider, and keeps its stack trace.
    const expected = error instanceof Refusal || error.syscall || /^ERR_PARSE_ARGS/.test(error.code ?? '');
    process.stderr.write(`error: ${printable(expected ? error.message : (error.stack ?? error))}\n`);
    process.exitCode = 1;
  });
}
