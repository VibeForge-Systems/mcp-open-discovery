'use strict';

// THE SHIPPED CONTAINER FILES PUBLISH ON LOOPBACK, AND SAY THAT THE SERVER BEHIND THEM RUNS OPEN.
//
// Inside a container the server has to bind 0.0.0.0, so what keeps it off the network is the address
// the port is published on. Pinned here, for both compose files:
//
//   - 6270 and 5672 are published on 127.0.0.1, or on a variable that defaults to it;
//   - HTTP_ALLOW_UNAUTHENTICATED is stated, because OAuth is off by default;
//   - docker/compose.yml passes the variables a server with OAuth on needs to start.
//
// And that the image does not state it: `docker run` without OAuth refuses to start, because nothing
// in the image can know where its port is published.
//
// Read as text, as the other compose suites do: the repository has no YAML library.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DOCKER = path.join(__dirname, '..', 'docker');
const read = (name) => fs.readFileSync(path.join(DOCKER, name), 'utf8');

/** The host address of the line that publishes `port`, with `${NAME:-default}` read as its default. */
function publishedOn(compose, port) {
  const lines = compose.split('\n').filter((line) => line.trim().endsWith(`:${port}'`) && line.trim().startsWith('- '));
  assert.equal(lines.length, 1, `expected one line publishing ${port}, found: ${lines.join(' | ')}`);
  const mapping = lines[0]
    .trim()
    .slice(3, -1)
    .replace(/\$\{[A-Z_]+:-([^}]*)\}/, '$1');
  const parts = mapping.split(':');
  return parts.length === 3 ? parts[0] : 'every interface';
}

for (const file of ['compose.yml', 'compose.amqp-smoke.yml']) {
  const compose = read(file);
  for (const port of [6270, 5672, 15672]) {
    assert.equal(publishedOn(compose, port), '127.0.0.1', `docker/${file}: port ${port}`);
  }
  assert.match(compose, /^ {6}HTTP_HOST: 0\.0\.0\.0$/m, `docker/${file}: HTTP_HOST`);
  assert.match(
    compose,
    /^ {6}HTTP_ALLOW_UNAUTHENTICATED: (?:'true'|\$\{HTTP_ALLOW_UNAUTHENTICATED:-true\})$/m,
    `docker/${file} runs with OAuth off and does not say so`,
  );
}

for (const name of ['OAUTH_AUTHORIZATION_SERVER', 'OAUTH_AUDIENCE', 'OAUTH_REQUIRE_HTTPS', 'TRUST_PROXY']) {
  assert.ok(read('compose.yml').includes(`      ${name}: \${${name}:-}\n`), `docker/compose.yml does not pass ${name}`);
}

assert.doesNotMatch(
  read('Dockerfile'),
  /^ENV HTTP_ALLOW_UNAUTHENTICATED/m,
  'the image must not accept this for its user',
);

console.log('PASS test_compose_publishes_loopback');
