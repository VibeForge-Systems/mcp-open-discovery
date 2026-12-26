'use strict';

// Regression tests: the zabbix plugin must never send the server's own credentials to a server the
// caller names.
//
// THE DEFECT THESE GUARD. Every zabbix tool takes `baseUrl`, `username` and `password` arguments,
// and resolveZabbixConfig (plugins/src/zabbix/src/client.ts) filled the missing ones from
// ZABBIX_USERNAME / ZABBIX_PASSWORD. Nothing tied the environment's credentials to the environment's
// ZABBIX_BASE_URL, so a call that passed only `baseUrl` POSTed the operator's username and password
// in a user.login body to whatever host the caller (the model, or a prompt-injected model) named.
//
// THE RULE NOW. When either credential comes from the environment, the request may go only to the
// origin of ZABBIX_BASE_URL; a different origin is refused before any network I/O. A caller who
// passes both credentials may name any http(s) server. Redirects are not followed, because a 307/308
// would re-send the body, password or session ID included, to another origin.
//
// HOW IT IS PROVED. Two real HTTP servers on 127.0.0.1: PINNED plays the configured Zabbix and
// FOREIGN plays the attacker's host. Both record every request they receive. "Refused" is asserted
// as "FOREIGN received nothing", not as "an error came back": an error after the login was sent
// would be the defect, not the fix. Every credential is an obvious fake; this repository is public.

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

const CLIENT_MODULE = path.resolve(__dirname, '..', 'dist-ts', 'plugins', 'src', 'zabbix', 'src', 'client.js');
const TOOL = 'mcp_od_zabbix_get_problems';

const ENV_USER = 'synthetic-env-user';
const ENV_PASSWORD = 'synthetic-env-password-not-a-secret-0000';
const ARG_USER = 'synthetic-arg-user';
const ARG_PASSWORD = 'synthetic-arg-password-not-a-secret-1111';

let failures = 0;
async function check(label, fn) {
  try {
    await fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.stack || error.message}`);
  }
}

// A JSON-RPC server that answers user.login and problem.get and records every request. `redirectTo`
// turns it into a server that answers everything with a 307 to that URL instead.
function startServer(name) {
  const hits = [];
  let redirectTo = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let payload = null;
      try {
        payload = JSON.parse(body);
      } catch {
        /* recorded as null */
      }
      hits.push({ url: req.url, method: payload?.method, params: payload?.params, auth: payload?.auth });
      if (redirectTo) {
        res.writeHead(307, { Location: redirectTo });
        res.end();
        return;
      }
      const result = payload?.method === 'user.login' ? `${name}-session-id` : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', result, id: payload?.id ?? 1 }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        name,
        port,
        url: `http://127.0.0.1:${port}`,
        hits,
        reset() {
          hits.length = 0;
          redirectTo = null;
        },
        redirect(to) {
          redirectTo = to;
        },
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

const ENV_KEYS = ['ZABBIX_BASE_URL', 'ZABBIX_USERNAME', 'ZABBIX_PASSWORD'];
function withEnv(values, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    if (values[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = values[key];
    }
  }
  const restore = () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (result && typeof result.then === 'function') {
    return result.finally(restore);
  }
  restore();
  return result;
}

function textOf(response) {
  return response?.content?.[0]?.text ?? '';
}

function assertNoSecretIn(text) {
  for (const secret of [ENV_PASSWORD, ARG_PASSWORD]) {
    assert.ok(!text.includes(secret), 'the error must not echo a password');
  }
}

async function main() {
  const { DEFAULT_ZABBIX_BASE_URL, normalisedBaseUrl, normalisedOrigin, resolveZabbixConfig } = require(CLIENT_MODULE);
  const plugin = await captureTypedPlugin('zabbix');
  const handler = plugin.findTool(TOOL)?.handler;
  assert.ok(handler, `${TOOL} must be registered`);

  const pinned = await startServer('pinned');
  const foreign = await startServer('foreign');
  const envForPinned = { ZABBIX_BASE_URL: pinned.url, ZABBIX_USERNAME: ENV_USER, ZABBIX_PASSWORD: ENV_PASSWORD };
  const resetAll = () => {
    pinned.reset();
    foreign.reset();
  };

  try {
    console.log('acceptance 1: env credentials and a foreign baseUrl send nothing');

    await check('env credentials + a foreign baseUrl: no request reaches either server', () =>
      withEnv(envForPinned, async () => {
        resetAll();
        const response = await handler({ baseUrl: foreign.url });
        assert.equal(response.isError, true, 'the call must fail');
        assert.equal(foreign.hits.length, 0, 'the foreign server must receive nothing');
        assert.equal(pinned.hits.length, 0, 'nothing is sent anywhere once the call is refused');
        const text = textOf(response);
        assert.match(text, /does not match the configured ZABBIX_BASE_URL origin/);
        assert.ok(text.includes(`http://127.0.0.1:${foreign.port}`), 'the error names the refused origin');
        assert.ok(text.includes(`http://127.0.0.1:${pinned.port}`), 'the error names the configured origin');
        assertNoSecretIn(text);
      }),
    );

    await check('a username argument with the env password is still pinned', () =>
      withEnv(envForPinned, async () => {
        resetAll();
        const response = await handler({ baseUrl: foreign.url, username: ARG_USER });
        assert.equal(response.isError, true);
        assert.equal(foreign.hits.length, 0);
        assertNoSecretIn(textOf(response));
      }),
    );

    await check('a password argument with the env username is still pinned', () =>
      withEnv(envForPinned, async () => {
        resetAll();
        const response = await handler({ baseUrl: foreign.url, password: ARG_PASSWORD });
        assert.equal(response.isError, true);
        assert.equal(foreign.hits.length, 0);
        assertNoSecretIn(textOf(response));
      }),
    );

    await check('the same host on a different port is a different origin', () =>
      withEnv(envForPinned, async () => {
        resetAll();
        const response = await handler({ baseUrl: `http://127.0.0.1:${foreign.port}/zabbix` });
        assert.equal(response.isError, true);
        assert.equal(foreign.hits.length, 0);
      }),
    );

    await check('ZABBIX_BASE_URL unset pins to its documented default origin', () =>
      withEnv({ ZABBIX_USERNAME: ENV_USER, ZABBIX_PASSWORD: ENV_PASSWORD }, async () => {
        resetAll();
        const response = await handler({ baseUrl: foreign.url });
        assert.equal(response.isError, true);
        assert.equal(foreign.hits.length, 0);
        assert.ok(textOf(response).includes(normalisedOrigin(DEFAULT_ZABBIX_BASE_URL, 'x')));
        // The default is never bound here: it is only compared, so its port is the documented one.
        assert.doesNotThrow(() => resolveZabbixConfig({ baseUrl: `${DEFAULT_ZABBIX_BASE_URL.toUpperCase()}/` }));
        assert.throws(() => resolveZabbixConfig({ baseUrl: `${DEFAULT_ZABBIX_BASE_URL}/zabbix` }), /different path/);
      }),
    );

    console.log('acceptance 2: env credentials to the configured server work as before');

    await check('env credentials with no baseUrl log in to ZABBIX_BASE_URL', () =>
      withEnv(envForPinned, async () => {
        resetAll();
        const response = await handler({});
        assert.notEqual(response.isError, true, textOf(response));
        const login = pinned.hits.find((hit) => hit.method === 'user.login');
        assert.ok(login, 'user.login reached the configured server');
        assert.equal(login.params.username, ENV_USER);
        assert.equal(login.params.password, ENV_PASSWORD);
        assert.ok(pinned.hits.some((hit) => hit.method === 'problem.get'));
        assert.equal(foreign.hits.length, 0);
      }),
    );

    await check('env credentials with baseUrl equal to ZABBIX_BASE_URL work', () =>
      withEnv(envForPinned, async () => {
        resetAll();
        const response = await handler({ baseUrl: pinned.url });
        assert.notEqual(response.isError, true, textOf(response));
        assert.ok(pinned.hits.some((hit) => hit.method === 'problem.get'));
      }),
    );

    await check('env credentials with a spelling of ZABBIX_BASE_URL that normalises equal work', () =>
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: `${pinned.url}/zabbix` }, async () => {
        resetAll();
        const response = await handler({ baseUrl: `HTTP://127.0.0.1:${pinned.port}/ui/../zabbix/` });
        assert.notEqual(response.isError, true, textOf(response));
        assert.ok(pinned.hits.some((hit) => hit.url === '/zabbix/api_jsonrpc.php'));
      }),
    );

    console.log('env credentials go to ZABBIX_BASE_URL itself, not merely its origin');

    await check('env credentials + a different path on the configured origin: nothing is sent', () =>
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: `${pinned.url}/zabbix` }, async () => {
        resetAll();
        // A path-routed reverse proxy serves other applications under the same origin.
        const response = await handler({ baseUrl: `${pinned.url}/other-app` });
        assert.equal(response.isError, true, 'the call must fail');
        assert.equal(pinned.hits.length, 0, 'the other application must receive nothing');
        assert.match(textOf(response), /different path/);
        assertNoSecretIn(textOf(response));
      }),
    );

    await check('env credentials + the configured path with a query added: nothing is sent', () =>
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: `${pinned.url}/zabbix` }, async () => {
        resetAll();
        const response = await handler({ baseUrl: `${pinned.url}/zabbix?route=elsewhere` });
        assert.equal(response.isError, true);
        assert.equal(pinned.hits.length, 0);
      }),
    );

    console.log('caller-supplied credentials may name any server');

    await check('username and password arguments with a foreign baseUrl go to that server', () =>
      withEnv(envForPinned, async () => {
        resetAll();
        const response = await handler({ baseUrl: foreign.url, username: ARG_USER, password: ARG_PASSWORD });
        assert.notEqual(response.isError, true, textOf(response));
        const login = foreign.hits.find((hit) => hit.method === 'user.login');
        assert.ok(login, 'the foreign server is queried');
        assert.equal(login.params.username, ARG_USER);
        assert.equal(login.params.password, ARG_PASSWORD, 'only the caller-supplied password is sent');
        assert.equal(pinned.hits.length, 0);
      }),
    );

    console.log('redirects are not followed');

    await check('a 307 from the configured server does not carry the login to another origin', () =>
      // A path no earlier case used, so the cache hands out a client with no session yet.
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: `${pinned.url}/redirecting` }, async () => {
        resetAll();
        pinned.redirect(`${foreign.url}/api_jsonrpc.php`);
        const response = await handler({});
        assert.equal(response.isError, true);
        assert.match(textOf(response), /redirect/);
        assert.equal(pinned.hits.length, 1, 'the configured server saw the one login');
        assert.equal(foreign.hits.length, 0, 'the redirect target must receive nothing');
        assertNoSecretIn(textOf(response));
      }),
    );

    console.log('acceptance 3: origin normalisation');

    await check('scheme: http and https are different origins', () => {
      assert.notEqual(normalisedOrigin('http://z.example', 'x'), normalisedOrigin('https://z.example', 'x'));
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: 'https://z.example' }, () => {
        assert.throws(() => resolveZabbixConfig({ baseUrl: 'http://z.example' }), /does not match/);
      });
    });

    await check('an explicit default port equals the implicit one', () => {
      assert.equal(normalisedOrigin('https://z.example:443/', 'x'), 'https://z.example:443');
      assert.equal(normalisedOrigin('https://z.example', 'x'), 'https://z.example:443');
      assert.equal(normalisedOrigin('http://z.example:80', 'x'), normalisedOrigin('http://z.example', 'x'));
      assert.notEqual(normalisedOrigin('https://z.example:8443', 'x'), normalisedOrigin('https://z.example', 'x'));
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: 'https://z.example/zabbix' }, () => {
        assert.doesNotThrow(() => resolveZabbixConfig({ baseUrl: 'https://z.example:443/zabbix/' }));
        assert.throws(() => resolveZabbixConfig({ baseUrl: 'https://z.example:8443/zabbix' }), /does not match/);
      });
    });

    await check('a trailing dot on the host is refused, not treated as the same host', () => {
      // Same DNS answer, but a different name to TLS, virtual hosting and Host-keyed proxies.
      assert.throws(() => normalisedOrigin('https://z.example./', 'x'), /must not end its host name with a dot/);
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: 'https://z.example' }, () => {
        assert.throws(() => resolveZabbixConfig({ baseUrl: 'https://z.example.' }), /with a dot/);
        assert.throws(
          () => resolveZabbixConfig({ baseUrl: 'https://z.example.', username: ARG_USER, password: ARG_PASSWORD }),
          /with a dot/,
          'refused for argument credentials too',
        );
      });
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: 'https://z.example.' }, () => {
        assert.throws(() => resolveZabbixConfig({}), /ZABBIX_BASE_URL.*with a dot/);
      });
    });

    await check('upper case in scheme and host is the same origin', () => {
      assert.equal(normalisedOrigin('HTTPS://Z.Example/Zabbix', 'x'), 'https://z.example:443');
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: 'https://z.example/zabbix' }, () => {
        assert.doesNotThrow(() => resolveZabbixConfig({ baseUrl: 'HTTPS://Z.EXAMPLE/zabbix' }));
      });
    });

    await check('path: trailing slashes and dot segments normalise; any other path difference is refused', () => {
      assert.equal(normalisedBaseUrl('https://z.example/zabbix///', 'x'), 'https://z.example:443/zabbix');
      assert.equal(normalisedBaseUrl('https://z.example/a/../zabbix', 'x'), 'https://z.example:443/zabbix');
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: 'https://z.example/zabbix' }, () => {
        assert.equal(resolveZabbixConfig({ baseUrl: 'https://z.example/zabbix/' }).password, ENV_PASSWORD);
        for (const baseUrl of ['https://z.example/other/path', 'https://z.example', 'https://z.example/zabbix/sub']) {
          assert.throws(() => resolveZabbixConfig({ baseUrl }), /different path/, baseUrl);
        }
        // With both credentials supplied by the caller, the path is the caller's business.
        assert.equal(
          resolveZabbixConfig({ baseUrl: 'https://z.example/other/path', username: ARG_USER, password: ARG_PASSWORD })
            .baseUrl,
          'https://z.example/other/path',
        );
      });
    });

    await check('a different host, or a look-alike host, is refused', () => {
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: 'https://z.example' }, () => {
        for (const baseUrl of [
          'https://z.example.attacker.invalid',
          'https://attacker.invalid/z.example',
          'https://attacker.invalid?https://z.example',
          'https://attacker.invalid#https://z.example',
        ]) {
          assert.throws(
            () => resolveZabbixConfig({ baseUrl }),
            /does not match|query or a fragment/,
            `${baseUrl} must be refused`,
          );
        }
      });
    });

    await check('a parser-confusion URL is either refused or really goes to the configured origin', () => {
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: 'https://z.example' }, () => {
        for (const baseUrl of ['https://z.example\\@attacker.invalid', 'https://z.example%2F@attacker.invalid']) {
          let config;
          try {
            config = resolveZabbixConfig({ baseUrl });
          } catch {
            continue;
          }
          const target = new URL(`${config.baseUrl.replace(/\/$/, '')}/api_jsonrpc.php`);
          assert.equal(target.hostname, 'z.example', `${baseUrl} was accepted but would post elsewhere`);
        }
      });
    });

    await check('userinfo in baseUrl is refused, even with argument credentials, without echoing it', () => {
      withEnv(envForPinned, () => {
        for (const args of [
          { baseUrl: `http://user:${ARG_PASSWORD}@127.0.0.1:${pinned.port}` },
          { baseUrl: `http://user:${ARG_PASSWORD}@127.0.0.1:${foreign.port}`, username: ARG_USER, password: 'x' },
          { baseUrl: `http://justauser@127.0.0.1:${pinned.port}` },
        ]) {
          assert.throws(
            () => resolveZabbixConfig(args),
            (error) => {
              assert.match(error.message, /must not contain a user name or password/);
              assertNoSecretIn(error.message);
              assert.ok(!error.message.includes('justauser'));
              return true;
            },
          );
        }
      });
    });

    await check('userinfo in ZABBIX_BASE_URL is refused without echoing it', () => {
      withEnv({ ...envForPinned, ZABBIX_BASE_URL: `https://user:${ENV_PASSWORD}@z.example` }, () => {
        assert.throws(
          () => resolveZabbixConfig({}),
          (error) => {
            assert.match(error.message, /ZABBIX_BASE_URL/);
            assertNoSecretIn(error.message);
            return true;
          },
        );
      });
    });

    await check('non-http schemes and malformed URLs are refused without echoing the input', () => {
      withEnv(envForPinned, () => {
        for (const baseUrl of ['file:///etc/passwd', 'ftp://z.example', 'not a url', `javascript:${ARG_PASSWORD}`]) {
          assert.throws(
            () => resolveZabbixConfig({ baseUrl, username: ARG_USER, password: ARG_PASSWORD }),
            (error) => {
              assert.ok(!error.message.includes(baseUrl), 'the input is not echoed');
              return true;
            },
          );
        }
      });
    });
  } finally {
    await pinned.close();
    await foreign.close();
  }

  if (failures) {
    console.error(`\n${failures} zabbix origin-pin check(s) failed`);
    process.exit(1);
  }
  console.log('\nall zabbix origin-pin checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
