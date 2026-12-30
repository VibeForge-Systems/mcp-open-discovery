'use strict';

// A token being VALID is not the same as a token being FOR US.
//
// The introspection result declared `aud` and `iss` and neither was ever compared to anything —
// the request path checked only `active`, `exp` and scope. So any token the same authorization
// server issued for a different resource was accepted at /mcp. MCP has required audience
// validation since 2025-06-18 for exactly this reason: it is the confused-deputy shape RFC 8707
// resource indicators exist to prevent.
//
// THE TRAP THAT KEPT THIS UNFIXED, and why the two checks are not symmetric:
//
//   ISSUER needs no upstream configuration. `iss` is whatever the AS already emits, and it equals
//   OAUTH_AUTHORIZATION_SERVER by definition. Verified against the live deployment before
//   enabling — the configured value and Keycloak's published issuer matched exactly. On by
//   default.
//
//   AUDIENCE does. Keycloak does NOT put the resource URI in `aud` unless an audience mapper is
//   configured; by default `aud` is `account`. Defaulting this to resourceServerUri would have
//   rejected every real token and taken the server off the air — a worse outcome than the gap.
//   So the operator names it, and createAppConfig refuses OAuth without it unless
//   OAUTH_ALLOW_ANY_AUDIENCE is on (test_oauth_start_checks.js). scripts/install_ubuntu.sh
//   provisions the matching mapper and verifies it by read-back before it sets OAUTH_AUDIENCE.

const assert = require('node:assert/strict');
const path = require('node:path');

const oauth = require(path.resolve(__dirname, '..', 'dist-ts', 'src', 'runtime', 'oauth.js'));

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

const ISSUER = 'https://auth.example.com/realms/mcp';
const AUDIENCE = 'https://mcp.example.com';

function main() {
  check('audience is NOT checked when unconfigured — no silent lockout', () => {
    // What OAUTH_ALLOW_ANY_AUDIENCE runs with: everything, tokens with no aud at all included.
    assert.equal(oauth.validateAudience({ aud: 'account' }, null), true);
    assert.equal(oauth.validateAudience({}, null), true);
  });

  check('a configured audience accepts a matching token, string or array', () => {
    // RFC 7662 allows both shapes and both occur in practice.
    assert.equal(oauth.validateAudience({ aud: AUDIENCE }, AUDIENCE), true);
    assert.equal(oauth.validateAudience({ aud: ['account', AUDIENCE] }, AUDIENCE), true);
  });

  check('a token for ANOTHER resource is refused', () => {
    // The actual attack: same AS, same realm, valid and unexpired token, different resource.
    assert.equal(oauth.validateAudience({ aud: 'https://other.example.com' }, AUDIENCE), false);
    assert.equal(oauth.validateAudience({ aud: ['account', 'https://other.example.com'] }, AUDIENCE), false);
  });

  check('a token with NO audience is refused once the check is on', () => {
    // Fail closed. An operator who asked for this check must get it, not silently get nothing —
    // and a missing aud is precisely the symptom of the Keycloak mapper not being in place.
    assert.equal(oauth.validateAudience({}, AUDIENCE), false);
    assert.equal(oauth.validateAudience({ aud: undefined }, AUDIENCE), false);
  });

  check('issuer is enforced by default and refuses another realm', () => {
    assert.equal(oauth.validateIssuer({ iss: ISSUER }, ISSUER, true), true);
    assert.equal(oauth.validateIssuer({ iss: 'https://auth.example.com/realms/other' }, ISSUER, true), false);
    assert.equal(oauth.validateIssuer({ iss: 'https://evil.example.com/realms/mcp' }, ISSUER, true), false);
  });

  check('an ABSENT issuer is refused unless the operator allows it', () => {
    // RFC 7662 makes iss OPTIONAL in an introspection response, so an authorization server may omit
    // it. OAUTH_ALLOW_MISSING_ISSUER is for that server, and accepts absence only.
    assert.equal(oauth.validateIssuer({}, ISSUER, true), false);
    assert.equal(oauth.validateIssuer({ iss: '' }, ISSUER, true), false);
    assert.equal(oauth.validateIssuer({}, ISSUER, true, true), true);
    assert.equal(oauth.validateIssuer({ iss: 'https://auth.example.com/realms/other' }, ISSUER, true, true), false);
  });

  check('issuer validation can be switched off without touching anything else', () => {
    assert.equal(oauth.validateIssuer({ iss: 'https://anything' }, ISSUER, false), true);
  });

  check('the startup posture log names an unset audience as a gap', () => {
    // A gap nobody can see is one nobody closes. This must not be silent.
    // Captures BOTH streams: the logger writes to stderr, and hooking only stdout made this
    // assertion fail against a warning that was in fact being emitted correctly.
    const captured = [];
    const originals = { out: process.stdout.write, err: process.stderr.write };
    process.stdout.write = (chunk) => {
      captured.push(String(chunk));
      return true;
    };
    process.stderr.write = (chunk) => {
      captured.push(String(chunk));
      return true;
    };
    try {
      oauth.logTokenValidationPosture({
        enabled: true,
        realm: 'r',
        supportedScopes: ['mcp:read'],
        authorizationServer: ISSUER,
        introspectionEndpoint: 'http://127.0.0.1/introspect',
        clientId: 'client-abc',
        clientSecret: 'SUPER-SECRET-VALUE',
        resourceServerUri: AUDIENCE,
        audience: null,
        validateIssuer: true,
        tokenCacheTtl: 300,
        requireHttps: true,
      });
    } finally {
      process.stdout.write = originals.out;
      process.stderr.write = originals.err;
    }
    const output = captured.join('');
    assert.match(output, /OAUTH_AUDIENCE/, 'the warning must name the variable that fixes it');
    assert.match(output, /NOT validated|NOT CHECKED/i, 'and must say plainly that it is off');
    assert.doesNotMatch(output, /SUPER-SECRET-VALUE/, 'a posture log must never carry the client secret');
  });

  check('a configured audience is reported as enforced, not warned about', () => {
    const captured = [];
    const originals = { out: process.stdout.write, err: process.stderr.write };
    process.stdout.write = (chunk) => {
      captured.push(String(chunk));
      return true;
    };
    process.stderr.write = (chunk) => {
      captured.push(String(chunk));
      return true;
    };
    try {
      oauth.logTokenValidationPosture({
        enabled: true,
        realm: 'r',
        supportedScopes: ['mcp:read'],
        authorizationServer: ISSUER,
        introspectionEndpoint: 'http://127.0.0.1/introspect',
        clientId: 'c',
        clientSecret: 's',
        resourceServerUri: AUDIENCE,
        audience: AUDIENCE,
        validateIssuer: true,
        tokenCacheTtl: 300,
        requireHttps: true,
      });
    } finally {
      process.stdout.write = originals.out;
      process.stderr.write = originals.err;
    }
    const output = captured.join('');
    assert.match(output, /enforced/, 'an enabled check should say so');
    assert.doesNotMatch(output, /is unset/, 'no gap warning when there is no gap');
  });

  /** The posture output for a config that differs from a fully configured one by `overrides`. */
  function postureFor(overrides) {
    const captured = [];
    const originals = { out: process.stdout.write, err: process.stderr.write };
    process.stdout.write = (chunk) => {
      captured.push(String(chunk));
      return true;
    };
    process.stderr.write = (chunk) => {
      captured.push(String(chunk));
      return true;
    };
    try {
      oauth.logTokenValidationPosture({
        enabled: true,
        realm: 'r',
        supportedScopes: ['mcp:read'],
        authorizationServer: ISSUER,
        introspectionEndpoint: 'http://127.0.0.1/introspect',
        clientId: 'c',
        clientSecret: 's',
        resourceServerUri: AUDIENCE,
        audience: AUDIENCE,
        validateIssuer: true,
        tokenCacheTtl: 300,
        requireHttps: true,
        ...overrides,
      });
    } finally {
      process.stdout.write = originals.out;
      process.stderr.write = originals.err;
    }
    const output = captured.join('');
    const line = output.split('\n').find((entry) => entry.includes('OAuth token validation posture'));
    assert.ok(line, `no posture line in:\n${output}`);
    return { output, posture: JSON.parse(line.slice(line.indexOf(' {') + 1)) };
  }

  check('with no authorization server the issuer is reported NOT CHECKED, never enforced (null)', () => {
    const { output, posture } = postureFor({ authorizationServer: null });
    assert.equal(posture.issuer, 'NOT CHECKED — set OAUTH_AUTHORIZATION_SERVER to enable');
    assert.doesNotMatch(output, /enforced \(null\)/);
    assert.match(output, /OAUTH_AUTHORIZATION_SERVER is unset, so the token issuer is NOT validated/);
    // What the line reports is what validateIssuer does: with nothing to compare, every iss passes.
    assert.equal(oauth.validateIssuer({ iss: 'https://some-other-issuer' }, null, true), true);
  });

  check('a configured authorization server is reported as the enforced issuer, with no warning', () => {
    const { output, posture } = postureFor({});
    assert.equal(posture.issuer, `enforced (${ISSUER})`);
    assert.doesNotMatch(output, /OAUTH_AUTHORIZATION_SERVER is unset/);
  });

  check('OAUTH_VALIDATE_ISSUER off is reported as disabled, with or without an authorization server', () => {
    assert.equal(postureFor({ validateIssuer: false }).posture.issuer, 'DISABLED by OAUTH_VALIDATE_ISSUER');
    const unset = postureFor({ validateIssuer: false, authorizationServer: null });
    assert.equal(unset.posture.issuer, 'DISABLED by OAUTH_VALIDATE_ISSUER');
    assert.doesNotMatch(unset.output, /OAUTH_AUTHORIZATION_SERVER is unset/);
  });

  if (failures > 0) {
    console.error(`FAIL test_oauth_token_identity (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_oauth_token_identity');
}

main();
