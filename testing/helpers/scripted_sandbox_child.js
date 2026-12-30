'use strict';

// A SANDBOX CHILD THAT SAYS WHATEVER A SUITE NEEDS IT TO SAY.
//
// The shipped child cannot send a wrong plugin id, a message of 20 MiB or an endless line, so a suite
// about what the HOST does with them needs another one. This writes a small script that speaks the
// protocol by hand, and starts it through the real SandboxSupervisor under the real `--permission`
// grants. The suite supplies the answers as source text; everything on the host side is the shipped code.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const { SandboxSupervisor } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'supervisor.js'));
const { computeSharedTierGrants } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'grants.js'));

const PREAMBLE = `'use strict';
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const EMPTY = { tools: [], resources: [], prompts: [] };
let handlers = {};
let buffered = '';
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  let end;
  while ((end = buffered.indexOf('\\n')) !== -1) {
    const message = JSON.parse(buffered.slice(0, end));
    buffered = buffered.slice(end + 1);
    if (message.id === undefined) continue;
    const reply = (result) => send({ id: message.id, result });
    const fail = (text) => send({ id: message.id, error: { code: -32603, message: text } });
    const handler = handlers[message.method];
    if (handler) handler(message.params, reply, fail);
    else if (message.method === 'initialize')
      reply({
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: 'scripted', version: '1' },
      });
    else if (message.method === 'sandbox/deactivate')
      reply({ pluginId: message.params.pluginId, removed: { tools: 0, resources: 0, prompts: 0 }, removalFailures: [] });
    else fail('no handler for ' + message.method);
  }
});
process.stdin.on('end', () => process.exit(0));
`;

/** A logger that keeps what it is given. */
function recordingLogger() {
  const lines = [];
  const at = (level) => (message, context) => lines.push({ level, message, context });
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

/**
 * `script` is source that sets `handlers`, a map of method to `(params, reply, fail)`. It has `send` for
 * raw messages and `EMPTY` for an empty advertisement.
 */
function createScriptedSandbox(script, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-scripted-child-'));
  const childEntry = path.join(root, 'child.js');
  fs.writeFileSync(childEntry, PREAMBLE + script, 'utf8');
  const logger = recordingLogger();
  const supervisor = new SandboxSupervisor({
    name: 'scripted',
    repoRoot: REPO_ROOT,
    childEntry,
    computeGrants: () =>
      computeSharedTierGrants({
        repoRoot: REPO_ROOT,
        plugins: ['scripted'],
        resolvePluginRoot: () => root,
        derivedFsReads: [],
        derivedAuthEnvVars: [],
      }),
    requestTimeoutMs: options.requestTimeoutMs ?? 20000,
    logger,
  });
  return {
    root,
    supervisor,
    logger,
    async close() {
      await supervisor.stop();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

module.exports = { createScriptedSandbox, recordingLogger, REPO_ROOT };
