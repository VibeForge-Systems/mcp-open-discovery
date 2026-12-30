'use strict';

// A REFUSAL BY THE RUNTIME MUST NOT LOOK LIKE AN ORDINARY TOOL FAILURE.
//
// Node's permission model throws at the syscall boundary with a machine-readable `code`, plus the
// `permission` that was missing and the `resource` that was refused. Every plugin handler did
// `catch (error) { return buildErrorResponse(getErrorMessage(error)); }`, and getErrorMessage
// returns `error.message` — so code, permission and resource were destroyed AT THE CALL SITE,
// before anything downstream could see them.
//
// WHY THAT WAS WORTH FIXING BEFORE ANY ENFORCEMENT WORK. On the wire the refusal became a plain
// {isError:true} text response indistinguishable from "credential not found". Nothing threw, and
// the process exit code stayed 0. So any telemetry reading tool responses would have reported ZERO
// permission violations forever, no matter how many actually occurred, and turning on --permission
// would have produced a server that failed in ways nobody could attribute.
//
// THERE ARE TWO PATHS AND BOTH NEEDED FIXING, which is the part that is easy to get wrong:
//
//   CAUGHT   - the handler catches and returns a response. The host never sees an exception, so no
//              amount of wrapping at the dispatch boundary can recover anything. Fixed in
//              buildErrorResponse() in the plugins' vendored shared module.
//   THROWN   - the handler lets it escape. Fixed by classifyRuntimeRefusals() in
//              applyCapturedRegistrations, which is the single point every tool handler passes
//              through on every session, so a plugin written later inherits it for free.
//
// A fix to only one of them would look complete and cover about half of reality.
//
// NO --permission REQUIRED. The errors here are synthetic, carrying the same shape Node sets. A
// suite that could only run under --permission would only work in the environment that does not
// exist yet, which is the environment this change exists to make measurable.

const assert = require('node:assert/strict');
const path = require('node:path');

const hostTypes = require(path.resolve(__dirname, '..', 'dist-ts', 'src', 'types', 'tool.types.js'));
const pluginShared = require(
  path.resolve(__dirname, '..', 'dist-ts', 'plugins', 'src', 'credentials', 'src', 'shared.js'),
);
const { applyCapturedRegistrations } = require(
  path.resolve(__dirname, '..', 'dist-ts', 'src', 'plugins', 'plugin-loader.js'),
);

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

/**
 * Remove // and block comments so the call-site guard below matches CODE, never prose about code.
 * String contents are left alone: a specifier inside quotes is real, and blanking those would
 * hide a genuine offender.
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** The shape Node sets when the permission model refuses a filesystem read. */
function accessDenied(resource = '/data/mcp_creds_store.json') {
  const error = new Error(`Access to this API has been restricted. resource: ${resource}`);
  error.code = 'ERR_ACCESS_DENIED';
  error.permission = 'FileSystemRead';
  error.resource = resource;
  return error;
}

function addonDisabled() {
  const error = new Error('Cannot load native addon because loading addons is disabled.');
  error.code = 'ERR_DLOPEN_DISABLED';
  return error;
}

async function main() {
  // ---------------------------------------------------------------------------------------------
  // The classifier itself. Matching on code ALONE is a deliberate choice with a real failure mode
  // on either side, so both directions are pinned.
  // ---------------------------------------------------------------------------------------------

  await check('a runtime refusal is recognised, with its permission and resource intact', () => {
    const denied = pluginShared.describePermissionDenial(accessDenied('/etc/shadow'));
    assert.ok(denied, 'ERR_ACCESS_DENIED must be recognised');
    assert.equal(denied.code, 'ERR_ACCESS_DENIED');
    assert.equal(denied.permission, 'FileSystemRead');
    assert.equal(denied.resource, '/etc/shadow', 'the refused resource must survive');
  });

  await check('a refused native addon load is also a runtime refusal', () => {
    const denied = pluginShared.describePermissionDenial(addonDisabled());
    assert.ok(denied, 'ERR_DLOPEN_DISABLED must be recognised');
    assert.equal(denied.code, 'ERR_DLOPEN_DISABLED');
  });

  await check('an ordinary error is NOT classified, however its message reads', () => {
    // The reason classification matches on code and never on text. A tool is free to throw this,
    // and manufacturing violations that never happened would be worse than the original silence.
    const liar = new Error('Access to this API has been restricted — access denied, ERR_ACCESS_DENIED');
    assert.equal(pluginShared.describePermissionDenial(liar), null, 'message text must not classify');
    assert.equal(pluginShared.describePermissionDenial(new Error('credential not found')), null);
    assert.equal(pluginShared.describePermissionDenial('a string'), null);
    assert.equal(pluginShared.describePermissionDenial(null), null);
    assert.equal(pluginShared.describePermissionDenial({ code: 'ENOENT' }), null);
  });

  await check('the host and plugin classifiers agree — the vendored copy has not drifted', () => {
    // They are duplicated by necessity: plugins are isolated dist bundles, so neither side can
    // import the other. Duplication that nobody compares is duplication that silently diverges.
    for (const candidate of [accessDenied('/x'), addonDisabled(), new Error('ordinary'), { code: 'ENOENT' }, null]) {
      assert.deepEqual(
        hostTypes.describePermissionDenial(candidate),
        pluginShared.describePermissionDenial(candidate),
        'host and plugin classifiers must agree on every input',
      );
    }
  });

  // ---------------------------------------------------------------------------------------------
  // THE CAUGHT PATH — what every current plugin actually does.
  // ---------------------------------------------------------------------------------------------

  await check('a caught refusal reaches the client carrying code, permission and resource', () => {
    const response = pluginShared.buildErrorResponse(accessDenied('/data/creds.json'));
    assert.equal(response.isError, true, 'still an error response');
    assert.ok(response.structuredContent.denied, 'the refusal must be structured, not just prose');
    assert.equal(response.structuredContent.denied.code, 'ERR_ACCESS_DENIED');
    assert.equal(response.structuredContent.denied.permission, 'FileSystemRead');
    assert.equal(response.structuredContent.denied.resource, '/data/creds.json');
  });

  await check('an ordinary caught error is unchanged — no phantom denial attached', () => {
    const response = pluginShared.buildErrorResponse(new Error('credential not found'));
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent.error, 'credential not found');
    assert.equal(response.structuredContent.denied, undefined, 'no denial on an ordinary failure');
  });

  await check('string callers behave exactly as before, so literal messages needed no change', () => {
    const response = pluginShared.buildErrorResponse('Plugin not found');
    assert.equal(response.isError, true);
    assert.equal(response.content[0].text, 'Plugin not found');
    assert.equal(response.structuredContent.error, 'Plugin not found');
    assert.equal(response.structuredContent.denied, undefined);
    assert.equal(response.resultType, 'complete', 'resultType must survive');
  });

  await check('the fallback argument preserves the caller wording for a non-Error throw', () => {
    // Covers the `error instanceof Error ? error.message : \`Failed to list VMs\`` shape, which was
    // rewritten to pass the error whole.
    assert.equal(pluginShared.buildErrorResponse('literal', 'unused').content[0].text, 'literal');
    assert.equal(
      pluginShared.buildErrorResponse({ not: 'an error' }, 'Failed to list VMs').content[0].text,
      'Failed to list VMs',
    );
  });

  await check('a refusal always names what was refused, even if the message omits it', () => {
    // "Denied" without the path is not actionable.
    const bare = new Error('Access to this API has been restricted.');
    bare.code = 'ERR_ACCESS_DENIED';
    bare.resource = '/data/secret';
    const response = pluginShared.buildErrorResponse(bare);
    assert.match(response.content[0].text, /\/data\/secret/, 'the resource must appear in the text');
  });

  await check('a resource already present in the message is not duplicated', () => {
    const response = pluginShared.buildErrorResponse(accessDenied('/data/creds.json'));
    const occurrences = response.content[0].text.split('/data/creds.json').length - 1;
    assert.equal(occurrences, 1, `the resource should appear once, appeared ${occurrences} times`);
  });

  // ---------------------------------------------------------------------------------------------
  // THE THROWN PATH — through the real registration code, not a reimplementation of it.
  // ---------------------------------------------------------------------------------------------

  async function registerAndCall(handler, toolName = 'mcpod_probe') {
    const registered = [];
    const server = {
      registerTool(name, config, wrapped) {
        registered.push({ name, wrapped });
        return { remove() {} };
      },
    };
    await applyCapturedRegistrations(server, {
      tools: [{ name: toolName, config: { description: 'probe' }, handler }],
      resources: [],
      prompts: [],
    });
    assert.equal(registered.length, 1, 'the tool must have been registered');
    return registered[0].wrapped;
  }

  await check('a THROWN refusal is classified by the host, without the plugin doing anything', async () => {
    const wrapped = await registerAndCall(async () => {
      throw accessDenied('/proc/1/environ');
    });
    const response = await wrapped({});
    assert.equal(response.isError, true, 'must become an error response rather than propagating');
    assert.equal(response.structuredContent.denied.code, 'ERR_ACCESS_DENIED');
    assert.equal(response.structuredContent.denied.resource, '/proc/1/environ');
    assert.equal(response.resultType, 'complete');
  });

  await check('an ordinary thrown error still propagates untouched', async () => {
    // The wrapper must not change the shape of ordinary failures. Swallowing them into error
    // responses would silently alter every existing plugin's behaviour.
    const wrapped = await registerAndCall(async () => {
      throw new Error('upstream timeout');
    });
    await assert.rejects(() => wrapped({}), /upstream timeout/, 'ordinary errors must still throw');
  });

  await check('a successful handler is unaffected by the wrapper', async () => {
    const wrapped = await registerAndCall(async (args) => ({
      resultType: 'complete',
      content: [{ type: 'text', text: `ok:${args.value}` }],
    }));
    const response = await wrapped({ value: 42 });
    assert.equal(response.content[0].text, 'ok:42', 'the normal path must be untouched');
    assert.equal(response.isError, undefined);
  });

  await check('a synchronous throw is classified too, not only a rejected promise', async () => {
    const wrapped = await registerAndCall(() => {
      throw accessDenied('/sync/path');
    });
    const response = await wrapped({});
    assert.equal(response.structuredContent.denied.resource, '/sync/path');
  });

  // ---------------------------------------------------------------------------------------------
  // The property that keeps this true for plugins written later.
  // ---------------------------------------------------------------------------------------------

  await check('no plugin flattens an error before buildErrorResponse can classify it', () => {
    // buildErrorResponse(getErrorMessage(error)) throws the code away at the call site, where
    // nothing downstream can recover it. This is the guard that stops the pattern coming back —
    // sources are read from disk so a plugin added later is covered without editing this file.
    const fs = require('node:fs');
    const pluginSrc = path.resolve(__dirname, '..', 'plugins', 'src');
    const offenders = [];

    function walk(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'dist' && entry.name !== 'node_modules') walk(full);
          continue;
        }
        if (!entry.name.endsWith('.ts')) continue;
        // Comments FIRST. The canonical shared module documents this exact anti-pattern in prose,
        // and matching that reported all ten vendored copies as offenders — the same
        // scanner-reads-prose-as-code bug that shipped a stale bundle once already. A guard that
        // cannot tell code from a sentence about code is not a guard.
        const source = stripComments(fs.readFileSync(full, 'utf8'));
        const relative = path.relative(pluginSrc, full);
        if (/buildErrorResponse\(\s*getErrorMessage\(/.test(source)) {
          offenders.push(`${relative}: buildErrorResponse(getErrorMessage(e)) — pass the error itself`);
        }
        if (/buildErrorResponse\(\s*\w+\s+instanceof\s+Error\s*\?/.test(source)) {
          offenders.push(`${relative}: buildErrorResponse(e instanceof Error ? ...) — pass (e, fallback)`);
        }
        if (/buildErrorResponse\(\s*\w+\.message\s*\)/.test(source)) {
          offenders.push(`${relative}: buildErrorResponse(e.message) — pass the error itself`);
        }
      }
    }
    walk(pluginSrc);

    assert.deepEqual(
      offenders,
      [],
      `these call sites destroy the permission classification before it can be reported:\n  ${offenders.join('\n  ')}`,
    );
  });

  // ---------------------------------------------------------------------------------------------
  // The same defect class, in the place where it does the most damage.
  // ---------------------------------------------------------------------------------------------

  await check('a credential reveal FAILS CLOSED when its audit line cannot be written', async () => {
    // Measured during the spike: under a read-only grant, `get` with reveal=true returned the
    // plaintext secret and wrote NO audit line, reporting success. Handing back a secret is
    // irreversible, so if the only record that it happened cannot be written, it must not happen.
    const fs = require('node:fs');
    const os = require('node:os');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-audit-'));
    const previousDataDir = process.env.DATA_DIR;
    const previousKey = process.env.MCP_CREDS_KEY;
    try {
      process.env.DATA_DIR = temp;
      process.env.MCP_CREDS_KEY = Buffer.alloc(32, 7).toString('base64');
      const storePath = path.resolve(__dirname, '..', 'dist-ts', 'plugins', 'src', 'credentials', 'src', 'store.js');
      delete require.cache[storePath];
      const store = require(storePath);

      await store.addCredential({
        id: 'probe',
        type: 'password',
        username: 'u',
        password: 'synthetic-not-a-real-secret',
      });

      // Make the audit log UNWRITABLE by replacing it with a directory: appendFileSync then fails
      // with EISDIR for any uid. chmod was tried first and does not work here — the log already
      // exists, so appending needs write on the FILE, not the directory, and root ignores both.
      const auditPath = path.join(temp, 'mcp_creds_audit.log');
      fs.rmSync(auditPath, { force: true });
      fs.mkdirSync(auditPath);

      // Masked reads keep working — the narrowness of the fail-closed rule is the point.
      await assert.doesNotReject(() => store.getCredential('probe', false), 'a metadata read must stay available');

      await assert.rejects(
        () => store.getCredential('probe', true),
        /audit log could not be written/i,
        'a reveal must refuse rather than disclose unrecorded',
      );
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      if (previousDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previousDataDir;
      if (previousKey === undefined) delete process.env.MCP_CREDS_KEY;
      else process.env.MCP_CREDS_KEY = previousKey;
    }
  });

  if (failures > 0) {
    console.error(`FAIL test_permission_denial_classification (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_permission_denial_classification (runtime refusals survive both the caught and thrown paths)');
}

main().catch((error) => {
  console.error(
    'FAIL test_permission_denial_classification (suite error)',
    error instanceof Error ? (error.stack ?? error.message) : String(error),
  );
  process.exit(1);
});
