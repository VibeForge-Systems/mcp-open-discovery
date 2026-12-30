'use strict';

// realm and verify_ssl were promoted out of a free-text notes field so an operator could SEE the
// TLS posture of a credential. That only works if the list view actually shows them.
//
// It did not. The fields were added to the type, persisted by the store and returned by
// listCredentials, but the markdown renderer still emitted the original four columns
// (ID | Type | Username | URL), so the posture stayed invisible in the exact place someone would
// look for it. Caught by running the tool against a live server rather than by any test.
//
// The subtle half is the UNSET case. An absent verify_ssl means verification is ON, so a blank
// cell reads as the opposite of the truth — precisely the misleading-by-omission problem that
// promoting the field out of free text was meant to solve. Unset must say what the default is.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const REPO = path.resolve(__dirname, '..');
const CREDS_DIST = path.join(REPO, 'dist-ts', 'plugins', 'src', 'credentials', 'src');

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

// DATA_DIR is captured at module load by the vendored creds-crypto, so the whole plugin tree has
// to be evicted, not just the entry point.
function purge() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(CREDS_DIST + path.sep)) delete require.cache[key];
  }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-credlist-'));
  const saved = { DATA_DIR: process.env.DATA_DIR, MCP_CREDS_KEY: process.env.MCP_CREDS_KEY };
  process.env.DATA_DIR = dir;
  delete process.env.MCP_CREDS_KEY;
  purge();

  try {
    const store = require(path.join(CREDS_DIST, 'store.js'));

    // Three postures an operator needs to tell apart at a glance.
    await store.addCredential({
      id: 'verifying',
      type: 'password',
      password: 'p',
      url: 'https://a:8006',
      verify_ssl: true,
      realm: 'pve',
    });
    await store.addCredential({
      id: 'insecure',
      type: 'password',
      password: 'p',
      url: 'https://b:8006',
      verify_ssl: false,
    });
    await store.addCredential({ id: 'legacy', type: 'password', password: 'p', url: 'https://c:8006' });
    // A Proxmox API token: identity in username, secret in apiKey, realm embedded in the identity.
    await store.addCredential({
      id: 'token',
      type: 'apiKey',
      username: 'root@pam!mcp-readonly',
      apiKey: 's3cr3t',
      url: 'https://d:8006',
      verify_ssl: true,
    });

    const plugin = await captureTypedPlugin('credentials');
    const list = plugin.tools.find((tool) => tool.name === 'mcp_od_credentials_list');
    assert.ok(list, 'mcp_od_credentials_list must be registered');

    const response = await list.handler({ response_format: 'markdown' });
    const markdown = response.content[0].text;

    check('the table exposes Realm and Verify TLS columns', () => {
      assert.match(markdown, /\| Realm \| Verify TLS \|/, `columns missing from header: ${markdown.split('\n')[2]}`);
      // The separator row must gain cells too, or the table renders broken.
      const header = markdown.split('\n').filter((line) => line.startsWith('|'));
      const headerCells = (header[0].match(/\|/g) || []).length;
      const separatorCells = (header[1].match(/\|/g) || []).length;
      assert.equal(separatorCells, headerCells, 'separator row must have as many cells as the header');
    });

    check('an explicit verify_ssl:false is visible and emphasised', () => {
      const row = markdown.split('\n').find((line) => line.includes('| insecure |'));
      assert.ok(row, 'the insecure credential must appear');
      assert.match(row, /\*\*no\*\*/, 'a disabled TLS check should stand out, not read like any other cell');
    });

    check('an explicit verify_ssl:true reads as yes, with its realm', () => {
      const row = markdown.split('\n').find((line) => line.includes('| verifying |'));
      assert.match(row, /\| yes \|/);
      assert.match(row, /\| pve \|/, 'an explicit realm must be shown rather than assumed');
    });

    check('UNSET states name their default instead of rendering blank', () => {
      const row = markdown.split('\n').find((line) => line.includes('| legacy |'));
      assert.ok(row, 'the credential with neither field must appear');
      assert.match(row, /default: verify/, 'unset verify_ssl must say verification is on, not leave a gap');
      assert.match(row, /default: pam/, 'unset realm must name the default');
      assert.doesNotMatch(row, /\|\s*\|\s*$/, 'no trailing empty cell — blank reads as off');
      assert.doesNotMatch(row, /undefined/, 'must never render the text undefined');
    });

    check('an apiKey credential does not claim a realm it never consults', () => {
      // A Proxmox API token carries its realm INSIDE the identifier (root@pam!mcp-readonly), and
      // nothing reads the standalone realm field for one. Rendering "pam" beside it implied a
      // setting that is read and honoured when it is neither — the same misleading-by-omission
      // this column exists to prevent, just inverted: asserting a value rather than hiding one.
      const row = markdown.split('\n').find((line) => line.includes('| token |'));
      assert.ok(row, 'the token credential must appear');
      assert.match(row, /in token id/, 'the realm cell must point at where the realm actually lives');
      assert.doesNotMatch(row, /default: pam/, 'it must not offer a default for a field nobody reads');
      assert.match(row, /root@pam!mcp-readonly/, 'the identifier itself stays visible');
      // verify_ssl DOES apply to a token, so it must still be reported normally.
      assert.match(row, /\| yes \|/, 'TLS posture is real for a token and must still show');
    });

    check('markdown mode carries no structuredContent', () => {
      // Not incidental: attaching it would let a client render the structured object in
      // preference to content[0].text and hide this table entirely — the bug fixed in #31.
      assert.ok(!('structuredContent' in response), 'markdown responses must not carry structuredContent');
    });

    const asJson = await list.handler({ response_format: 'json' });
    check('json mode reports the stored booleans faithfully', () => {
      const parsed = JSON.parse(asJson.content[0].text);
      const byId = Object.fromEntries(parsed.credentials.map((c) => [c.id, c]));
      assert.equal(byId.verifying.verify_ssl, true);
      assert.equal(byId.insecure.verify_ssl, false);
      assert.equal(byId.verifying.realm, 'pve');
      // Absent rather than a fabricated default: unset is genuinely unset, and the consumer-side
      // fallback (proxmox reading a legacy notes marker) is the one place that resolves it.
      assert.equal(byId.legacy.verify_ssl, undefined, 'unset must not be invented as a boolean');
    });

    if (failures > 0) {
      console.error(`FAIL test_credentials_list_rendering (${failures} assertion(s) failed)`);
      process.exit(1);
    }
    console.log('PASS test_credentials_list_rendering');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    purge();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
