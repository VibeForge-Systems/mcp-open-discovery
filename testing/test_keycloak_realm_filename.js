'use strict';

// Keycloak's DirImportProvider derives the realm name from the import file's
// name and refuses to start when it disagrees with the realm inside:
//
//   ERROR: File name / realm name mismatch. mcp-open-discovery-realm.json,
//          contains realm mcp-open-discovery-3.
//          File name should be mcp-open-discovery-3-realm.json
//
// That message only exists from Keycloak 26.2; earlier versions reported the
// same condition as "Session not bound to a realm" after the realm had already
// logged as imported, which is unactionable. The mismatch also costs a full
// container boot to discover, so assert it here instead.
//
// compose.yml is parsed with a regex rather than a YAML library: the repo has
// no YAML dependency, and the mount line is a fixed shape.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const REPO = path.join(__dirname, '..');
const COMPOSE = path.join(REPO, 'docker', 'compose.yml');
const REALM_JSON = path.join(REPO, 'docker', 'keycloak-realm.json');

function importMountTarget() {
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  // - ./keycloak-realm.json:/opt/keycloak/data/import/<target>:ro
  const match = compose.match(
    /\.\/keycloak-realm\.json:\/opt\/keycloak\/data\/import\/([^:\s]+)/,
  );
  assert.ok(match, 'could not find the keycloak-realm.json import mount in docker/compose.yml');
  return match[1];
}

function main() {
  const target = importMountTarget();
  const realm = JSON.parse(fs.readFileSync(REALM_JSON, 'utf8')).realm;
  assert.ok(realm, 'docker/keycloak-realm.json has no "realm" field');

  const expected = `${realm}-realm.json`;
  assert.strictEqual(
    target,
    expected,
    `Keycloak import mount is "${target}" but realm is "${realm}"; ` +
      `the file must be mounted as "${expected}" or the container will not start`,
  );

  // A master-realm override cannot be imported at startup: --import-realm runs
  // against the realm the server is bootstrapping its admin into, and fails.
  const compose = fs.readFileSync(COMPOSE, 'utf8');
  assert.ok(
    !/data\/import\/master-realm\.json/.test(compose),
    'master-realm.json must not be mounted into the import directory; ' +
      'overwriting the master realm at startup fails the server',
  );

  console.log(`PASS test_keycloak_realm_filename (${target} matches realm '${realm}')`);
}

main();
