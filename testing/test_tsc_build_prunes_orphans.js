'use strict';

// scripts/tsc-build.js: a build removes the compiled files of modules that no longer exist, and
// nothing else.
//
// THE DEFECT. tsc never cleans its outDir. After amqp-server-transport.ts and amqp-utils.ts moved
// into a package, their compiled copies stayed in a developer's dist-ts/ until
// test_amqp_extension_contract.js tripped over them. On a deployed host nothing trips: the
// installer rsyncs with dist-ts/ and plugins/src/*/dist excluded and builds in place, so .222
// carried both orphans after the 2026-10-23 deploy, and a builtin's hashed dist/ could carry one
// too.
//
// Each case runs the real wrapper over a real throwaway TypeScript project, compiled by the
// repository's own tsc. The deletions are the dangerous half, so most cases are about what must
// SURVIVE: current output, copied assets, anything outside the outDir, symlinks, and the whole tree
// when the compile fails or the configuration cannot be trusted.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const WRAPPER = path.join(REPO, 'scripts', 'tsc-build.js');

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

const roots = [];
function project(files, compilerOptions = { outDir: 'dist' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-tsc-build-'));
  roots.push(root);
  const tsconfig = {
    compilerOptions: {
      target: 'ES2020',
      module: 'commonjs',
      strict: true,
      declaration: true,
      sourceMap: true,
      rootDir: 'src',
      types: [],
      ...compilerOptions,
    },
    include: ['src/**/*.ts'],
  };
  write(root, 'tsconfig.json', JSON.stringify(tsconfig, null, 2));
  for (const [file, content] of Object.entries(files)) write(root, file, content);
  return root;
}

function write(root, file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

function build(root) {
  return spawnSync(process.execPath, [WRAPPER, '-p', path.join(root, 'tsconfig.json')], { encoding: 'utf8' });
}

const exists = (root, file) => fs.existsSync(path.join(root, file));

function testOrphansGoAndEverythingElseStays() {
  const root = project({
    'src/keep.ts': 'export const keep = 1;\n',
    'src/sub/gone.ts': 'export const gone = 2;\n',
    'src/only/lonely.ts': 'export const lonely = 3;\n',
  });
  const first = build(root);
  assert.equal(first.status, 0, `fixture build failed: ${first.stdout}${first.stderr}`);
  for (const file of ['dist/keep.js', 'dist/sub/gone.js', 'dist/sub/gone.d.ts', 'dist/only/lonely.js.map']) {
    assert.ok(exists(root, file), `fixture problem: ${file} was not emitted`);
  }

  // Delete two modules, and put beside their output the things a real tree also holds.
  fs.rmSync(path.join(root, 'src', 'sub', 'gone.ts'));
  fs.rmSync(path.join(root, 'src', 'only'), { recursive: true });
  write(root, 'dist/schema.sql', 'CREATE TABLE t (id INTEGER);\n');
  write(root, 'dist/sub/data.json', '{}\n');
  write(root, 'elsewhere/old.js', 'module.exports = 0;\n');
  write(root, 'elsewhere/target.js', 'module.exports = 0;\n');
  let symlinked = true;
  try {
    fs.symlinkSync(path.join(root, 'elsewhere', 'target.js'), path.join(root, 'dist', 'link.js'));
  } catch {
    symlinked = false;
  }

  const second = build(root);
  check('the rebuild succeeds and names what it pruned', () => {
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.match(second.stdout, /pruned 6 stale file\(s\)/);
  });
  check("a deleted module's .js, .d.ts and maps are gone", () => {
    for (const file of ['sub/gone.js', 'sub/gone.d.ts', 'sub/gone.js.map', 'only/lonely.js', 'only/lonely.d.ts']) {
      assert.ok(!exists(root, path.join('dist', file)), `dist/${file} survived`);
    }
  });
  check('a directory pruning emptied is removed; one still holding an asset is not', () => {
    assert.ok(!exists(root, 'dist/only'), 'dist/only/ survived empty');
    assert.ok(exists(root, 'dist/sub'), 'dist/sub/ was removed while it still held data.json');
  });
  check('CONTROL: current output survives', () => {
    for (const file of ['dist/keep.js', 'dist/keep.d.ts', 'dist/keep.js.map']) assert.ok(exists(root, file), file);
  });
  check('CONTROL: copied assets survive, whatever directory they sit in', () => {
    assert.ok(exists(root, 'dist/schema.sql'));
    assert.ok(exists(root, 'dist/sub/data.json'));
  });
  check('CONTROL: compiled-looking files outside the outDir survive', () => {
    assert.ok(exists(root, 'elsewhere/old.js'));
  });
  if (symlinked) {
    check('CONTROL: a symlink in the outDir is neither followed nor removed', () => {
      assert.ok(fs.lstatSync(path.join(root, 'dist', 'link.js')).isSymbolicLink());
      assert.ok(exists(root, 'elsewhere/target.js'));
    });
  }
}

function testAFailedCompilePrunesNothing() {
  const root = project({ 'src/fine.ts': 'export const fine = 1;\n' });
  assert.equal(build(root).status, 0, 'fixture build failed');
  write(root, 'dist/orphan.js', 'module.exports = 1;\n');
  write(root, 'src/broken.ts', 'export const broken: number = "not a number";\n');

  const result = build(root);
  check('a compile with type errors fails the build and prunes nothing', () => {
    assert.notEqual(result.status, 0, 'the build must fail');
    assert.match(result.stdout, /TS2322/, 'the compiler diagnostic must still reach the operator');
    assert.ok(exists(root, 'dist/orphan.js'), 'an orphan was pruned on the strength of a failed compile');
  });
}

function testAnUntrustworthyOutDirIsRefused() {
  for (const [label, options] of [
    ['an outDir that is the project root', { outDir: '.', rootDir: 'src' }],
    ['an outDir outside the project', { outDir: '../outside-dist' }],
    ['no outDir at all', { outDir: undefined }],
  ]) {
    const root = project({ 'src/a.ts': 'export const a = 1;\n' }, options);
    write(root, 'stray.js', 'module.exports = 1;\n');
    write(root, 'src/stray.js', 'module.exports = 1;\n');
    const result = build(root);
    check(`${label} is refused before anything is compiled or deleted`, () => {
      assert.notEqual(result.status, 0, 'the wrapper must refuse');
      assert.match(result.stderr, /refusing/);
      assert.ok(exists(root, 'stray.js') && exists(root, 'src/stray.js'), 'a file was deleted');
      assert.ok(!exists(root, 'src/a.js') && !exists(root, 'a.js'), 'tsc ran anyway');
    });
  }
}

function testEveryEmittingBuildGoesThroughTheWrapper() {
  // The wrapper only helps the scripts that use it. Any npm script that runs tsc WITHOUT --noEmit
  // writes build output, and must go through it, or that output is back to accumulating orphans.
  const scripts = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).scripts;
  check('no npm script emits with a bare tsc', () => {
    const bare = Object.entries(scripts)
      .filter(([, command]) => /typescript\/bin\/tsc|(^|\s)tsc\s/.test(command) && !/--noEmit/.test(command))
      .map(([name]) => name);
    assert.deepEqual(bare, [], `these scripts emit without pruning: ${bare.join(', ')}`);
  });
  check('build:ts and every builtin plugin build use scripts/tsc-build.js', () => {
    const builtins = fs
      .readdirSync(path.join(REPO, 'plugins', 'src'))
      .filter((dir) => fs.existsSync(path.join(REPO, 'plugins', 'src', dir, 'tsconfig.json')));
    assert.ok(builtins.length > 0, 'fixture problem: no builtin plugin projects found');
    assert.match(scripts['build:ts'], /^node scripts\/tsc-build\.js -p tsconfig\.json /);
    for (const dir of builtins) {
      assert.equal(
        scripts[`build:plugin:${dir}`],
        `node scripts/tsc-build.js -p plugins/src/${dir}/tsconfig.json`,
        `build:plugin:${dir}`,
      );
    }
  });
}

function main() {
  console.log('test_tsc_build_prunes_orphans');
  try {
    testOrphansGoAndEverythingElseStays();
    testAFailedCompilePrunesNothing();
    testAnUntrustworthyOutDirIsRefused();
    testEveryEmittingBuildGoesThroughTheWrapper();
  } finally {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.join(os.tmpdir(), 'outside-dist'), { recursive: true, force: true });
  }
  if (failures > 0) {
    console.error(`FAIL test_tsc_build_prunes_orphans (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_tsc_build_prunes_orphans');
}

main();
