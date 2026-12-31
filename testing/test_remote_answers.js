'use strict';

// What proxmox, zabbix and openapi-bridge do with text and data from another system: an answer that
// lacks what identifies its records is an error where it arrives, and text in it stays text in the
// markdown that operators and models read.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runChecks } = require('./helpers/fake_programs');
const { randomInputs, testSeed } = require('./helpers/random_inputs');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const SRC = path.resolve(__dirname, '../dist-ts/plugins/src');
const built = (plugin, file) => require(path.join(SRC, plugin, 'src', file));
const answers = built('proxmox', 'answers.js');
const { tableCell, jsonBlock } = built('proxmox', 'markdown-text.js');
const { registerManagementTools } = built('openapi-bridge', 'management-tools.js');

/** Forges a table row, a heading, an image that calls out, HTML, and an end to a code block. */
const HOSTILE = 'x |\n| forged | row |\r\n# heading\u2028```\n![i](https://x.invalid/?q) <img src=x> \u202e\\';
const FORGED = /^\| forged|^# heading|^```$|[\u2028\u202e]/m;

const seed = testSeed();

async function main() {
  console.log(`  seed ${seed}`);
  await runChecks('test_remote_answers', [
    [
      'an answer from Proxmox without what identifies its records is refused, by the name of the field',
      () => {
        const cases = [
          ['NodesAnswer', [{ node: 'a', status: 'online' }, { status: 'online' }], /1\.node/],
          ['NodesAnswer', [{ node: '', status: 'online' }], /0\.node/],
          ['NodesAnswer', [{ node: 'a' }], /0\.status/],
          ['NodesAnswer', { node: 'a' }, /the answer/],
          ['NodesAnswer', ['a'], /\(0:/],
          ['GuestsAnswer', [{ name: 'vm', status: 'running' }], /0\.vmid/],
          ['GuestsAnswer', [{ vmid: {}, status: 'running' }], /0\.vmid/],
          ['GuestsAnswer', [{ vmid: 100 }], /0\.status/],
          ['StorageAnswer', [{ type: 'dir' }], /0\.storage/],
          ['NetworksAnswer', [{ type: 'eth' }], /0\.iface/],
          ['ResourcesAnswer', [{ type: 'node' }], /0\.id/],
          ['GuestStatusAnswer', { cpu: 1 }, /status/],
          ['NodeStatusAnswer', [], /the answer/],
          ['GuestConfigAnswer', 'text', /the answer/],
        ];
        for (const [name, data, where] of cases) {
          assert.throws(() => answers.checkAnswer(answers[name], data), where, `${name} ${JSON.stringify(data)}`);
        }
        // The error names fields, not what was in them, and not a thousand of them.
        const many = Array.from({ length: 1000 }, () => ({ node: 5, status: 'private text' }));
        assert.throws(
          () => answers.checkAnswer(answers.NodesAnswer, many),
          ({ message }) => message.length < 500 && /and 997 more/.test(message) && !/private/.test(message),
        );
      },
    ],
    [
      'fields that Proxmox adds, renames or changes the type of do not break a tool',
      () => {
        const node = { node: 'a', status: 'online', cpu: { odd: true }, added: [1], maxmem: '5' };
        assert.deepEqual(answers.checkAnswer(answers.NodesAnswer, [node]), [node]);
        assert.deepEqual(answers.checkAnswer(answers.NodesAnswer, null), []);
        assert.deepEqual(answers.checkAnswer(answers.GuestConfigAnswer, null), {});
        assert.equal(answers.checkAnswer(answers.GuestsAnswer, [{ vmid: '100', status: 'x' }])[0].vmid, '100');
      },
    ],
    [
      'no key of an answer sets a prototype, and a long text is cut',
      () => {
        const data = JSON.parse('{"name":"vm","__proto__":{"admin":true},"deep":[{"__proto__":{"admin":true}}]}');
        data.description = 'd'.repeat(100_000);
        const checked = answers.checkAnswer(answers.GuestConfigAnswer, data);
        assert.deepEqual(Object.keys(checked).sort(), ['deep', 'description', 'name']);
        assert.equal(checked.admin, undefined);
        assert.equal(checked.deep[0].admin, undefined);
        assert.equal({}.admin, undefined);
        assert.ok(checked.description.length < 17_000);
        assert.match(checked.description, /83616 more characters/);
      },
    ],
    [
      'the three plugins share one escaping helper, and none has its own',
      () => {
        const read = (file) => fs.readFileSync(path.resolve(__dirname, '../plugins', file), 'utf8');
        const canonical = read('scripts/markdown-text-canonical.ts');
        for (const [plugin, user] of [
          ['proxmox', 'render.ts'],
          ['zabbix', 'index.ts'],
          ['openapi-bridge', 'management-tools.ts'],
        ]) {
          assert.equal(read(`src/${plugin}/src/markdown-text.ts`), canonical, plugin);
          assert.match(read(`src/${plugin}/src/${user}`), /from '\.\/markdown-text'/, plugin);
        }
      },
    ],
    [
      'whatever the text, a cell is one line and cannot end itself, and a JSON block keeps the data',
      () => {
        const random = randomInputs(seed);
        for (let round = 0; round < 20_000; round += 1) {
          const text = random.text(12);
          const shown = JSON.stringify(text);
          const cell = tableCell(text);
          assert.doesNotMatch(cell, /[\r\n\u2028\u2029\u0000-\u001f]/, shown);
          // With every escaped character taken out, nothing with a meaning is left.
          assert.doesNotMatch(cell.replace(/\\[\\|<[]/g, ''), /[\\|<[]/, shown);
          const block = jsonBlock({ [text]: [text] });
          assert.match(block, /^```json\n[^]*\n```$/, shown);
          assert.equal(block.match(/^ {0,3}```/gm).length, 2, shown);
          assert.doesNotMatch(block, /[\u2028\u200b\u202e]/, shown);
          assert.deepEqual(JSON.parse(block.slice(8, -4)), { [text]: [text] }, shown);
        }
        assert.equal(jsonBlock(undefined), '```json\nnull\n```');
      },
    ],
    [
      'zabbix shows remote text inside a JSON block, and the data comes through whole',
      async () => {
        Object.assign(process.env, { ZABBIX_USERNAME: 'u', ZABBIX_PASSWORD: 'p' });
        process.env.ZABBIX_BASE_URL = 'http://zabbix.example.invalid';
        const realFetch = global.fetch;
        global.fetch = async (_url, init) => {
          const { method } = JSON.parse(init.body);
          const lists = { hostgroups: [], parentTemplates: [], interfaces: [], tags: [] };
          const host = { ...lists, hostid: '1', host: 'h', name: HOSTILE, status: '0' };
          const results = {
            'apiinfo.version': '6.4.21',
            'user.login': 'session',
            'host.get': [host],
            'hostgroup.get': [{ name: HOSTILE }],
          };
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: results[method] }));
        };
        try {
          const plugin = await captureTypedPlugin('zabbix');
          const tool = plugin.findTool('mcp_od_zabbix_host_discover');
          const args = (input) => tool.inputSchema.parse({ response_format: 'markdown', ...input });
          const text = (await tool.handler(args({}))).content[0].text;
          const [, block] = /\n```json\n([^]*)\n```$/.exec(text);
          assert.equal(JSON.parse(block)[0].displayName, HOSTILE);
          assert.doesNotMatch(text.replace('\n```json\n', '').slice(0, -4), FORGED);

          const missing = await tool.handler(args({ groupFilter: 'nosuch' }));
          assert.match(missing.content[0].text, /Existing groups: x \|/);
          assert.doesNotMatch(missing.content[0].text, FORGED);
        } finally {
          global.fetch = realFetch;
        }
      },
    ],
    [
      'openapi-bridge shows text of a document as text',
      async () => {
        const tools = {};
        registerManagementTools({ registerTool: (name, _config, handler) => (tools[name] = handler) }, () => ({
          specs: [
            {
              apiId: 'pets',
              toolCount: 1,
              toolNames: ['pets_list'],
              loadedAt: 'now',
              source: HOSTILE,
              baseUrl: 'https://api.example.invalid',
              skippedOperations: [{ operation: `GET /${HOSTILE}`, reason: HOSTILE }],
            },
          ],
          failedSpecs: [{ apiId: 'bad', source: HOSTILE, reason: HOSTILE }],
        }));
        for (const [name, handler] of Object.entries(tools)) {
          const { text } = (await handler({ response_format: 'markdown' })).content[0];
          assert.doesNotMatch(text, FORGED, name);
          assert.doesNotMatch(text, /(^|[^\\])(\[i\]|<img)/, name);
          const { structuredContent } = await handler({ response_format: 'json' });
          assert.equal(structuredContent.failedSpecs[0].reason, HOSTILE, 'the json format has the text as it is');
        }
      },
    ],
  ]);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
