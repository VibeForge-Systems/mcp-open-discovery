'use strict';

/**
 * Signing providers are plugins. This file is the contract, version 1, and the loader.
 *
 * A provider is one CommonJS file that exports:
 *
 *   apiVersion  1
 *   name        what --provider calls it: lower-case letters, digits and "-"
 *   title       its name in the help text
 *   key         what --key means for it, or null when it has no use for --key
 *   options     its own options, { 'my-option': { type: 'string' | 'boolean', help: '...' } }
 *   create(host) -> { publicKey(), sign(payload, publicKey) }, either of which may be async
 *
 * publicKey() returns the public key as PEM or DER bytes, or as a KeyObject. sign() returns the signature
 * in whatever encoding the service gives (raw bytes, base64 or base64url; for ECDSA, DER or r||s), or null
 * when there is no signature yet and the provider has told the person what to do next. It signs the exact
 * bytes of `payload`; `publicKey.algorithm` is 'Ed25519', 'RSA-SHA256' or 'ECDSA-P256-SHA256'.
 *
 * A provider is not handed the package. The core works out what is signed, and checks the signature with
 * the server's own check before anything is printed or written, so a provider that gets something wrong is
 * caught. One that means harm is not: it is code running beside your key. Read it before you use it. With
 * --public-key the check is against the key you name, not the one the provider reports.
 *
 * `host` is everything a provider gets from the core:
 *
 *   options              the values given on the command line for --key and for the provider's own options
 *   cwd                  a private temporary folder, removed afterwards
 *   option(name, pattern, example)   a required value that has to match, or a refusal showing the example
 *   run(command, args, { install, windowsShim, env })   runs a command-line tool in `cwd`, returns its output
 *   runJson(...)         the same, parsed
 *   note(text)           a message for the person, on standard error
 *   writeNew(file, bytes)   writes a file, never replacing one
 *   refuse(message)      stops with a one-line error
 *
 * LOADING. Only the provider that was asked for is loaded: ../providers/<name>.cjs, or the file named with
 * --provider-file. Nothing is looked for in the current folder or in an environment variable, because a
 * provider runs beside your key.
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { quote, refuse } = require('./refusal.cjs');

const API_VERSION = 1;
const PROVIDERS_DIR = path.join(__dirname, '..', 'providers');
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const builtinNames = () =>
  fs
    .readdirSync(PROVIDERS_DIR)
    .filter((file) => file.endsWith('.cjs'))
    .map((file) => file.slice(0, -'.cjs'.length))
    .sort();

/** Load one provider and hold it to the contract. `coreOptions` are names it may not take. */
function loadProvider({ name, file, coreOptions = [] }) {
  if (name !== undefined && file !== undefined) refuse('Give --provider or --provider-file, not both.');
  if (name === undefined && file === undefined) {
    refuse(`--provider is required: ${builtinNames().join(', ')}. Or name your own with --provider-file.`);
  }
  if (file === undefined && !builtinNames().includes(name)) {
    refuse(`There is no provider called ${quote(name)}. The ones here are ${builtinNames().join(', ')}.`);
  }
  const provider = require(file === undefined ? path.join(PROVIDERS_DIR, `${name}.cjs`) : path.resolve(file));

  const source = file === undefined ? `The ${name} provider` : quote(file);
  if (provider?.apiVersion !== API_VERSION) {
    refuse(`${source} is not a signing provider for contract version ${API_VERSION}.`);
  }
  const wellFormed =
    NAME_PATTERN.test(provider.name) &&
    typeof provider.title === 'string' &&
    (provider.key === null || typeof provider.key === 'string') &&
    typeof provider.create === 'function' &&
    Object.values(provider.options ?? {}).every((entry) => ['string', 'boolean'].includes(entry?.type));
  if (!wellFormed) refuse(`${source} does not follow the provider contract. lib/provider.cjs describes it.`);
  const taken = Object.keys(provider.options ?? {}).find((option) => coreOptions.includes(option));
  if (taken) refuse(`${source} redefines --${taken}, which belongs to the tool.`);
  return provider;
}

/**
 * How to start `command`. On Windows some tools are .cmd files (`windowsShim`), which only the command
 * shell can start. A command line is built for that case alone, and only from arguments with no character
 * the shell gives a meaning to. Everything else is passed as a list, which no shell reads.
 */
function planCommand(command, args, { windowsShim = false, platform = process.platform } = {}) {
  if (platform !== 'win32' || !windowsShim) return { file: command, args, shell: false };
  for (const arg of [command, ...args]) {
    if (!/^[A-Za-z0-9._:/@?=+,-]+$/.test(arg)) refuse(`${quote(arg)} cannot be passed to a .cmd tool on Windows.`);
  }
  return { file: [`${command}.cmd`, ...args].join(' '), args: [], shell: true };
}

/** Tools run in `cwd`, so Windows cannot pick up a program from the folder you happen to be in. */
function createHost({ options, cwd }) {
  const run = (command, args, { install = `"${command}"`, windowsShim, env } = {}) => {
    const plan = planCommand(command, args, { windowsShim });
    const result = spawnSync(plan.file, plan.args, {
      cwd,
      shell: plan.shell,
      env: { ...process.env, ...env },
      stdio: ['inherit', 'pipe', 'inherit'],
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error?.code === 'ENOENT') {
      refuse(`"${command}" was not found. Install ${install}, then sign in with it.`);
    }
    if (result.error) refuse(`"${command}" could not be started (${result.error.message}).`);
    if (result.status !== 0) {
      refuse(`"${command}" failed (exit ${result.status ?? result.signal}). Its own message is above.`);
    }
    return result.stdout.toString('utf8');
  };
  return Object.freeze({
    options: Object.freeze({ ...options }),
    cwd,
    refuse,
    writeNew,
    run,
    runJson(command, args, settings) {
      const output = run(command, args, settings);
      try {
        return JSON.parse(output);
      } catch {
        return refuse(`"${command}" did not answer with JSON.`);
      }
    },
    note: (text) => process.stderr.write(`${text}\n`),
    // A value starting with "-" is refused whatever the pattern says, so it cannot pass for a flag. That
    // covers the whole value: a provider that takes it apart has to see to the parts in its pattern.
    option(name, pattern, example) {
      const value = options[name];
      if (value === undefined) refuse(`--${name} is required, for example --${name} ${example}`);
      if (value.startsWith('-') || !pattern.test(value)) refuse(`--${name} should look like ${example}`);
      return value;
    },
  });
}

/** Never replaces a file, and leaves none behind when the write fails partway, on a full disk say. */
function writeNew(file, content) {
  let handle;
  try {
    handle = fs.openSync(file, 'wx');
  } catch (error) {
    if (error.code === 'EEXIST') refuse(`${file} already exists. Choose another name or remove it first.`);
    throw error;
  }
  try {
    try {
      fs.writeFileSync(handle, content);
    } finally {
      fs.closeSync(handle);
    }
  } catch (error) {
    fs.rmSync(file, { force: true });
    throw error;
  }
}

module.exports = { builtinNames, createHost, loadProvider, planCommand, writeNew };
