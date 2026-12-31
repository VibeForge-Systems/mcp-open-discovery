'use strict';

// The limits on what is deployed, the shipped Keycloak realm, and the files that guard the repository.
//
// testing/test_exec_boundary_parity.js pins the capabilities and the sandbox of the mcp-server
// container and of the systemd unit. This suite pins the rest: every compose service has a memory and
// a process limit and cannot gain privileges, the realm refuses a guessed password and an empty
// secret, and the paths a security decision rests on have an owner and an update source.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(REPO, ...parts), 'utf8');

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`  ok  ${name}`);
}

/** The services of a compose file, each with its lines, without a YAML parser. */
function services(file) {
  const text = read('docker', file);
  const body = text.slice(text.indexOf('services:\n') + 10).split(/^\S/m)[0];
  return body
    .split(/^ {2}(?=[\w-]+:\n)/m)
    .slice(1)
    .map((block) => ({
      name: block.slice(0, block.indexOf(':')),
      text: block
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n'),
    }));
}

check('every compose service has a memory and a process limit, and gains no privileges', () => {
  for (const file of ['compose.yml', 'compose.amqp-smoke.yml']) {
    const all = services(file);
    assert.ok(all.length >= 2, file);
    for (const { name, text } of all) {
      assert.match(text, /^ {4}mem_limit: \S+$/m, `${file} ${name}`);
      assert.match(text, /^ {4}pids_limit: \S+$/m, `${file} ${name}`);
      // nmap in the image gets its raw sockets from file capabilities, which this option turns off.
      const expected = name !== 'mcp-server';
      assert.strictEqual(/^ {6}- no-new-privileges:true$/m.test(text), expected, `${file} ${name}`);
    }
  }
});

check('compose never downloads an image it builds', () => {
  for (const file of ['compose.yml', 'compose.amqp-smoke.yml', 'compose.nmap.yml']) {
    const built = services(file).filter(({ text }) => /^ {4}build:/m.test(text));
    assert.ok(built.length >= 1, `${file} builds nothing, or not the way this test reads`);
    for (const { name, text } of built) {
      assert.match(text, /^ {4}pull_policy: never$/m, `${file} ${name}`);
    }
  }
});

check('the smoke stack confines the server as the main one does', () => {
  const [main, smoke] = ['compose.yml', 'compose.amqp-smoke.yml'].map(
    (file) => services(file).find(({ name }) => name === 'mcp-server').text,
  );
  for (const key of ['read_only', 'tmpfs', 'cap_drop', 'cap_add']) {
    const part = (text) => new RegExp(`^ {4}${key}:.*\\n(?: {6}.*\\n)*`, 'm').exec(text);
    assert.ok(part(main) && part(smoke), key);
    assert.strictEqual(part(smoke)[0], part(main)[0], key);
  }
});

check('Docker gives the server longer to stop than the server gives itself', () => {
  const limit = /const SHUTDOWN_TIMEOUT_MS = (\d+);/.exec(read('src', 'server.ts'));
  assert.ok(limit, 'src/server.ts no longer states its limit the way this test reads');
  for (const file of ['compose.yml', 'compose.amqp-smoke.yml', 'compose.release.yml']) {
    const { text } = services(file).find(({ name }) => name === 'mcp-server');
    const grace = /^ {4}stop_grace_period: (\d+)s$/m.exec(text);
    assert.ok(grace, `${file} sets no stop_grace_period in seconds`);
    assert.ok(Number(grace[1]) * 1000 > Number(limit[1]), `${file}: ${grace[1]} s against ${limit[1]} ms`);
  }
});

check('the shipped realm slows password guessing and gives its own client no sign-in', () => {
  const realm = JSON.parse(read('docker', 'keycloak-realm.json'));
  assert.strictEqual(realm.bruteForceProtected, true);
  for (const client of realm.clients) {
    assert.strictEqual(client.directAccessGrantsEnabled, false, client.clientId);
    assert.strictEqual(client.standardFlowEnabled, false, client.clientId);
    assert.strictEqual(client.implicitFlowEnabled, false, client.clientId);
    assert.deepStrictEqual(client.redirectUris, [], client.clientId);
  }
  // No secret is in the file, and each one it takes from the environment is checked below.
  const used = [...read('docker', 'keycloak-realm.json').matchAll(/"\$\{(\w+)\}"/g)].map((m) => m[1]);
  assert.deepStrictEqual(used.sort(), ['MCP_OAUTH_CLIENT_SECRET', 'MCP_REALM_USER_PASSWORD']);
});

check('Keycloak does not start while a secret of the realm is empty', () => {
  const { text } = services('compose.yml').find(({ name }) => name === 'keycloak');
  const script = /entrypoint:\n {6}- \/bin\/bash\n {6}- -c\n {6}- \|\n((?: {8}.*\n)+) {6}- keycloak\n/.exec(text);
  assert.ok(script, 'the entry point is no longer the shape this test reads');
  // As compose passes it on, with a stand-in for the image's own entry point.
  const command = script[1]
    .replace(/^ {8}/gm, '')
    .replace(/\$\$/g, '$')
    .replace('exec /opt/keycloak/bin/kc.sh', 'echo started');
  const run = (env) =>
    spawnSync('bash', ['-c', command, 'keycloak', 'start', '--import-realm'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...env },
    });
  const both = { MCP_OAUTH_CLIENT_SECRET: 'a b', MCP_REALM_USER_PASSWORD: '$x' };
  assert.strictEqual(run(both).stdout, 'started start --import-realm\n');
  for (const name of Object.keys(both)) {
    const result = run({ ...both, [name]: '' });
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, new RegExp(`${name} is empty`));
  }
});

check('the paths a security decision rests on have an owner', () => {
  const rules = read('.github', 'CODEOWNERS')
    .split('\n')
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.trim().split(/\s+/));
  for (const [pattern, ...owners] of rules) {
    assert.ok(owners.length > 0 && owners.every((owner) => owner.startsWith('@')), pattern);
    assert.ok(fs.existsSync(path.join(REPO, pattern)), `${pattern} does not exist`);
  }
  const owned = (file) => rules.some(([pattern]) => `/${file}`.startsWith(pattern));
  for (const file of [
    'src/plugins/plugin-manager.ts',
    'src/sandbox/grants.ts',
    'src/runtime/oauth.ts',
    'scripts/install_ubuntu.sh',
    '.github/workflows/ci.yml',
    '.vibeforge/gates.yaml',
    'docker/Dockerfile',
  ]) {
    assert.ok(fs.existsSync(path.join(REPO, file)), file);
    assert.ok(owned(file), `${file} has no owner`);
  }
});

check('Dependabot looks at everything it can raise', () => {
  const found = [...read('.github', 'dependabot.yml').matchAll(/package-ecosystem: (\S+)\n\s+directory: (\S+)/g)];
  assert.deepStrictEqual(found.map((m) => `${m[1]} ${m[2]}`).sort(), [
    'docker /docker',
    'docker-compose /docker',
    'github-actions /',
    'npm /',
  ]);
  // An image that is only built here is in no registry, and asking for it fails the whole run.
  const [image] = /(?<=^ {4}image: )vibeforgesystems\/[\w-]+/m.exec(read('docker', 'compose.yml'));
  assert.ok(read('.github', 'dependabot.yml').includes(`      - dependency-name: ${image}\n`), image);
});

console.log(`\ndeploy hardening: ${checks} checks passed`);
