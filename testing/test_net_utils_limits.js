'use strict';

// The net-utils tools: what reaches the programs they run, and the limits on mcp_od_net_wget.

const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const path = require('node:path');
const { installFakePrograms, runChecks, callTool } = require('./helpers/fake_programs');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const { isPublicAddress } = require(path.resolve(__dirname, '../dist-ts/plugins/src/net-utils/src/http-fetch.js'));
const LIMIT = 2 * 1024 * 1024;
const ENCODED = {
  gzip: ['gzip', zlib.gzipSync('hello')],
  'gzip-cut': ['gzip', zlib.gzipSync('hello').subarray(0, -8)],
  deflate: ['deflate', zlib.deflateSync('hello')],
  'deflate-raw': ['deflate', zlib.deflateRawSync('hello')],
  br: ['br', zlib.brotliCompressSync('hello')],
  both: ['gzip, br', zlib.brotliCompressSync(zlib.gzipSync('hello'))],
  other: ['x-unknown', 'hello'],
  empty: ['gzip', ''],
};

async function main() {
  const echo = (args) => print(`ran ${args.join(' ')}`);
  const programs = installFakePrograms({ ping: echo, whois: echo, arp: echo, ifconfig: echo, route: echo, ip: echo });
  const seen = [];
  const server = http.createServer((request, response) => {
    seen.push(request.url);
    const hop = /^\/hop\/(\d+)$/.exec(request.url);
    if (hop) {
      response.writeHead(302, { location: Number(hop[1]) > 0 ? `/hop/${hop[1] - 1}` : '/plain' }).end('moved');
    } else if (request.url === '/file') {
      response.writeHead(302, { location: 'file:///etc/hosts' }).end();
    } else if (request.url === '/endless') {
      const block = Buffer.alloc(64 * 1024, 'x');
      const push = () => {
        while (!response.destroyed && response.write(block));
      };
      response.on('drain', push);
      push();
    } else if (request.url === '/bomb') {
      response.writeHead(200, { 'content-encoding': 'gzip' }).end(zlib.gzipSync(Buffer.alloc(LIMIT * 8, 'z')));
    } else if (request.url === '/exact') {
      response.end(Buffer.alloc(LIMIT, 'e'));
    } else if (request.url === '/switch') {
      response.socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n');
    } else if (request.url === '/unstated') {
      // Neither a length nor chunks: the body ends when the connection does.
      response.socket.write('HTTP/1.1 200 OK\r\n\r\nxx');
    } else if (request.url.startsWith('/encoded/')) {
      const [encoding, body] = ENCODED[request.url.slice(9)];
      response.writeHead(200, { 'content-encoding': encoding }).end(body);
    } else if (request.url === '/drip') {
      response.write('a');
      const timer = setInterval(() => response.write('a'), 100);
      response.on('close', () => clearInterval(timer));
    } else {
      response.end(`plain ${request.headers['user-agent']}`);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const plugin = await captureTypedPlugin('net-utils');
  const call = (tool, input, extra) => callTool(plugin, `mcp_od_net_${tool}`, input, extra);
  const get = (url, options, extra) => call('wget', { url: base + url, ...options }, extra);

  await runChecks('test_net_utils_limits', [
    [
      'a host that is an option is refused by every tool',
      async () => {
        for (const value of ['-f', '--help', '-h x', 'a b', 'a;b', '']) {
          for (const [tool, input] of [
            ['ping', { host: value }],
            ['nslookup', { host: value }],
            ['nslookup', { host: 'example.com', server: value || '-' }],
            ['telnet', { host: value, port: server.address().port }],
            ['route', { destination: value }],
            ['arp', { host: value }],
            ['whois', { query: value }],
            ['whois', { query: 'example.com', server: value }],
            ['ifconfig', { interface: value }],
          ]) {
            assert.ok((await call(tool, input)).refused, `${tool} ${JSON.stringify(input)}`);
          }
        }
        assert.ok((await call('ifconfig', { interface: 'eth0 down' })).refused);
        assert.ok((await call('ifconfig', { interface: 'a'.repeat(16) })).refused);
        assert.equal(programs.calls().length, 0, 'nothing may run');
      },
    ],
    [
      'a valid value reaches the program unchanged, after the end-of-options marker where it has one',
      async () => {
        const ran = async (tool, input) => {
          programs.reset();
          assert.equal((await call(tool, input)).refused, undefined);
          return programs.calls()[0].args;
        };
        assert.deepEqual((await ran('ping', { host: '2001:db8::1' })).slice(-2), ['--', '2001:db8::1']);
        assert.deepEqual(await ran('whois', { query: '192.0.2.0/24' }), ['--', '192.0.2.0/24']);
        assert.deepEqual(await ran('whois', { query: 'AS64496', server: 'whois.example' }), [
          '-h',
          'whois.example',
          '--',
          'AS64496',
        ]);
        assert.deepEqual(await ran('arp', { host: '192.0.2.1' }), ['-a', '--', '192.0.2.1']);
        assert.deepEqual(await ran('whois', { query: '64496' }), ['--', '64496']);
        assert.deepEqual(await ran('ifconfig', { interface: 'br-lan' }), ['br-lan']);
      },
    ],
    [
      'a route lookup asks for one address, over the interface a zone names',
      async () => {
        // Elsewhere the route program, or tracert, takes the destination itself.
        if (process.platform !== 'linux') return;
        const ran = async (input) => {
          programs.reset();
          assert.equal((await call('route', input)).refused, undefined);
          return programs.calls().map(({ name, args }) => [name, ...args]);
        };
        assert.deepEqual(await ran({ destination: '192.0.2.1' }), [['ip', 'route', 'get', '192.0.2.1']]);
        assert.deepEqual(await ran({ destination: 'fe80::1%eth0' }), [
          ['ip', 'route', 'get', 'fe80::1', 'oif', 'eth0'],
        ]);
        // ip takes no names, so the tool looks the address up.
        const [[, , , address]] = await ran({ destination: 'localhost' });
        assert.ok(['127.0.0.1', '::1'].includes(address), address);
        assert.deepEqual(await ran({}), [['route', '-n']]);
      },
    ],
    [
      'redirects stop at the limit the caller gave',
      async () => {
        const followed = (await get('/hop/2')).data;
        assert.deepEqual([followed.status, followed.redirects, followed.final_url], [200, 3, `${base}/plain`]);
        seen.length = 0;
        const none = (await get('/hop/2', { max_redirect: 0 })).data;
        assert.deepEqual([none.status, none.redirects, none.headers.location], [302, 0, '/hop/1']);
        assert.deepEqual(seen, ['/hop/2']);
        const one = (await get('/hop/2', { max_redirect: 1 })).data;
        assert.deepEqual([one.status, one.redirects, one.final_url], [302, 1, `${base}/hop/1`]);
        assert.match(String((await get('/file')).refused), /Only http/);
      },
    ],
    [
      'the body is cut off at 2 MiB, before and after decompression',
      async () => {
        for (const url of ['/endless', '/bomb']) {
          const { data } = await get(url);
          assert.deepEqual([data.body.length, data.truncated], [LIMIT, true], url);
        }
        const exact = (await get('/exact')).data;
        assert.deepEqual([exact.body.length, exact.truncated], [LIMIT, undefined]);
      },
    ],
    [
      'an encoded body is decoded, cut-off and unusual ones included',
      async () => {
        for (const name of Object.keys(ENCODED)) {
          const { data, refused } = await get(`/encoded/${name}`);
          assert.equal(data?.body, name === 'empty' ? '' : 'hello', `${name}: ${refused}`);
        }
      },
    ],
    [
      'an answer that switches protocol ends the fetch',
      async () => {
        assert.match(String((await get('/switch', { timeout: 2 })).refused), /another protocol/);
      },
    ],
    [
      'a stop is an error even when the body has no stated length',
      async () => {
        assert.match(String((await get('/unstated', { timeout: 1 })).refused), /did not finish within 1 seconds/);
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 200);
        assert.match(String((await get('/unstated', {}, { signal: controller.signal })).refused), /cancelled/);
      },
    ],
    [
      'the time limit covers the body, and cancelling ends the fetch',
      async () => {
        const started = Date.now();
        assert.match(String((await get('/drip', { timeout: 1 })).refused), /did not finish within 1 seconds/);
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 200);
        assert.match(String((await get('/drip', {}, { signal: controller.signal })).refused), /cancelled/);
        assert.ok(Date.now() - started < 5000);
      },
    ],
    [
      'the operator can limit the tool to the public internet',
      async () => {
        assert.equal((await get('/plain', { user_agent: 'probe/1' })).data.body, 'plain probe/1');
        process.env.MCP_OD_FETCH_PUBLIC_ONLY = 'on';
        seen.length = 0;
        try {
          const { port } = server.address();
          for (const host of ['127.0.0.1', 'localhost', '127.1', '2130706433', '[::ffff:127.0.0.1]', '[::1]']) {
            const { refused } = await call('wget', { url: `http://${host}:${port}/plain` });
            assert.match(String(refused), /MCP_OD_FETCH_PUBLIC_ONLY/, host);
          }
          assert.deepEqual(seen, [], 'no request may be sent');
        } finally {
          delete process.env.MCP_OD_FETCH_PUBLIC_ONLY;
        }
        for (const address of ['8.8.8.8', '2606:4700::1111']) assert.equal(isPublicAddress(address), true, address);
        for (const address of [
          '10.1.2.3',
          '100.64.0.1',
          '169.254.169.254',
          '172.31.0.1',
          '192.168.1.1',
          '0.0.0.0',
          '224.0.0.1',
          '::',
          'fd00::1',
          'fe80::1',
          '64:ff9b::a00:1',
          '2002:a00:1::',
          '2001:db8::1',
        ]) {
          assert.equal(isPublicAddress(address), false, address);
        }
      },
    ],
  ]);
  server.closeAllConnections();
  server.close();
  programs.restore();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
