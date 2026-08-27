'use strict';

// THE SANDBOX CHILD, DRIVEN AS A REAL SUBPROCESS OVER A REAL PIPE.
//
// docs/PLUGIN_SANDBOX_DESIGN.md §2 names the fact the whole design turns on: `CapturedRegistrations
// .handler` is a live JavaScript function reference, and a live reference cannot cross a process
// boundary. Everything this suite asserts is a consequence of that — what crosses instead, and what
// SURVIVES crossing.
//
// WHY A SUBPROCESS AND NOT AN IN-PROCESS FAKE. Every property here is a serialisation property, and
// an in-process harness cannot fail any of them: objects passed by reference arrive intact whether
// or not they would have survived JSON. The regression this suite exists to catch is precisely a
// structured `denied` being flattened to prose — a change that is invisible until something is
// actually encoded. So the child is spawned with node, spoken to with the SDK's own stdio client,
// and every assertion below reads a value that went through JSON.stringify in another process.
//
// FOUR THINGS UNDER TEST, in the order they can break:
//
//   1. ADVERTISEMENT (§3.2, §5). `sandbox/activate` returns name + config as plain data, with input
//      schemas converted to JSON Schema. The handler stays in the child.
//   2. THE `denied` CLASSIFICATION SURVIVES (§3.3, §3.4). A thrown ERR_ACCESS_DENIED arrives as
//      structuredContent.denied with code, permission AND resource intact. This is PR #56's whole
//      point; a boundary that undid it would be a regression disguised as a security improvement.
//   3. AN ORDINARY FAILURE STAYS TELLABLE APART. A tool that just throws must NOT arrive carrying
//      a denial — a classifier that denied everything would pass assertion 2 and be useless.
//   4. THE CHILD IS THE ONE THAT VALIDATES (ratified 2026-08-19, question 1). Input is checked
//      against the real zod schema in the child, not against the host's reconstituted copy.
//
// SYNTHETIC FIXTURE ONLY. The plugin under test is written into a temp directory by this file: no
// builtin is loaded, so the suite cannot start passing or failing because a shipped plugin changed.
// It requires zod by absolute path because a bundle in /tmp has no node_modules above it; a real
// bundle vendors its own, which is a packaging concern this suite is not about.
//
// BINDS NOTHING. One stdio pipe to one child process. No port, no broker, no network.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const CHILD_ENTRY = path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'child-host.js');
const LOADER_SOURCE = path.join(REPO_ROOT, 'src', 'plugins', 'plugin-loader.ts');

const { Client } = require(
  path.join(REPO_ROOT, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'cjs', 'client', 'index.js'),
);
const { StdioClientTransport } = require(
  path.join(REPO_ROOT, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'cjs', 'client', 'stdio.js'),
);
const {
  SANDBOX_ACTIVATE_METHOD,
  SANDBOX_DEACTIVATE_METHOD,
  SANDBOX_OUTCOME_UNKNOWN_CODE,
  SandboxActivateResultSchema,
  SandboxDeactivateResultSchema,
  buildSandboxOutcomeUnknownResult,
} = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'sandbox', 'protocol.js'));
const { describePermissionDenial } = require(path.join(REPO_ROOT, 'dist-ts', 'src', 'types', 'tool.types.js'));
const { collectStream } = require('./helpers/stream-wait.js');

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

// What the fixture writes straight to stdout, from inside a handler. UNTERMINATED ON PURPOSE: a
// whole line is merely skipped by the newline-delimited ReadBuffer, so a fixture that only
// console.log'd would prove nothing. A partial write is the fatal case — the next message is
// appended to it, the reader sees one unparseable line and no message, and the request never
// settles.
const FIXTURE_STDOUT_NOISE = 'fixture: a bundled dependency wrote this to stdout with no newline';

// The synthetic plugin. Four capabilities, one per property under test.
const FIXTURE_ENTRY = (zodPath) => `'use strict';
const { z } = require(${JSON.stringify(zodPath)});

// STDOUT IS THE FRAMING CHANNEL in the child. A plugin has no way of knowing which process it is
// in, so it prints exactly as it would in-process; the child is what has to contain that.
console.log('fixture: loaded');

function denied() {
  const error = new Error('permission denied');
  error.code = 'ERR_ACCESS_DENIED';
  error.permission = 'FileSystemRead';
  error.resource = '/synthetic/fixture/denied.txt';
  throw error;
}

async function createPlugin(server, services) {
  server.registerTool(
    'fixture_reads_a_file',
    {
      description: 'Throws the shape Node throws under --permission.',
      inputSchema: { target: z.string().describe('what to read'), retries: z.number().optional() },
    },
    async () => {
      console.log('fixture: about to be refused');
      denied();
    },
  );

  server.registerTool(
    'fixture_plain_failure',
    { description: 'Fails the ordinary way.', inputSchema: { target: z.string() } },
    async () => {
      throw new Error('upstream host is unreachable');
    },
  );

  server.registerTool(
    'fixture_reports_services',
    { description: 'Reports what the second createPlugin argument was.' },
    async () => {
      // THE FATAL STDOUT CASE, placed where nothing can accidentally rescue it. An unterminated
      // write from INSIDE a handler is followed by exactly one thing on that channel — this call's
      // own response — so an unisolated child appends the response to unparseable prose and the
      // caller's promise never settles. At load time the SDK's own list_changed notifications happen
      // to close the line first, which is precisely the kind of accident that makes a stdout test
      // pass while the hazard is wide open.
      //
      // The same placement is also what makes OBSERVING it racy: this write and the response leave
      // the child in one tick on two different fds. The stdout-hygiene check below therefore awaits
      // the chunk instead of snapshotting the buffer, and that wait is not redundant — see
      // testing/helpers/stream-wait.js.
      process.stdout.write(${JSON.stringify(FIXTURE_STDOUT_NOISE)});
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { servicesType: typeof services, argCount: createPlugin.length },
      };
    },
  );

  server.registerPrompt(
    'fixture_prompt',
    { description: 'A prompt, to prove prompts are advertised too.', argsSchema: { topic: z.string() } },
    async () => ({ messages: [] }),
  );

  server.registerResource(
    'fixture_resource',
    'sandbox-fixture://status',
    { description: 'A static resource. Its reader is a live function and cannot cross the wire.' },
    async (uri) => ({ contents: [{ uri: uri.href, text: 'read from inside the sandbox' }] }),
  );
}

module.exports = { createPlugin };
`;

function writeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-sandbox-fixture-'));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), FIXTURE_ENTRY(path.join(REPO_ROOT, 'node_modules', 'zod')));
  fs.writeFileSync(
    path.join(root, 'mcp-plugin.json'),
    JSON.stringify(
      {
        manifestVersion: '2',
        name: 'sandbox-fixture',
        version: '0.0.0',
        entry: 'dist/index.js',
        dist: { hash: 'sha256:synthetic-fixture-not-verified-by-the-child' },
        capabilities: {
          tools: ['fixture_reads_a_file', 'fixture_plain_failure', 'fixture_reports_services'],
          prompts: ['fixture_prompt'],
          resources: ['fixture_resource'],
        },
      },
      null,
      2,
    ),
  );
  return root;
}

/**
 * A bundle whose manifest points `entry` at a file OUTSIDE its own dist/, one directory up.
 *
 * The bundle root is nested so the escape target has somewhere to live that is still inside the
 * temp tree this suite cleans up — the point is the relationship between entry and dist/, not how
 * far the traversal reaches.
 */
function writeEscapingFixture() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-sandbox-escape-'));
  const root = path.join(parent, 'bundle');
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'mcp-plugin.json'),
    JSON.stringify({
      manifestVersion: '2',
      name: 'sandbox-escaper',
      version: '0.0.0',
      entry: '../outside.js',
      dist: { hash: 'sha256:synthetic-fixture-not-verified-by-the-child' },
    }),
  );
  return root;
}

// Bounded so the suite reports a failure instead of hanging. An unprotected framing channel loses
// the response rather than corrupting it visibly, and a lost response is a promise that never
// settles — the one failure mode a test runner cannot attribute to anything.
const REQUEST_TIMEOUT_MS = 15000;

async function connectChild() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CHILD_ENTRY],
    stderr: 'pipe',
  });
  const client = new Client({ name: 'sandbox-ipc-suite', version: '0.0.0' }, { capabilities: {} });
  await client.connect(transport);

  // The child's stderr is where plugin output is supposed to end up, so it is evidence, not noise.
  // AWAITED, NOT SNAPSHOTTED. The response crosses stdout and the evidence crosses stderr, and two
  // pipe fds have no delivery ordering between them — reading this buffer the instant a callTool
  // promise settles is a coin flip. Measured: the snapshot version of this suite lost the write in
  // 35 of 200 runs under eight CPU hogs. See testing/helpers/stream-wait.js for why no amount of
  // sleeping fixes that.
  const childStderr = collectStream(transport.stderr, { label: "the child's stderr" });
  return { client, transport, childStderr };
}

async function main() {
  if (!fs.existsSync(CHILD_ENTRY)) {
    console.error(`FAIL: ${CHILD_ENTRY} is missing. Run npm run build:ts.`);
    process.exit(1);
  }

  const fixtureRoot = writeFixture();
  const escapingRoot = writeEscapingFixture();
  const { client, transport, childStderr } = await connectChild();

  try {
    // ACTIVATION HAPPENS AFTER CONNECT, which is the only order a sandbox can work in: the message
    // arrives over the connection. That makes this one line the proof of two separate properties,
    // both of which fail here and take every assertion below with them:
    //
    //   - the SDK throws "Cannot register capabilities after connecting to transport" on the first
    //     registerTool of a connected server, so an unprimed child cannot load its first plugin;
    //   - the fixture writes an unterminated chunk to stdout while it loads, so a child that has
    //     not taken the framing channel away from plugins loses THIS response into it.
    const activated = await client.request(
      { method: SANDBOX_ACTIVATE_METHOD, params: { pluginId: 'fixture-1', rootDir: fixtureRoot } },
      SandboxActivateResultSchema,
      { timeout: REQUEST_TIMEOUT_MS },
    );

    await check('activation advertises every captured tool by name', () => {
      assert.deepEqual(activated.capabilities.tools.map((tool) => tool.name).sort(), [
        'fixture_plain_failure',
        'fixture_reads_a_file',
        'fixture_reports_services',
      ]);
      assert.equal(activated.pluginId, 'fixture-1');
    });

    await check('a zod inputSchema crosses as JSON Schema, not as a zod object', () => {
      const tool = activated.capabilities.tools.find((entry) => entry.name === 'fixture_reads_a_file');
      // The whole point: what arrives is DATA. A zod object would have arrived as `{}` or as
      // whatever JSON.stringify makes of its internals, and the host could register nothing from it.
      assert.equal(tool.inputSchema.type, 'object');
      assert.equal(tool.inputSchema.properties.target.type, 'string');
      assert.equal(tool.inputSchema.properties.target.description, 'what to read');
      assert.equal(tool.inputSchema.properties.retries.type, 'number');
      assert.deepEqual(tool.inputSchema.required, ['target']);
      assert.equal(tool.description, 'Throws the shape Node throws under --permission.');
    });

    await check('a tool registered without an inputSchema advertises none', () => {
      const tool = activated.capabilities.tools.find((entry) => entry.name === 'fixture_reports_services');
      assert.equal(tool.inputSchema, undefined, 'an absent schema must not be invented on the wire');
    });

    await check('prompts are advertised too, with their argsSchema converted', () => {
      assert.deepEqual(
        activated.capabilities.prompts.map((prompt) => prompt.name),
        ['fixture_prompt'],
      );
      const prompt = activated.capabilities.prompts[0];
      assert.equal(prompt.argsSchema.type, 'object');
      assert.equal(prompt.argsSchema.properties.topic.type, 'string');
    });

    await check('resources are advertised by uri, with the reader left behind', async () => {
      assert.deepEqual(activated.capabilities.resources, [
        {
          name: 'fixture_resource',
          uri: 'sandbox-fixture://status',
          metadata: { description: 'A static resource. Its reader is a live function and cannot cross the wire.' },
        },
      ]);
      // And the reader still works, from where it stayed. This is §5's claim in miniature: what
      // crossed is the addressing information, the function did not, and the call goes back over
      // the pipe to reach it.
      const read = await client.readResource({ uri: 'sandbox-fixture://status' }, { timeout: REQUEST_TIMEOUT_MS });
      assert.equal(read.contents[0].text, 'read from inside the sandbox');
    });

    // --- 2. THE CLASSIFICATION SURVIVES SERIALISATION ------------------------------------------
    const refused = await client.callTool(
      { name: 'fixture_reads_a_file', arguments: { target: '/synthetic/fixture/denied.txt' } },
      undefined,
      { timeout: REQUEST_TIMEOUT_MS },
    );

    await check('a thrown ERR_ACCESS_DENIED arrives with code, permission and resource INTACT', () => {
      assert.equal(refused.isError, true);
      assert.ok(refused.structuredContent, 'the refusal must arrive as structured content, not prose');
      assert.deepEqual(refused.structuredContent.denied, {
        code: 'ERR_ACCESS_DENIED',
        permission: 'FileSystemRead',
        resource: '/synthetic/fixture/denied.txt',
      });
    });

    await check('the refusal was classified in the CHILD — it never crossed as an exception', () => {
      // §3.3: a thrown Error does not serialise. If classification had been left to the host, this
      // would have arrived as a JSON-RPC error string with code/permission/resource already gone,
      // and callTool would have REJECTED rather than returning a result at all.
      assert.equal(typeof refused.structuredContent.error, 'string');
      assert.match(refused.content[0].text, /permission denied/);
    });

    // --- 3. AN ORDINARY FAILURE IS STILL TELLABLE APART -----------------------------------------
    const plain = await client.callTool({ name: 'fixture_plain_failure', arguments: { target: 'x' } }, undefined, {
      timeout: REQUEST_TIMEOUT_MS,
    });

    await check('an ordinary error arrives WITHOUT a denial', () => {
      assert.equal(plain.isError, true);
      assert.match(plain.content[0].text, /upstream host is unreachable/);
      const denied = plain.structuredContent && plain.structuredContent.denied;
      assert.equal(denied, undefined, 'a plain failure must not arrive looking like a permission refusal');
    });

    // --- 4. THE CHILD RE-VALIDATES WITH THE REAL ZOD SCHEMA ------------------------------------
    await check('input is validated in the child against the real zod schema', () => {
      // Ratified question 1: the host converts JSON Schema back to zod so the SDK will accept the
      // registration, but the CHILD's copy is the enforcement. `target` is a string here; a number
      // must be refused on this side of the pipe, by the schema the plugin actually declared.
      return client
        .callTool({ name: 'fixture_reads_a_file', arguments: { target: 42 } }, undefined, {
          timeout: REQUEST_TIMEOUT_MS,
        })
        .then((result) => {
          assert.equal(result.isError, true);
          assert.match(result.content[0].text, /validation/i);
          assert.equal(
            result.structuredContent && result.structuredContent.denied,
            undefined,
            'a validation failure is not a permission refusal',
          );
        });
    });

    // --- the child hands plugins NO host services (§7 decision A) -------------------------------
    await check('the child passes no host services to createPlugin', () => {
      return client
        .callTool({ name: 'fixture_reports_services', arguments: {} }, undefined, { timeout: REQUEST_TIMEOUT_MS })
        .then((result) => {
          assert.equal(result.isError, undefined);
          // The plugin DOES declare a second parameter, so this is not "the fixture never asked".
          assert.equal(result.structuredContent.argCount, 2);
          assert.equal(
            result.structuredContent.servicesType,
            'undefined',
            'proxying pluginManager into a sandbox would let a contained plugin install an uncontained one',
          );
        });
    });

    // --- stdout hygiene -------------------------------------------------------------------------
    await check('what a plugin writes to stdout arrives on the child’s STDERR instead', async () => {
      // The positive half. Every assertion above is the negative half — they all ran, so the
      // unterminated chunk the fixture wrote while loading did not eat the activate response. This
      // one says where it actually went, because "redirected" and "swallowed" look identical from
      // the protocol side and only one of them is acceptable: an operator still needs the line.
      //
      // AWAITED WITH A DEADLINE, AND THE WAIT IS LOAD-BEARING — DO NOT COLLAPSE IT BACK TO A READ.
      // The fixture writes this chunk from inside the handler whose response we just awaited (see
      // the comment on fixture_reports_services), which is exactly what makes it the most exposed
      // write in the suite: the noise leaves on fd 2 and the response leaves on fd 1 in the same
      // child tick, and the parent may be told about fd 1 first. The check still bites — a child
      // that stopped redirecting plugin stdout never puts the needle on stderr at all, so this
      // fails at the deadline — and stream-wait.js words a deadline differently from an absence so
      // "it had not arrived yet" is never reported as "it never happened".
      await childStderr.waitFor(FIXTURE_STDOUT_NOISE, {
        timeoutMs: 10000,
        what: "the plugin's stdout write",
      });
      await childStderr.waitFor('fixture: loaded', { timeoutMs: 10000, what: "the plugin's console.log" });
    });

    // --- deactivate -----------------------------------------------------------------------------
    await check('sandbox/deactivate makes the child stop holding the plugin', async () => {
      const result = await client.request(
        { method: SANDBOX_DEACTIVATE_METHOD, params: { pluginId: 'fixture-1' } },
        SandboxDeactivateResultSchema,
      );
      assert.equal(result.removed.tools, 3);
      assert.equal(result.removed.prompts, 1);
      assert.equal(result.removed.resources, 1);
      assert.deepEqual(result.removalFailures, []);
      const listed = await client.listTools();
      assert.deepEqual(listed.tools, [], 'a deactivated plugin must not still be listed by the child');
    });

    await check('the priming registrations are not visible as capabilities', async () => {
      const listed = await client.listPrompts();
      assert.deepEqual(
        listed.prompts.map((prompt) => prompt.name),
        [],
        'the throwaway registration that initialises the SDK handlers must not survive as a capability',
      );
    });

    // --- what the child refuses to load ---------------------------------------------------------
    await check('an entry that escapes the bundle dist/ is refused, not required', async () => {
      // `entry` is the one field on this path the PLUGIN controls, so it is the one the child cannot
      // take on trust. Under --permission a read outside the grant would be refused anyway — but the
      // union grant covers every shared-tier bundle directory (§9: co-tenants are not isolated from
      // each other), so "outside dist" and "outside the grant" are different sets, and this check is
      // the one that still holds inside the grant.
      const escaped = path.dirname(escapingRoot);
      fs.writeFileSync(
        path.join(escaped, 'outside.js'),
        'module.exports = { createPlugin() { throw new Error("this file must never be required"); } };\n',
      );
      await assert.rejects(
        client.request(
          { method: SANDBOX_ACTIVATE_METHOD, params: { pluginId: 'escaper', rootDir: escapingRoot } },
          SandboxActivateResultSchema,
          { timeout: REQUEST_TIMEOUT_MS },
        ),
        /escapes the bundle's dist\/ directory/,
      );
    });

    await check('a relative rootDir is refused rather than resolved against the child’s cwd', async () => {
      // The grant set is computed by the host BEFORE spawn and names absolute paths (§4.2). A
      // relative one would be checked against one path and granted for another, and the mismatch
      // would surface as a permission refusal that looks like a sandbox bug.
      await assert.rejects(
        client.request(
          { method: SANDBOX_ACTIVATE_METHOD, params: { pluginId: 'relative', rootDir: 'plugins/somewhere' } },
          SandboxActivateResultSchema,
          { timeout: REQUEST_TIMEOUT_MS },
        ),
        /absolute rootDir/,
      );
    });
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    fs.rmSync(path.dirname(escapingRoot), { recursive: true, force: true });
  }

  // --- the crash contract, ratified 2026-08-19 question 4 ---------------------------------------
  await check('an interrupted call is machine-distinguishable from a permission refusal', () => {
    const result = buildSandboxOutcomeUnknownResult('shared', 'fixture_reads_a_file');
    assert.equal(result.structuredContent.sandbox.code, SANDBOX_OUTCOME_UNKNOWN_CODE);
    assert.equal(result.structuredContent.sandbox.outcome, 'unknown');
    // THE DISTINCTNESS THAT MATTERS: reusing a refusal code here would make a crash indistinguishable
    // from a denial, and an operator would grant a permission to fix a process that died.
    assert.equal(
      describePermissionDenial({ code: SANDBOX_OUTCOME_UNKNOWN_CODE }),
      null,
      'the crash code must not be classified as a runtime permission refusal',
    );
    assert.equal(result.structuredContent.denied, undefined);
    assert.match(result.content[0].text, /UNKNOWN/);
    assert.match(result.content[0].text, /NOT been retried/);
  });

  // --- anti-drift ------------------------------------------------------------------------------
  await check("the child captures registrations with the HOST loader's proxy, not a copy of it", () => {
    // This used to be a source-scanning comparison of two mirrored implementations, because the
    // host's createCaptureProxy was not exported. It now is, and the child imports it — so the
    // property that assertion was approximating (both sides intercept the same registration
    // methods, or the sandbox silently drops a capability) is true by construction. What is left to
    // guard is that nobody reintroduces the copy.
    const childSource = fs.readFileSync(path.join(REPO_ROOT, 'src', 'sandbox', 'child-host.ts'), 'utf8');
    assert.ok(
      /import \{[^}]*\bcreateCaptureProxy\b[^}]*\} from '\.\.\/plugins\/plugin-loader'/s.test(childSource),
      'the child must import createCaptureProxy from the host loader',
    );
    assert.doesNotMatch(
      childSource,
      /function createCaptureProxy/,
      'a second capture proxy is back in the child; a method the host intercepts and this one does ' +
        'not is a capability the sandbox drops without saying so',
    );
    const hostSource = fs.readFileSync(LOADER_SOURCE, 'utf8');
    assert.match(hostSource, /export function createCaptureProxy/, 'the host loader must keep exporting it');
  });

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall sandbox child IPC checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
