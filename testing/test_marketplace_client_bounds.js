'use strict';

// What reading a marketplace's catalogue may cost: time, size and where it connects.

const assert = require('node:assert/strict');
const path = require('node:path');

const store = require('./helpers/plugin_store.js');
const { startHttp, stall, endless } = require('./helpers/http_fixture.js');
const { MarketplaceClient } = require(path.join(store.REPO, 'dist-ts/src/plugins/marketplace/marketplace-client.js'));

const { check, finish } = store.suite('test_marketplace_client_bounds');
const { refusal } = store;
const client = (server, limits) => new MarketplaceClient({ baseUrl: server.url, token: 'secret-token', limits });
const page = (pages, filler = '') => JSON.stringify({ listings: [], pagination: { pages }, filler });
const json = (res, body) => res.writeHead(200, { 'content-type': 'application/json' }).end(body);

async function timed(run) {
  const started = Date.now();
  const error = await refusal(run);
  return { error, ms: Date.now() - started };
}

async function main() {
  await check('a marketplace that stalls is given up on', async () => {
    const server = await startHttp((res) => stall(res));
    const { error, ms } = await timed(() => client(server, { pageTimeoutMs: 300 }).listAvailable());
    assert.ok(ms < 2000, `took ${ms} ms: ${error.message}`);
    await server.close();
  });

  await check('the catalogue as a whole has a deadline, however quick each page is', async () => {
    const server = await startHttp((res) => setTimeout(() => json(res, page(100)), 50));
    const { error, ms } = await timed(() => client(server, { totalTimeoutMs: 400 }).listAvailable());
    assert.match(error.message, /did not finish sending its catalogue within 400 ms/);
    assert.ok(ms < 2000 && server.hits.length < 20, `${ms} ms, ${server.hits.length} pages`);
    await server.close();
  });

  await check('a page and the whole catalogue are bounded in size, by default too', async () => {
    const server = await startHttp((res) => endless(res));
    const before = process.memoryUsage().rss;
    const { error } = await timed(() => client(server).listAvailable());
    assert.match(error.message, /maxContentLength/);
    assert.ok(process.memoryUsage().rss - before < 200 * 1024 * 1024);
    await server.close();

    const many = await startHttp((res) => json(res, page(100, 'x'.repeat(1000))));
    const whole = await refusal(() => client(many, { maxTotalBytes: 5000 }).listAvailable());
    assert.match(whole.message, /larger than 5000 bytes/);
    assert.equal(many.hits.length, 5);
    await many.close();
  });

  await check('a redirect is refused, and the token goes nowhere else', async () => {
    const other = await startHttp((res) => json(res, page(1)));
    const server = await startHttp((res) => res.writeHead(302, { location: `${other.url}/api/listings` }).end());
    const error = await refusal(() => client(server).listAvailable());
    assert.match(error.message, /redirect.*MARKETPLACE_URL/);
    assert.equal(other.hits.length, 0);
    await Promise.all([server.close(), other.close()]);
  });

  await check('a catalogue within the bounds is read, page by page', async () => {
    const server = await startHttp((res) => json(res, page(3)));
    assert.deepEqual(await client(server).listAvailable(), []);
    assert.equal(server.hits.length, 3);
    assert.equal(server.hits[0].headers.authorization, 'Bearer secret-token');
    await server.close();
  });

  await check('the client has no download of its own', () => {
    assert.equal(MarketplaceClient.prototype.downloadPlugin, undefined);
  });

  finish();
}

main();
