'use strict';

// WHAT A RELEASE PUBLISHES AS AN IMAGE, AND WHAT IT DOES NOT.
//
// The published image has no Nmap, whose licence sets terms for distributing the two together. That is
// a property of the default build, so it is pinned from both sides: an image has Nmap only when the
// build asks for it, the compose files that build for this machine ask, and the release does not.
// scripts/release/check-image.sh looks inside the image itself, and needs Docker: the merge bar's
// docker-image check runs it.
//
// The rest is what stands between a pushed tag and the registry: one job can write and it waits for a
// person, and a version that is published never changes.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(REPO, ...parts), 'utf8');
const uncommented = (text) => text.replace(/^\s*#.*$/gm, '');
const { version } = JSON.parse(read('package.json'));
const IMAGE = 'ghcr.io/vibeforge-systems/mcp-open-discovery';

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`  ok  ${name}`);
}

check('an image has Nmap only when its build asks for it', () => {
  const dockerfile = uncommented(read('docker', 'Dockerfile'));
  assert.match(dockerfile, /^ARG WITH_NMAP=false$/m);
  const steps = dockerfile.split(/^(?=[A-Z]+ )/m).filter((step) => /^RUN [^]*\bnmap\b/.test(step));
  assert.strictEqual(steps.length, 1, 'one step has to do with Nmap');
  assert.match(steps[0], /^RUN set -eux; \\\n\s+\[ "\$WITH_NMAP" = true \] \|\| exit 0; \\\n/);

  for (const file of ['compose.yml', 'compose.amqp-smoke.yml']) {
    assert.match(uncommented(read('docker', file)), /^ {6}args:\n\s*WITH_NMAP: 'true'$/m, file);
  }
  const release = uncommented(read('.github', 'workflows', 'release-image.yml'));
  assert.doesNotMatch(release, /nmap|--build-arg/i);
  assert.ok(release.indexOf('scripts/release/check-image.sh') < release.indexOf('actions/upload-artifact@'));
});

check('the compose file for the published image builds nothing and grants nothing', () => {
  const compose = uncommented(read('docker', 'compose.release.yml'));
  assert.ok(compose.includes(`    image: ${IMAGE}:\${MCP_IMAGE_TAG:-${version}}\n`), 'the image of this version');
  assert.doesNotMatch(compose, /^ {4}(?:build|cap_add|privileged):/m);
  assert.match(compose, /^ {4}cap_drop:\n {6}- ALL$/m);
  assert.match(compose, /^ {4}security_opt:\n {6}- no-new-privileges:true$/m);
  assert.match(compose, /^ {4}read_only: true$/m);
  assert.match(compose, /^ {4}mem_limit: \S+$/m);
  assert.match(compose, /^ {4}pids_limit: \S+$/m);
  assert.match(compose, /^ {6}- '\$\{MCP_PUBLISH_ADDRESS:-127\.0\.0\.1\}:6270:6270'$/m);
  assert.match(compose, /^ {6}HTTP_ALLOW_UNAUTHENTICATED: \$\{HTTP_ALLOW_UNAUTHENTICATED:-true\}$/m);
});

check('the file that adds Nmap starts from that image, and grants what the built image has', () => {
  const addition = uncommented(read('docker', 'compose.nmap.yml'));
  assert.ok(addition.includes(`        FROM ${IMAGE}:\${MCP_IMAGE_TAG:-${version}}\n`), 'the image of this version');
  assert.match(addition, /^ {4}image: !reset null$/m, 'the result has no name a registry could have');
  assert.match(addition, /^ {8}USER mcpuser$/m);
  const setcap = (text) => /setcap (\S+) \/usr\/bin\/nmap/.exec(text)[1];
  assert.strictEqual(setcap(addition), setcap(read('docker', 'Dockerfile')));
  const grants = (text) => /^ {4}cap_add:\n(?: {6}- \w+\n)+/m.exec(text)[0];
  assert.strictEqual(grants(addition), grants(uncommented(read('docker', 'compose.yml'))));
});

check('a release tag starts it, one job can write, and that job waits for a person', () => {
  const workflow = uncommented(read('.github', 'workflows', 'release-image.yml'));
  assert.match(workflow, /^on:\n {2}push:\n {4}tags: \['v\*'\]\n\n/m, 'nothing else starts it');
  assert.match(workflow, /^permissions: \{\}$/m);
  const jobs = Object.fromEntries(
    workflow
      .slice(workflow.indexOf('\njobs:\n') + 7)
      .split(/^ {2}(?=\w+:\n)/m)
      .filter((text) => text.trim())
      .map((text) => [text.slice(0, text.indexOf(':')), text]),
  );
  assert.deepStrictEqual(Object.keys(jobs), ['verify', 'build', 'publish']);
  assert.doesNotMatch(jobs.verify + jobs.build, /: write$/m);
  assert.match(jobs.build, /^ {4}needs: verify$/m);
  assert.match(jobs.publish, /^ {4}needs: \[verify, build\]$/m);
  assert.match(jobs.publish, /^ {4}environment: release$/m);
  assert.doesNotMatch(jobs.publish, /\bnpm\b|docker buildx build/, 'the job that can write runs no dependency');
  assert.match(jobs.verify, /environments\/release"[^]*required_reviewers/, 'an unprotected environment stops it');
});

check('a published version never changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-release-image-'));
  try {
    const index = '{"manifests":[]}';
    const digest = `sha256:${createHash('sha256').update(index).digest('hex')}`;
    const other = `sha256:${'0'.repeat(64)}`;
    const log = path.join(dir, 'log');
    fs.writeFileSync(
      path.join(dir, 'skopeo'),
      `#!/bin/sh\n[ "$1" = inspect ] && printf manifest || echo "skopeo $*" >>'${log}'\n`,
      { mode: 0o755 },
    );
    // What the registry has under the tag is in the file `tag`; no file, no tag.
    fs.writeFileSync(
      path.join(dir, 'docker'),
      `#!/bin/sh
case "$*" in
  *--dry-run*) echo '${index}' ;;
  *" create --tag "*) echo "docker $*" >>'${log}'; printf '%s' '${digest}' >'${dir}/tag' ;;
  *" inspect "*) [ -f '${dir}/down' ] && { echo 'ERROR: 503 Service Unavailable' >&2; exit 1; }
    [ -f '${dir}/tag' ] || { echo 'ERROR: image: not found' >&2; exit 1; }
    cat '${dir}/tag' ;;
esac
`,
      { mode: 0o755 },
    );
    const publish = (state = {}) => {
      for (const file of ['log', 'tag', 'down']) fs.rmSync(path.join(dir, file), { force: true });
      for (const [file, text] of Object.entries(state)) fs.writeFileSync(path.join(dir, file), text);
      const run = spawnSync(
        'bash',
        [path.join(REPO, 'scripts', 'release', 'publish-image.sh'), IMAGE, '1.2.3', 'a.tar', 'b.tar'],
        { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } },
      );
      return { ...run, tagged: /^docker .* --tag /m.test(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '') };
    };

    const first = publish();
    assert.deepStrictEqual([first.status, first.stdout, first.tagged], [0, `${digest}\n`, true], first.stderr);
    const again = publish({ tag: digest });
    assert.deepStrictEqual([again.status, again.stdout, again.tagged], [0, `${digest}\n`, false], again.stderr);
    const changed = publish({ tag: other });
    assert.deepStrictEqual([changed.status, changed.stdout, changed.tagged], [1, '', false]);
    assert.match(changed.stderr, /already published/);
    const unknown = publish({ down: '' });
    assert.deepStrictEqual([unknown.status, unknown.stdout, unknown.tagged], [1, '', false]);
    assert.match(unknown.stderr, /cannot tell whether/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\nrelease image: ${checks} checks passed`);
