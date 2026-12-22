'use strict';

// OD DISCOVERS MARKETPLACE PACKAGES THROUGH /api/listings — THE ROUTE THE MARKETPLACE ACTUALLY SERVES.
//
// MarketplaceClient.listAvailable() used to request GET /api/plugins/available. mcp-od-marketplace
// has never mounted that route, so discovery against a real marketplace got a 404 and an empty
// catalogue. The path appeared in exactly one place in this tree and nothing pinned it, which is how
// it survived; this file is the pin.
//
// THE CONTROL IS THE LEGACY ROUTE ITSELF. The fixture below serves a well-formed 200 at
// /api/plugins/available with a plugin of its own. Without that, a client that regressed to the old
// path would get a 404 from the fixture, return nothing, and a check phrased as "some plugins came
// back" would still pass on the right-looking half of the data. With it, a regression shows up as a
// plugin that should not exist.
//
// The rest pins the mapping, and every case is one the marketplace really produces:
//   - a DRAFT outranking the published release in latestVersion,
//   - a family capability rollup inflated by drafts,
//   - a manifest name the marketplace's sanitized packageName does not equal,
//   - download URLs that are root-relative, absent, off-host, and climbing out of the base,
//   - a marketplace mounted under a path prefix, which is what the base-path handling exists for.
//
// Binds one loopback port via the ephemeral helper, touches no network beyond it.

const assert = require('node:assert/strict');
const http = require('node:http');
const { listenEphemeral } = require('./helpers/ephemeral');

const { MarketplaceClient } = require('../dist-ts/src/plugins/marketplace/marketplace-client');

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${name}\n       ${error.message}`);
  }
}

const requests = [];
let mode = 'normal';

const PAGE_1 = [
  {
    id: 'fam-alpha',
    packageName: 'alpha-one',
    pluginName: 'alpha--one',
    displayName: 'Alpha',
    description: 'alpha package',
    category: 'network',
    tags: ['a'],
    isPublic: true,
    latestVersion: '2.0.0', // a DRAFT outranks the published release
    latestPublishedVersion: '1.4.0',
    capabilities: { tools: 15, prompts: 3, resources: 0 }, // family rollup, inflated by drafts
    latestPublishedRelease: {
      version: '1.4.0',
      status: 'published', // the CONTROL for the archived case below
      publishedAt: '2026-09-01T00:00:00.000Z',
      capabilities: { tools: 5, prompts: 1, resources: 0, hasMixedCapabilities: true },
    },
    ownerUsername: 'alice',
    downloadUrl: '/api/listings/alpha-one/versions/1.4.0/download',
    signedBy: 'vibeforge',
    stats: { downloads: 7, views: 1, stars: 2 },
    updatedAt: '2026-09-02T00:00:00.000Z',
  },
  {
    id: 'fam-beta',
    packageName: 'beta',
    pluginName: 'beta',
    latestVersion: '0.1.0',
    latestPublishedVersion: null,
    latestPublishedRelease: null,
    ownerUsername: 'bob',
    downloadUrl: null,
    signedBy: null,
  },
];

const PAGE_2 = [
  {
    id: 'fam-gamma',
    packageName: 'gamma',
    pluginName: 'gamma',
    latestPublishedVersion: '1.0.0',
    latestPublishedRelease: {
      version: '1.0.0',
      publishedAt: null,
      capabilities: { tools: 1, prompts: 0, resources: 0 },
    },
    ownerUsername: 'carol',
    downloadUrl: 'https://evil.example/steal.zip',
    signedBy: 'rogue-key-type',
  },
  {
    id: 'fam-delta',
    packageName: 'delta',
    pluginName: null,
    latestPublishedVersion: '3.0.0',
    latestPublishedRelease: { version: '3.0.0', capabilities: null },
    ownerUsername: null,
    downloadUrl: null,
    signedBy: 'enterprise',
  },
  {
    // Archiving a release does not clear latestPublishedRelease; it leaves the pointer naming a
    // release whose status is no longer 'published', with the artifact withdrawn.
    id: 'fam-zeta',
    packageName: 'zeta',
    pluginName: 'zeta',
    latestPublishedVersion: '2.1.0',
    latestPublishedRelease: {
      version: '2.1.0',
      status: 'archived',
      capabilities: { tools: 2, prompts: 0, resources: 0 },
    },
    ownerUsername: 'zoe',
    downloadUrl: null,
    signedBy: 'vibeforge',
  },
  {
    id: 'fam-epsilon',
    packageName: 'epsilon',
    pluginName: 'epsilon',
    latestPublishedVersion: '1.0.0',
    latestPublishedRelease: { version: '1.0.0', capabilities: { tools: 0, prompts: 0, resources: 1 } },
    ownerUsername: 'erin',
    downloadUrl: '/../../escape.zip',
    signedBy: null,
  },
];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://fixture.invalid');
  requests.push({ path: url.pathname, params: Object.fromEntries(url.searchParams) });
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === '/store/api/plugins/available') {
    return send(200, {
      plugins: [
        { name: 'from-the-legacy-route', version: '9.9.9', latestVersion: '9.9.9', downloadUrl: '/legacy.zip' },
      ],
    });
  }
  if (url.pathname === '/store/api/listings') {
    const page = Number(url.searchParams.get('page') || 1);
    if (mode === 'html' || (mode === 'page2html' && page === 2)) {
      // An SPA fallback: every unmatched path answers 200 text/html with the app shell.
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><html><body><div id="root"></div></body></html>');
    }
    if (mode === 'array') {
      return send(200, [{ packageName: 'looks-like-data' }]);
    }
    if (mode === 'runaway') {
      return send(200, { listings: [], pagination: { current: page, pages: 1000, total: 100000, limit: 100 } });
    }
    const listings = page === 1 ? PAGE_1 : page === 2 ? PAGE_2 : [];
    return send(200, { listings, pagination: { current: page, pages: 2, total: 5, limit: 100 } });
  }
  return send(404, { error: 'not found' });
});

(async () => {
  const port = await listenEphemeral(server);
  // Mounted under /store on purpose: resolving a root-relative URL against the ORIGIN would drop it.
  const base = `http://127.0.0.1:${port}/store`;
  const client = new MarketplaceClient({ baseUrl: base, token: null });
  const listingCalls = () => requests.filter((request) => request.path === '/store/api/listings');

  console.log('OD discovers marketplace packages through /api/listings');

  let plugins = [];
  await check('discovery reads /api/listings and never the legacy route', async () => {
    plugins = await client.listAvailable();
    const legacy = requests.filter((request) => request.path.endsWith('/api/plugins/available'));
    assert.equal(legacy.length, 0, 'the client still requested /api/plugins/available');
    assert.ok(
      !plugins.some((plugin) => plugin.name === 'from-the-legacy-route'),
      'a plugin came from the legacy route',
    );
  });

  await check('it walks every page, at the server maximum, in a stable order', () => {
    assert.deepEqual(
      listingCalls().map((call) => call.params.page),
      ['1', '2'],
    );
    for (const call of listingCalls()) {
      assert.equal(call.params.limit, '100');
      assert.equal(call.params.sort, 'package');
    }
    assert.deepEqual(
      plugins.map((plugin) => plugin.name),
      ['alpha--one', 'gamma', 'delta', 'epsilon'],
    );
  });

  const byName = new Map(plugins.map((plugin) => [plugin.name, plugin]));

  await check('a family with no published version is not offered for install', () => {
    assert.ok(!byName.has('beta'), 'a family with only a draft was offered');
  });

  await check('version comes from the latest PUBLISHED release, never latestVersion', () => {
    const alpha = byName.get('alpha--one');
    assert.equal(alpha.version, '1.4.0');
    assert.equal(alpha.latestVersion, '1.4.0', 'a draft version reached latestVersion');
  });

  await check('capabilities come from the published release, not the draft-inflated rollup', () => {
    assert.deepEqual(byName.get('alpha--one').capabilities, { tools: 5, resources: 0, prompts: 1 });
    assert.deepEqual(byName.get('delta').capabilities, { tools: 0, resources: 0, prompts: 0 });
  });

  await check('name is the manifest name, and packageName only when a marketplace sends none', () => {
    assert.ok(byName.has('alpha--one'), 'matched on the sanitized packageName instead of the manifest name');
    assert.ok(!byName.has('alpha-one'));
    assert.ok(byName.has('delta'), 'fallback to packageName when pluginName is null');
  });

  await check('a root-relative downloadUrl resolves under the configured base, keeping /store', () => {
    assert.equal(byName.get('alpha--one').downloadUrl, `${base}/api/listings/alpha-one/versions/1.4.0/download`);
  });

  await check('a downloadUrl that leaves the configured base is refused, not handed to install()', () => {
    assert.equal(byName.get('gamma').downloadUrl, null, 'an off-host URL survived');
    assert.equal(byName.get('epsilon').downloadUrl, null, 'a ../ escape survived');
    assert.equal(byName.get('delta').downloadUrl, null);
  });

  await check('signedBy passes through only the key types OD understands', () => {
    assert.equal(byName.get('alpha--one').signedBy, 'vibeforge');
    assert.equal(byName.get('delta').signedBy, 'enterprise');
    assert.equal(byName.get('gamma').signedBy, null, 'an unknown key type reached OD');
  });

  await check('author and publishedAt are null where the marketplace has none, not an empty string', () => {
    assert.equal(byName.get('delta').author, null);
    assert.equal(byName.get('gamma').publishedAt, null);
    assert.equal(byName.get('alpha--one').author, 'alice');
  });

  await check('checkForUpdates offers the published version, not a draft', async () => {
    const [update, missing] = await client.checkForUpdates([
      { name: 'alpha--one', version: '1.0.0' },
      { name: 'not-in-the-catalogue', version: '1.0.0' },
    ]);
    assert.equal(update.update_available, true);
    assert.equal(update.latest_version, '1.4.0');
    assert.equal(update.download_url, `${base}/api/listings/alpha-one/versions/1.4.0/download`);
    assert.equal(missing.update_available, false);
    assert.equal(missing.download_url, null);
  });

  await check('an archived release is not offered, while a published one still is', () => {
    assert.ok(!byName.has('zeta'), 'a release the marketplace archived was offered for install');
    assert.ok(byName.has('alpha--one'), 'the published CONTROL stopped being offered');
  });

  await check('a 200 that is not a catalogue is an error, not an empty catalogue', async () => {
    for (const bodyMode of ['html', 'array']) {
      mode = bodyMode;
      await assert.rejects(
        () => client.listAvailable(),
        (error) => {
          assert.match(error.message, /did not return a listings catalogue/);
          assert.ok(error.message.includes(base), 'the error does not name the marketplace it asked');
          return true;
        },
        `mode ${bodyMode} was read as a catalogue`,
      );
    }
    mode = 'normal';
  });

  await check('a catalogue that turns to HTML mid-walk fails instead of truncating', async () => {
    mode = 'page2html';
    requests.length = 0;
    await assert.rejects(() => client.listAvailable(), /\(page 2\)/);
    assert.deepEqual(
      listingCalls().map((call) => call.params.page),
      ['1', '2'],
      'it should have read page 1 before failing on page 2',
    );
    mode = 'normal';
  });

  await check('absolutize refuses what leaves the base, and keeps what does not', () => {
    // The gate compares against a base whose trailing slash matters: without it,
    // 'https://marketplace.test.evil.example/x.zip' starts with 'https://marketplace.test'.
    const pinned = new MarketplaceClient({ baseUrl: 'https://marketplace.test', token: null });
    assert.equal(pinned.absolutize('https://marketplace.test.evil.example/x.zip'), null, 'prefix confusion survived');
    assert.equal(client.absolutize('/../storefront/x.zip'), null, 'a ../ climb out of /store survived');
    assert.equal(
      client.absolutize(`${base.replace('/store', '')}/storefront/x.zip`),
      null,
      'an off-prefix absolute URL survived',
    );
    // CONTROLS: in-base paths still resolve, or the three assertions above prove nothing.
    assert.equal(client.absolutize('/api/x.zip'), `${base}/api/x.zip`);
    assert.equal(pinned.absolutize('/api/x.zip'), 'https://marketplace.test/api/x.zip');
  });

  await check('trailing slashes are dropped from the base, in linear time', () => {
    const slashed = new MarketplaceClient({ baseUrl: 'https://marketplace.test///', token: null });
    assert.equal(slashed.absolutize('/api/x.zip'), 'https://marketplace.test/api/x.zip', 'trailing slashes survived');
    // The base used to be trimmed with /\/+$/, which backtracks quadratically on a long run of
    // slashes that does not end the string: 100,000 of them took about 4 s. The scan takes
    // microseconds, so the bound below is generous for a slow runner and still fails the regex.
    const hostile = `https://marketplace.test${'/'.repeat(100_000)}x`;
    const started = process.hrtime.bigint();
    new MarketplaceClient({ baseUrl: hostile, token: null });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 500, `normalizing a 100,000-slash base took ${ms.toFixed(0)} ms`);
  });

  await check('an unset MARKETPLACE_URL is reported, not rendered as an empty catalogue', async () => {
    const pluginManager = require('../dist-ts/src/plugins/plugin-manager');
    const saved = process.env.MARKETPLACE_URL;
    delete process.env.MARKETPLACE_URL;
    try {
      await assert.rejects(() => pluginManager.listAvailableFromMarketplace(), /MARKETPLACE_URL is not set/);
    } finally {
      if (saved === undefined) delete process.env.MARKETPLACE_URL;
      else process.env.MARKETPLACE_URL = saved;
    }
  });

  await check('a runaway page count stops at the cap instead of looping for ever', async () => {
    mode = 'runaway';
    requests.length = 0;
    const result = await client.listAvailable();
    assert.equal(listingCalls().length, 100, `expected the 100-page cap, made ${listingCalls().length} requests`);
    assert.deepEqual(result, []);
    mode = 'normal';
  });

  server.close();
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\nall checks passed');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
