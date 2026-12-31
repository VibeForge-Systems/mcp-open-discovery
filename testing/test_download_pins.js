'use strict';

// Everything the installer, the image, the compose files and CI download is pinned to content.
//
// A tag, a branch or "latest" is whatever its publisher put there last. What is fetched by URL has
// its SHA-256 in scripts/lib/pins.env (or, for the merge bar's tools, in .vibeforge/gates.yaml),
// images are named by digest and actions by commit. npm packages are pinned by package-lock.json.
// docs/INSTALL.md, "What is pinned", lists what cannot be.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createHash } = require('crypto');

const REPO = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(REPO, ...parts), 'utf8');
const uncommented = (text) =>
  text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'od-pins-'));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`  ok  ${name}`);
}

check('every image is named by tag and digest', () => {
  const OWN = /^(?:vibeforgesystems|ghcr\.io\/vibeforge-systems)\/mcp-open-discovery:/; // what this project builds
  const PINNED = /^[\w./-]+:[\w.-]+@sha256:[0-9a-f]{64}$/;
  const composeFiles = fs.readdirSync(path.join(REPO, 'docker')).filter((name) => /^compose.*\.ya?ml$/.test(name));
  assert.ok(composeFiles.length >= 2);
  const images = composeFiles
    .flatMap((name) => [...read('docker', name).matchAll(/^\s*image:\s*(?!!reset)(\S+)/gm)])
    .map((m) => m[1]);
  const bases = [...read('docker', 'Dockerfile').matchAll(/^FROM\s+(\S+)/gm)].map((m) => m[1]);
  assert.ok(images.length > 5 && bases.length === 2, 'the files hold the images this test looks for');
  assert.strictEqual(new Set(bases).size, 1, 'both stages use one base, so what is compiled in one runs in the other');
  assert.deepStrictEqual(
    [...bases, ...images].filter((image) => !OWN.test(image) && !PINNED.test(image)),
    [],
  );
});

check('every action is named by commit', () => {
  const dir = path.join(REPO, '.github', 'workflows');
  const uses = fs
    .readdirSync(dir)
    .flatMap((name) => [...read('.github', 'workflows', name).matchAll(/uses:\s*(\S+)/g)]);
  assert.ok(uses.length > 0);
  assert.deepStrictEqual(
    uses.map((m) => m[1]).filter((name) => !/^[\w./-]+@[0-9a-f]{40}$/.test(name)),
    [],
  );
});

check('every image a workflow runs is named by tag and digest', () => {
  const workflow = read('.github', 'workflows', 'release-image.yml');
  const images = [...workflow.matchAll(/^ {6}(?:BUILDKIT|SBOM_SCANNER): (\S+)$/gm)].map((m) => m[1]);
  assert.strictEqual(images.length, 2);
  for (const image of images) assert.match(image, /^[\w./-]+:v?\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
});

check('every tool the merge bar downloads has a checksum', () => {
  const blocks = read('.vibeforge', 'gates.yaml')
    .split(/^ {2}- id: /m)
    .slice(1);
  const tools = blocks.filter((block) => /^ {4}tool_version:/m.test(block));
  assert.ok(tools.length >= 3);
  for (const block of tools) {
    assert.match(block, /^ {4}fetch_sha256: '[0-9a-f]{64}'$/m, block.split('\n')[0]);
  }
});

check('no script or Dockerfile downloads a branch or "latest"', () => {
  for (const file of ['scripts/install_ubuntu.sh', 'scripts/lib/fetch_mibs.sh', 'docker/Dockerfile']) {
    const urls = [...uncommented(read(file)).matchAll(/https?:\/\/[^\s"']+/g)].map((m) => m[0]);
    assert.deepStrictEqual(
      urls.filter((url) => /\/(?:latest|master|main|HEAD)(?:\/|$)/.test(url)),
      [],
      file,
    );
  }
  const installer = uncommented(read('scripts', 'install_ubuntu.sh'));
  // The one file it downloads by itself is compared with the pin before apt sees it.
  assert.strictEqual((installer.match(/\b(?:curl|wget)\b[^\n]* -o /g) || []).length, 1);
  const download = installer.indexOf('releases/download/${CLOUDFLARED_VERSION}/');
  const compared = installer.indexOf('sha256sum -c >/dev/null 2>&1 <<<"${!sum_name}  ${deb}"');
  assert.ok(download > 0 && compared > download && installer.indexOf('apt-get install -y -qq "$deb"') > compared);
  // And it leaves the configuration every user of Net-SNMP on the host reads as it is.
  assert.doesNotMatch(installer, />\s*"?\/etc\/snmp|\/usr\/share\/snmp/);
  assert.match(installer, /^Environment=MIBDIRS=\+\$\{MIB_DIR\}$/m);
  assert.match(installer, /^Environment=MIBS=\+ALL$/m);
});

check('the SQLite addon is compiled wherever the project builds it', () => {
  for (const file of [
    'scripts/install_ubuntu.sh',
    'scripts/deploy/od-deploy.sh',
    'docker/Dockerfile',
    '.github/workflows/ci.yml',
  ]) {
    assert.match(uncommented(read(file)), /npm_config_build_from_source(?:=|: ')true/, file);
    assert.match(uncommented(read(file)), /npm_config_nodedir=/, file);
  }
});

check('the pins are well formed', () => {
  const pins = read('scripts', 'lib', 'pins.env');
  assert.match(pins, /^CLOUDFLARED_VERSION=\d+\.\d+\.\d+$/m);
  assert.strictEqual((pins.match(/^CLOUDFLARED_SHA256_[A-Z0-9]+=[0-9a-f]{64}$/gm) || []).length, 3);
  assert.match(pins, /^MIBS_COMMIT=[0-9a-f]{40}$/m);
  assert.strictEqual((pins.match(/^[0-9a-f]{64} {2}[A-Za-z0-9-]+$/gm) || []).length, 10);
});

check('a MIB file is installed only when its content is the pinned content', () => {
  const lib = path.join(TMP, 'lib');
  const stubs = path.join(TMP, 'stubs');
  const served = path.join(TMP, 'served');
  for (const dir of [lib, stubs, served]) fs.mkdirSync(dir);
  fs.copyFileSync(path.join(REPO, 'scripts', 'lib', 'fetch_mibs.sh'), path.join(lib, 'fetch_mibs.sh'));
  const sum = (text) => createHash('sha256').update(text).digest('hex');
  fs.writeFileSync(
    path.join(lib, 'pins.env'),
    `MIBS_COMMIT=${'a'.repeat(40)}\nMIBS_SHA256="\n${sum('good\n')}  GOOD-MIB\n${sum('right\n')}  CHANGED-MIB\n${sum('x')}  ABSENT-MIB\n"\n`,
  );
  fs.writeFileSync(path.join(served, 'GOOD-MIB'), 'good\n');
  fs.writeFileSync(path.join(served, 'CHANGED-MIB'), 'wrong\n');
  // wget -q -T 30 -O <file> <url>
  fs.writeFileSync(
    path.join(stubs, 'wget'),
    `#!/bin/sh\necho "$6" >>'${TMP}/urls'\n[ -f "${served}/\${6##*/}" ] || { : >"$5"; exit 8; }\ncp "${served}/\${6##*/}" "$5"\n`,
    { mode: 0o755 },
  );
  const dest = path.join(TMP, 'mibs');
  const run = () =>
    spawnSync('sh', [path.join(lib, 'fetch_mibs.sh'), dest], {
      encoding: 'utf8',
      env: { PATH: `${stubs}${path.delimiter}${process.env.PATH}` },
    });
  const first = run();
  assert.strictEqual(first.status, 1, first.stderr);
  assert.match(first.stderr, /CHANGED-MIB does not match its pinned SHA-256/);
  assert.match(first.stderr, /could not download ABSENT-MIB/);
  assert.deepStrictEqual(fs.readdirSync(dest), ['GOOD-MIB']);
  assert.ok(fs.readFileSync(path.join(TMP, 'urls'), 'utf8').includes(`/${'a'.repeat(40)}/mibs/GOOD-MIB`));

  // One that cannot be downloaded is not an error, one already there is not fetched again, and one
  // whose content was changed on the host is.
  fs.writeFileSync(path.join(served, 'CHANGED-MIB'), 'right\n');
  assert.strictEqual(run().status, 0);
  fs.rmSync(path.join(TMP, 'urls'));
  fs.writeFileSync(path.join(dest, 'CHANGED-MIB'), 'edited\n');
  assert.strictEqual(run().status, 0);
  assert.strictEqual(fs.readFileSync(path.join(dest, 'CHANGED-MIB'), 'utf8'), 'right\n');
  assert.ok(!fs.readFileSync(path.join(TMP, 'urls'), 'utf8').includes('GOOD-MIB'));
});

console.log(`\ndownload pins: ${checks} checks passed`);
