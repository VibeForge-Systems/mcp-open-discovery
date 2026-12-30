'use strict';

// Where a URL install may connect, how long it may take and how much it may read. Every server here is
// on 127.0.0.1, so each case that is meant to get through names it in PLUGIN_DOWNLOAD_PRIVATE_HOSTS.

const assert = require('node:assert/strict');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');

const store = require('./helpers/plugin_store.js');
const { startHttp } = require('./helpers/http_fixture.js');
const { listenEphemeral } = require('./helpers/ephemeral.js');
const { manager, db, refusal, withEnv, writeZip, pluginZip, REPO } = store;
const { downloadPluginArchive, isPublicAddress, MAX_CONCURRENT_DOWNLOADS, MAX_REDIRECTS } = require(
  path.join(REPO, 'dist-ts/src/plugins/marketplace/archive-download.js'),
);
const { createAppConfig } = require(path.join(REPO, 'dist-ts/src/server.js'));

const { check, finish } = store.suite('test_plugin_download_policy');
const HTTP_ALLOWED = { PLUGIN_ALLOW_INSECURE_DOWNLOAD: 'true' };
const portOf = (url) => new URL(url).port;
const hostOf = (url) => new URL(url).host;
const sendZip = (res, body, headers = {}) =>
  res.writeHead(200, { 'content-type': 'application/zip', 'content-length': body.length, ...headers }).end(body);
const redirectTo = (res, location) => res.writeHead(302, { location }).end();

/** Answer lookups of the names in `table` with its addresses. Returns the names that were looked up. */
async function withNames(table, run) {
  const { lookup } = dns;
  const asked = [];
  dns.lookup = (hostname, options, callback) => {
    asked.push(hostname);
    const addresses = (table[hostname] ?? []).map((address) => ({ address, family: net.isIP(address) }));
    setImmediate(() => callback(addresses.length ? null : new Error(`no such name ${hostname}`), addresses));
  };
  try {
    await run(asked);
  } finally {
    dns.lookup = lookup;
  }
}

async function main() {
  await check('an install follows redirects, and what it installs is the file at the end', async () => {
    const zip = pluginZip({ name: 'redirected' });
    const files = await startHttp((res) => sendZip(res, zip));
    const front = await startHttp((res, hit) =>
      hit.url === '/download' ? redirectTo(res, '/second') : redirectTo(res, `${files.url}/file.zip`),
    );
    const env = { ...HTTP_ALLOWED, PLUGIN_DOWNLOAD_PRIVATE_HOSTS: '127.0.0.1' };
    await withEnv(env, async () => {
      const installed = await manager.install(`${front.url}/download`);
      assert.equal(installed.pluginId, 'redirected@1.0.0');
      assert.equal(installed.signatureVerified, true);
      assert.equal(db.getPlugin(installed.pluginId).source_url, `${front.url}/download`);
    });
    assert.deepEqual([front.hits.length, files.hits.length], [2, 1]);
    await Promise.all([front.close(), files.close()]);
  });

  await check('a redirect to a loopback or private address is refused, and nothing is sent there', async () => {
    const inside = await startHttp((res) => sendZip(res, pluginZip()));
    let target;
    const front = await startHttp((res) => redirectTo(res, target));
    const env = { ...HTTP_ALLOWED, PLUGIN_DOWNLOAD_PRIVATE_HOSTS: hostOf(front.url) };
    await withEnv(env, () =>
      withNames({ 'internal.example': ['127.0.0.1'], 'mixed.example': ['93.184.215.14', '10.0.0.8'] }, async () => {
        const port = portOf(inside.url);
        for (target of [
          `${inside.url}/x`,
          `http://internal.example:${port}/`,
          `http://mixed.example:${port}/`,
          `http://[::1]:${port}/`,
          `http://[::ffff:127.0.0.1]:${port}/`,
          `http://2130706433:${port}/`,
          'http://169.254.169.254/latest/meta-data/',
        ]) {
          const error = await refusal(() => manager.install(`${front.url}/download`));
          assert.equal(error.code, 'DOWNLOAD_DESTINATION_REFUSED', `${target}: ${error.message}`);
        }
      }),
    );
    assert.equal(inside.hits.length, 0);
    await Promise.all([front.close(), inside.close()]);
  });

  await check(`more than ${MAX_REDIRECTS} redirects are refused`, async () => {
    const loop = await startHttp((res) => redirectTo(res, '/again'));
    await withEnv({ ...HTTP_ALLOWED, PLUGIN_DOWNLOAD_PRIVATE_HOSTS: '127.0.0.1' }, async () => {
      assert.equal((await refusal(() => downloadPluginArchive(loop.url))).code, 'DOWNLOAD_TOO_MANY_REDIRECTS');
    });
    assert.equal(loop.hits.length, MAX_REDIRECTS + 1);
    await loop.close();
  });

  await check('plain http is refused unless PLUGIN_ALLOW_INSECURE_DOWNLOAD is on, also after a redirect', async () => {
    const server = await startHttp((res) => sendZip(res, pluginZip({ name: 'plain' })));
    await withEnv({ PLUGIN_DOWNLOAD_PRIVATE_HOSTS: '127.0.0.1' }, async () => {
      assert.equal((await refusal(() => manager.install(server.url))).code, 'DOWNLOAD_INSECURE');

      // An https answer that redirects to http. The first hop is a stand-in for a TLS server.
      const front = await startHttp((res) => redirectTo(res, server.url));
      const { get } = https;
      https.get = (_url, options, callback) => http.get(front.url, { signal: options.signal }, callback);
      try {
        assert.equal((await refusal(() => manager.install('https://127.0.0.1/x'))).code, 'DOWNLOAD_INSECURE');
      } finally {
        https.get = get;
      }
      assert.equal(front.hits.length, 1);
      await front.close();
    });
    assert.equal(server.hits.length, 0);
    for (const source of ['http://user@/', 'https://']) {
      assert.equal((await refusal(() => downloadPluginArchive(source))).code, 'DOWNLOAD_URL_INVALID', source);
    }
    await server.close();
  });

  await check('the address that was checked is the one connected to, and a name is looked up once', async () => {
    const zip = pluginZip({ name: 'named' });
    const server = await startHttp((res) => sendZip(res, zip));
    const url = `http://private.example:${portOf(server.url)}/`;
    await withNames({ 'private.example': ['127.0.0.1'] }, async (asked) => {
      await withEnv(HTTP_ALLOWED, async () => {
        assert.equal((await refusal(() => downloadPluginArchive(url))).code, 'DOWNLOAD_DESTINATION_REFUSED');
      });
      await withEnv({ ...HTTP_ALLOWED, PLUGIN_DOWNLOAD_PRIVATE_HOSTS: 'other.example, private.example' }, async () => {
        assert.deepEqual(await downloadPluginArchive(url), zip);
      });
      assert.deepEqual(asked, ['private.example', 'private.example']);
    });
    assert.equal(server.hits.length, 1);
    await server.close();
  });

  await check('only addresses on the public internet count as public', () => {
    for (const address of ['93.184.215.14', '1.1.1.1', '2606:4700::1111', '64:ff9b::101:101']) {
      assert.equal(isPublicAddress(address), true, address);
    }
    for (const address of [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.0.1',
      '127.8.8.8',
      '169.254.169.254',
      '172.31.0.1',
      '192.168.1.1',
      '198.18.0.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '::ffff:10.0.0.1',
      'fe80::1',
      'fe80::1%eth0',
      'fd00::1',
      'ff02::1',
      '2001:db8::1',
      '2002:7f00:1::',
      '64:ff9b::7f00:1',
      '64:ff9b::a00:1',
      'not an address',
    ]) {
      assert.equal(isPublicAddress(address), false, address);
    }
  });

  await check('a download that trickles is cut off at the deadline, and deactivate does not wait for it', async () => {
    const { pluginId } = await manager.install(writeZip({ name: 'slow' }));
    const timers = new Set();
    let requested;
    const arrived = new Promise((resolve) => (requested = resolve));
    const server = await startHttp((res) => {
      res.writeHead(200, { 'content-type': 'application/zip' });
      timers.add(setInterval(() => res.write('PK'), 20));
      requested();
    });
    const env = { ...HTTP_ALLOWED, PLUGIN_DOWNLOAD_PRIVATE_HOSTS: '127.0.0.1', PLUGIN_DOWNLOAD_TIMEOUT_MS: '1500' };
    await withEnv(env, async () => {
      const started = Date.now();
      const update = refusal(() => manager.update('slow', server.url));
      await arrived;
      await manager.deactivate(pluginId);
      const waited = Date.now() - started;
      assert.ok(waited < 1000, `deactivate took ${waited} ms`);
      assert.equal(db.getPlugin(pluginId).lifecycle_state, 'inactive');

      const error = await update;
      assert.equal(error.code, 'DOWNLOAD_TIMEOUT', error.message);
      assert.ok(Date.now() - started < 3000);
    });
    assert.equal(db.getPlugin(pluginId).lifecycle_state, 'inactive', 'the failed update leaves it off');
    const events = db.getAuditLog(pluginId, 10).map((entry) => entry.event);
    assert.ok(events.includes('hot_swap_started') && events.includes('hot_swap_failed'), events.join());
    for (const timer of timers) clearInterval(timer);
    await server.close();
  });

  await check('only a few downloads run at once, and one that ends or fails makes room', async () => {
    const waiting = [];
    const web = await startHttp((res) => waiting.push(res));
    await withEnv({ ...HTTP_ALLOWED, PLUGIN_DOWNLOAD_PRIVATE_HOSTS: hostOf(web.url) }, async () => {
      const start = () => downloadPluginArchive(`${web.url}/x.zip`).then(Buffer.from, (error) => error);
      const until = async (count) => {
        while (waiting.length < count) await new Promise((resolve) => setTimeout(resolve, 5));
      };
      const running = Array.from({ length: 3 }, start);
      await until(3);
      const refused = await Promise.race([start(), new Promise((resolve) => setTimeout(resolve, 1000))]);
      assert.equal(refused?.code, 'DOWNLOAD_BUSY');
      assert.match(refused.message, /Try again/);
      assert.equal(waiting.length, MAX_CONCURRENT_DOWNLOADS, 'nothing was sent for the refused one');

      const zip = pluginZip();
      sendZip(waiting[0], zip);
      waiting[1].writeHead(500).end();
      assert.deepEqual(await running[0], zip);
      assert.equal((await running[1]).code, 'DOWNLOAD_FAILED');
      const next = [start(), start()];
      await until(5);
      for (const res of waiting.slice(2)) sendZip(res, zip);
      for (const done of [running[2], ...next]) assert.deepEqual(await done, zip);
    });
    await web.close();
  });

  await check('the size is bounded while the body arrives, stated length or not', async () => {
    let sent = 0;
    const server = await startHttp((res, hit) => {
      if (hit.url === '/stated') return sendZip(res, Buffer.alloc(5000));
      res.writeHead(200, { 'content-type': 'application/zip' });
      const more = () => {
        while (!res.destroyed && res.write(Buffer.alloc(65536))) sent += 65536;
      };
      res.on('drain', more);
      more();
    });
    const env = { ...HTTP_ALLOWED, PLUGIN_DOWNLOAD_PRIVATE_HOSTS: '127.0.0.1', PLUGIN_MAX_DOWNLOAD_BYTES: '4096' };
    await withEnv(env, async () => {
      for (const route of ['/stated', '/endless']) {
        assert.equal((await refusal(() => downloadPluginArchive(server.url + route))).code, 'DOWNLOAD_TOO_LARGE');
      }
    });
    assert.ok(sent < 64 * 1024 * 1024, `the server could send ${sent} bytes`);
    await server.close();
  });

  await check('an answer that is not a zip is refused without repeating what it was', async () => {
    let answer;
    const server = await startHttp((res) => answer(res));
    await withEnv({ ...HTTP_ALLOWED, PLUGIN_DOWNLOAD_PRIVATE_HOSTS: '127.0.0.1' }, async () => {
      for (const headers of [
        { 'content-type': 'text/x-internal-banner' },
        { 'content-type': 'application/zip', 'content-encoding': 'gzip' },
      ]) {
        answer = (res) => res.writeHead(200, headers).end('hello');
        const error = await refusal(() => manager.install(server.url));
        assert.equal(error.code, 'DOWNLOAD_NOT_AN_ARCHIVE');
        assert.doesNotMatch(error.message, /banner|gzip/);
      }
      answer = (res) => res.writeHead(404).end();
      assert.match((await refusal(() => manager.install(server.url))).message, /DOWNLOAD_FAILED.*404/);
      // Closes without an answer, then part way through one.
      answer = (res) => res.destroy();
      assert.equal((await refusal(() => manager.install(server.url))).code, 'DOWNLOAD_FAILED');
      answer = (res) => {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': 100 });
        res.write('PK', () => res.destroy());
      };
      assert.equal((await refusal(() => manager.install(server.url))).code, 'DOWNLOAD_FAILED');
    });
    await server.close();
  });

  await check('a proxy in the environment is used only when PLUGIN_DOWNLOAD_USE_PROXY is on', async () => {
    const zip = pluginZip({ name: 'proxied' });
    const server = await startHttp((res) => sendZip(res, zip));
    const tunnels = [];
    const proxy = http.createServer();
    const sockets = new Set();
    proxy.on('connect', (request, client) => {
      tunnels.push(request.url);
      const upstream = net.connect(portOf(server.url), '127.0.0.1', () => {
        client.write('HTTP/1.1 200 OK\r\n\r\n');
        client.pipe(upstream).pipe(client);
      });
      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.on('error', () => {});
      }
    });
    const proxyUrl = `http://127.0.0.1:${await listenEphemeral(proxy)}`;
    const env = {
      ...HTTP_ALLOWED,
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: 'direct.example',
      no_proxy: '',
    };
    await withEnv(env, () =>
      withNames({}, async () => {
        const direct = await refusal(() => downloadPluginArchive('http://repo.example/a.zip'));
        assert.match(direct.message, /PLUGIN_DOWNLOAD_USE_PROXY/, 'the refusal says a proxy is there');
        assert.deepEqual(tunnels, []);
        await withEnv({ PLUGIN_DOWNLOAD_USE_PROXY: 'true' }, async () => {
          assert.deepEqual(await downloadPluginArchive('http://repo.example/a.zip'), zip);
          await refusal(() => downloadPluginArchive('http://direct.example/a.zip'));
          const literal = await refusal(() => downloadPluginArchive('http://10.0.0.1/a.zip'));
          assert.equal(literal.code, 'DOWNLOAD_DESTINATION_REFUSED');
        });
        assert.deepEqual(tunnels, ['repo.example:80']);
      }),
    );
    for (const socket of sockets) socket.destroy();
    await Promise.all([server.close(), new Promise((resolve) => proxy.close(resolve))]);
  });

  await check('a setting nobody can use stops the server at start, by name', async () => {
    const bad = {
      PLUGIN_MAX_DOWNLOAD_BYTES: ['-1', '0', '64MiB', String(1024 ** 3)],
      PLUGIN_MAX_ARCHIVE_FILE_BYTES: ['-1', '0', '1e6', String(1024 ** 3)],
      PLUGIN_DOWNLOAD_TIMEOUT_MS: ['-1', '30s', '3600001'],
      PLUGIN_DOWNLOAD_PRIVATE_HOSTS: ['https://market.example', '*.example', 'host:99999'],
      PLUGIN_INSTALL_SOURCE_ROOTS: ['relative/path'],
      PLUGIN_ALLOW_INSECURE_DOWNLOAD: ['ture'],
      PLUGIN_DOWNLOAD_USE_PROXY: ['http://proxy:3128'],
    };
    for (const [name, values] of Object.entries(bad)) {
      for (const value of values) {
        await withEnv({ [name]: value }, () => assert.throws(() => createAppConfig(), new RegExp(name), value));
      }
    }
    await withEnv(
      {
        PLUGIN_MAX_DOWNLOAD_BYTES: '1048576',
        PLUGIN_DOWNLOAD_PRIVATE_HOSTS: 'market.example, 10.0.0.5:8443, [fd00::1]',
      },
      () => createAppConfig(),
    );
  });

  finish();
}

main();
