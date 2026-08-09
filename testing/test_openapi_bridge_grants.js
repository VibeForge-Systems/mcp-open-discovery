'use strict';

// ONE PLUGIN'S FILESYSTEM NEEDS ARE A PROPERTY OF THE OPERATOR'S CONFIG, NOT OF ITS CODE.
//
// Every other builtin's grant set can be written down once. openapi-bridge's cannot: with a `url:`
// spec it reads nothing from disk and serves its tools on code grants alone, while a `file:` spec
// needs exactly one path — the one the operator named, which is not in this repository. A static
// manifest permission is wrong in both directions simultaneously: too wide for the url case, and
// unknowable for the file case.
//
// deriveRequiredFsReads() computes it from the parsed config at activation instead. This suite
// pins the two properties that make that derivation trustworthy:
//
//   1. IT MATCHES WHAT THE PLUGIN ACTUALLY OPENS. spec-loader does
//        if (spec.url) { fetch } else if (spec.file) { readFile }
//      so a spec carrying BOTH never opens the file. Granting a read for it hands out authority
//      nothing exercises — over-granting, which is the failure this function exists to prevent.
//      A derivation that drifts from that branch is worse than no derivation, because it produces
//      an allowlist that LOOKS precise and isn't.
//
//   2. IT NAMES THE PATH THE SYSCALL WILL USE. readFile() resolves a relative path against the
//      cwd, so a grant naming the relative form would not match what the permission model sees,
//      and the refusal would look like a sandbox bug rather than a grant bug.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const { deriveRequiredFsReads } = require(
  path.join(REPO_ROOT, 'dist-ts', 'plugins', 'src', 'openapi-bridge', 'src', 'config.js'),
);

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

function main() {
  check('no specs means no filesystem grant at all', () => {
    assert.deepEqual(deriveRequiredFsReads({ specs: [] }), []);
  });

  check('a url-only spec needs NO filesystem read', () => {
    // The case a static `fsRead: true` gets wrong: the plugin never touches the disk here.
    assert.deepEqual(
      deriveRequiredFsReads({ specs: [{ apiId: 'a', url: 'https://example.invalid/openapi.json' }] }),
      [],
    );
  });

  check('a file spec yields exactly that path, made absolute', () => {
    const derived = deriveRequiredFsReads({ specs: [{ apiId: 'a', file: '/srv/specs/petstore.json' }] });
    assert.deepEqual(derived, ['/srv/specs/petstore.json']);
  });

  check('a RELATIVE file path is resolved the way readFile would resolve it', () => {
    // readFile('specs/x.json') opens <cwd>/specs/x.json. A grant naming the relative form would
    // not match that syscall, and the refusal would read as a sandbox bug.
    const derived = deriveRequiredFsReads({ specs: [{ apiId: 'a', file: 'specs/x.json' }] });
    assert.deepEqual(derived, [path.resolve('specs/x.json')]);
    assert.ok(path.isAbsolute(derived[0]), 'the derived grant must be absolute');
  });

  check('a spec carrying BOTH url and file needs NO file grant', () => {
    // THE OVER-GRANTING CASE. spec-loader takes the url branch, so the file is never opened.
    assert.deepEqual(
      deriveRequiredFsReads({
        specs: [{ apiId: 'a', url: 'https://example.invalid/o.json', file: '/srv/never-read.json' }],
      }),
      [],
    );
  });

  check('an empty-string url does not suppress a real file grant', () => {
    // `url: ""` is falsy at the branch, so the file IS read. A truthiness bug here would silently
    // withhold a grant the plugin needs, and the tool would fail at call time with a refusal.
    assert.deepEqual(
      deriveRequiredFsReads({ specs: [{ apiId: 'a', url: '', file: '/srv/real.json' }] }),
      ['/srv/real.json'],
    );
  });

  check('multiple file specs are deduplicated and deterministically ordered', () => {
    // An allowlist that reorders between activations is one nobody can diff, and diffing it is how
    // an operator reviews it.
    const derived = deriveRequiredFsReads({
      specs: [
        { apiId: 'c', file: '/srv/c.json' },
        { apiId: 'a', file: '/srv/a.json' },
        { apiId: 'dup', file: '/srv/a.json' },
        { apiId: 'b', url: 'https://example.invalid/b.json' },
      ],
    });
    assert.deepEqual(derived, ['/srv/a.json', '/srv/c.json']);
  });

  check('the derivation still mirrors the branch spec-loader actually takes', () => {
    // THE ANTI-DRIFT GUARD, and the reason this suite is worth having at all. The derivation is
    // only correct while it agrees with spec-loader's precedence. If someone reorders that branch
    // to prefer `file`, every "both" config silently loses a grant it now needs, and the failure
    // surfaces as a permission refusal at tool-call time with nothing pointing back here.
    const loader = fs.readFileSync(
      path.join(REPO_ROOT, 'plugins', 'src', 'openapi-bridge', 'src', 'spec-loader.ts'),
      'utf8',
    );
    const urlBranch = loader.search(/if\s*\(\s*spec\.url\s*\)/);
    const fileBranch = loader.search(/else\s+if\s*\(\s*spec\.file\s*\)/);
    assert.ok(urlBranch !== -1, 'spec-loader must still branch on spec.url');
    assert.ok(fileBranch !== -1, 'spec-loader must still take spec.file as the ELSE branch');
    assert.ok(
      urlBranch < fileBranch,
      'spec-loader now prefers file over url — deriveRequiredFsReads must be updated to match, ' +
        'or every spec carrying both will be denied the read it has started needing',
    );
  });

  check('the manifest still declares the coarse permission this replaces', () => {
    // Kept honest rather than tidy: until the host consumes the derived set, `fsRead: true` is
    // still what the runtime is going on, and pretending otherwise in the manifest would overstate
    // the boundary — the exact failure this whole project exists to correct.
    const manifest = require(path.join(REPO_ROOT, 'plugins', 'src', 'openapi-bridge', 'mcp-plugin.json'));
    assert.equal(
      manifest.permissions.fsRead,
      true,
      'openapi-bridge still declares fsRead: true, because nothing enforces the derived set yet',
    );
  });

  if (failures > 0) {
    console.error(`FAIL test_openapi_bridge_grants (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_openapi_bridge_grants (grants derive from config and match what the loader opens)');
}

main();
