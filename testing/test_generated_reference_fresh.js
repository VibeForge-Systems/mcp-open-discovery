'use strict';

// THE GENERATED REFERENCE UNDER docs/reference/ IS WHAT THE BUILT SERVER SERVES TODAY.
//
// docs/reference/TOOLS.md, PLUGINS.md and PLUGIN_MANIFEST.md are written by
// scripts/gen-tool-reference.js from the running server (tools/list and prompts/list over stdio),
// the built-in manifests, the tier constants, the plugin sources and the manifest schema. A tool
// description edited in a plugin, a plugin added under plugins/src/, or a schema field changed
// without regenerating leaves the pages describing a server that no longer exists. This suite
// regenerates them and fails, naming each page, when the committed copy differs.
//
// WHAT IT RUNS. The generator in --check mode, as a process, against the repository: the same
// command `npm run docs:reference:check` runs after its build. It also loads the generator as a
// module and generates once in-process, so the controls below can compare the committed pages
// with what the server served on this run.
//
// THE CONTROLS, because "the generator reported no drift" passes just as well when the generator
// has stopped generating anything:
//   - PAGE_NAMES is hand-written: the generator must still produce exactly these three pages.
//   - Each committed page exists, is above a hand-set size floor, starts with an H1 and carries the
//     do-not-edit notice with the regenerate command.
//   - TOOLS.md has one tool heading per tool tools/list returned on this run, and that number is
//     above zero and is the number the page states. REQUIRED_TOOLS names three tools by hand (one
//     built-in plugin tool and the two the server registers itself), so a page or a boot that has
//     lost them fails by name.
//   - PLUGINS.md has one entry per directory under plugins/src/, read here from the filesystem, not
//     from the generator.
//   - PLUGIN_MANIFEST.md has a heading for every top-level property and every $defs entry of the
//     schema, read here from the schema file.
//   - NEGATIVE CONTROLS. An altered copy of TOOLS.md, held in memory, must be reported stale by the
//     comparison the CLI uses; and the CLI, run with --check against a temporary copy of the pages
//     in which PLUGINS.md is altered, must exit non-zero naming PLUGINS.md and no other page. The
//     committed pages are never edited.
//   - The pages are not ignored by git: a .gitignore pattern that matches docs/reference/ would
//     keep them out of the pushed tree while this suite read them from disk.
//   - PLUGIN_MANIFEST.md repeats no `pattern` found under the schema's `dist` object or in a
//     definition a `dist` field refers to, read here from the schema file and independent of the
//     generator's own list of withheld patterns.
//   - Every environment variable PLUGINS.md lists is named in docs/ENVIRONMENT_VARIABLES.md, the
//     page PLUGINS.md sends readers to for them.
//   - THE SOURCE SCAN, on fixtures. The generator's child_process scan is run over small TypeScript
//     files written to a temporary directory: a call it follows must name its program, and a
//     child_process function used any other way must be reported, so a scan that has stopped
//     seeing a way in fails here rather than leaving PLUGINS.md wrong.
//
// CLEANUP. The temporary directory is removed on every exit, including one forced by SIGINT,
// SIGTERM, SIGHUP or SIGQUIT, and the CLI runs still in flight are stopped then too.
//
// COST AND SCOPE. Three boots of dist-ts/src/main.js in stdio mode (one in-process generation and
// two --check runs, side by side), each with its own temporary DATA_DIR and PLUGINS_ROOT under the
// system temp directory, removed afterwards. It binds no port and touches no network. It needs a
// build; `npm run test:ci` and `npm run test:policy` build first.

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// The same git environment testing/test_doc_links_resolve.js uses, so the two agree on what git ignores.
const { gitEnv } = require('./helpers/git-env');

const REPO = path.resolve(__dirname, '..');
const GENERATOR = path.join(REPO, 'scripts', 'gen-tool-reference.js');
const REFERENCE_DIR = path.join(REPO, 'docs', 'reference');
const PLUGINS_SRC = path.join(REPO, 'plugins', 'src');
const SCHEMA = path.join(REPO, 'docs', 'mcp-od-marketplace', 'specs', 'schemas', 'mcp-plugin.schema.v2.json');

/** The pages the generator must produce. Hand-written: the control for the generator's own list. */
const PAGE_NAMES = ['TOOLS.md', 'PLUGINS.md', 'PLUGIN_MANIFEST.md'];
/** Hand-set floors, well below today's sizes, so an emptied page fails. */
const MIN_BYTES = { 'TOOLS.md': 50_000, 'PLUGINS.md': 5_000, 'PLUGIN_MANIFEST.md': 5_000 };
/** Tools the page must list: one built-in plugin tool other suites probe with, and the server's two. */
const REQUIRED_TOOLS = ['mcp_od_registry_list_plugins', 'mcp_od_claims_pending', 'mcp_od_claims_assert'];
const NOTICE = 'do not edit this page by hand';
const REGENERATE = 'npm run docs:reference';
const CLI_TIMEOUT_MS = 240_000;
const ENV_DOC = path.join(REPO, 'docs', 'ENVIRONMENT_VARIABLES.md');
const CLEANUP_SIGNALS =
  process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

/** CLI runs in flight, stopped if this process is made to exit. */
const cliChildren = new Set();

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

function readCommitted(page) {
  const file = path.join(REFERENCE_DIR, page);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

/** Headings of the given level whose whole text is one code span, in page order. */
function codeHeadings(markdown, level) {
  const pattern = new RegExp(`^${'#'.repeat(level)} \`([^\`]+)\`$`, 'gm');
  return [...markdown.matchAll(pattern)].map((match) => match[1]);
}

/** Run the generator CLI; resolves { code, stdout, stderr }. */
function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [GENERATOR, ...args], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
    cliChildren.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`the generator did not finish within ${CLI_TIMEOUT_MS} ms`));
    }, CLI_TIMEOUT_MS);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      cliChildren.delete(child);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Every `pattern` under the schema's `dist` object, following $ref into $defs, as { pointer, pattern }.
 * Walked here, not taken from the generator, so a generator that stopped withholding one fails.
 */
function distPatterns(schema) {
  const found = [];
  const seen = new Set();
  const visit = (node, pointer) => {
    if (!node || typeof node !== 'object' || seen.has(pointer)) return;
    seen.add(pointer);
    if (typeof node.pattern === 'string') found.push({ pointer, pattern: node.pattern });
    const ref = typeof node.$ref === 'string' ? /^#\/\$defs\/(.+)$/.exec(node.$ref) : null;
    if (ref && schema.$defs?.[ref[1]]) visit(schema.$defs[ref[1]], `/$defs/${ref[1]}`);
    for (const [key, value] of Object.entries(node)) visit(value, `${pointer}/${key}`);
  };
  visit(schema.properties?.dist, '/properties/dist');
  return found;
}

/**
 * Fixtures for the generator's child_process scan. `programs` is what a followed call must report,
 * with no problem; a case without it must be reported as a use the scan does not follow.
 */
const SCAN_CASES = [
  {
    name: 'import-call',
    label: 'a call through an import declaration names its program',
    source: "import { execFile } from 'node:child_process';\nexport const run = () => execFile('curl', []);\n",
    programs: ['curl'],
  },
  {
    name: 'require-namespace-call',
    label: 'a call through a require() namespace names its program',
    source: "const cp = require('node:child_process');\nexport const run = () => cp.spawn('curl', []);\n",
    programs: ['curl'],
  },
  {
    name: 'dynamic-import-member',
    label: 'a call through a member destructured from import() names its program',
    source:
      "export async function run() {\n  const { spawn } = await import('node:child_process');\n  spawn('curl', []);\n}\n",
    programs: ['curl'],
  },
  {
    name: 'dynamic-import-namespace',
    label: 'a call through an import() namespace names its program',
    source:
      "export async function run() {\n  const cp = await import('node:child_process');\n  cp.spawn('curl', []);\n}\n",
    programs: ['curl'],
  },
  {
    name: 'promisify-bound',
    label: 'a call through a promisify() bound to a variable names its program',
    source:
      "import { promisify } from 'node:util';\nimport { execFile } from 'node:child_process';\n" +
      "const execFileAsync = promisify(execFile);\nexport const run = () => execFileAsync('curl', []);\n",
    programs: ['curl'],
  },
  {
    name: 'require-member-passed-on',
    label: 'a require() namespace member passed on as a value is reported',
    source:
      "const cp = require('node:child_process');\nfunction runner(fn: any) {\n  return fn('curl', []);\n}\n" +
      'export const run = () => runner(cp.execFile);\n',
  },
  {
    name: 'import-passed-on',
    label: 'an imported child_process function passed on as a value is reported',
    source:
      "import { execFile } from 'node:child_process';\nfunction runner(fn: any) {\n  return fn('curl', []);\n}\n" +
      'export const run = () => runner(execFile);\n',
  },
  {
    name: 'promisify-passed-on',
    label: 'a promisify() of a child_process function passed on as a value is reported',
    source:
      "import { promisify } from 'node:util';\nimport { execFile } from 'node:child_process';\n" +
      "function runner(fn: any) {\n  return fn('curl', []);\n}\nexport const run = () => runner(promisify(execFile));\n",
  },
  {
    name: 'require-passed-on',
    label: 'a require() of child_process passed on as a value is reported',
    source:
      "function use(m: any) {\n  return m.spawn('curl', []);\n}\nexport const run = () => use(require('node:child_process'));\n",
  },
  {
    name: 'dynamic-import-default',
    label: "an import()'s default export used in place is reported",
    source: "export async function run() {\n  (await import('node:child_process')).default.spawn('curl', []);\n}\n",
  },
  {
    name: 're-export',
    label: 'a re-export of child_process is reported',
    source: "export { spawn } from 'node:child_process';\n",
  },
];

function checkSourceScan(generator, tmp) {
  const dir = path.join(tmp, 'scan');
  fs.mkdirSync(dir);
  for (const scanCase of SCAN_CASES) {
    check(`SOURCE SCAN: ${scanCase.label}`, () => {
      const file = path.join(dir, `${scanCase.name}.ts`);
      fs.writeFileSync(file, scanCase.source);
      const result = generator.createScanner([file]).scan();
      if (scanCase.programs) {
        assert.deepEqual(result.programProblems, [], 'the scan reported a problem with a call it should follow');
        assert.deepEqual(result.programs, scanCase.programs);
      } else {
        assert.ok(
          result.programProblems.length > 0,
          `the scan reported nothing; it found programs ${JSON.stringify(result.programs)}`,
        );
      }
    });
  }
}

async function main() {
  const generator = require(GENERATOR);

  check('the generator still produces exactly the three reference pages', () => {
    assert.deepEqual(Object.values(generator.PAGES).sort(), [...PAGE_NAMES].sort());
  });

  const committed = Object.fromEntries(PAGE_NAMES.map((page) => [page, readCommitted(page)]));
  for (const page of PAGE_NAMES) {
    check(`docs/reference/${page} exists, is not trivial, and says it is generated`, () => {
      const text = committed[page];
      assert.ok(text !== null, `docs/reference/${page} is missing; run \`${REGENERATE}\``);
      assert.ok(
        Buffer.byteLength(text) >= MIN_BYTES[page],
        `${Buffer.byteLength(text)} bytes, below the floor of ${MIN_BYTES[page]}: the page was emptied`,
      );
      assert.match(text, /^# \S/, 'the page does not start with an H1');
      assert.ok(text.includes(NOTICE), `the page lost its notice "${NOTICE}"`);
      assert.ok(text.includes(REGENERATE), `the page no longer names the regenerate command \`${REGENERATE}\``);
    });
  }

  check('the committed pages are not ignored by git, so they reach the pushed tree', () => {
    if (!fs.existsSync(path.join(REPO, '.git'))) {
      console.log('    (no .git at the repository root: nothing to ask git)');
      return;
    }
    const env = gitEnv();
    let ignored = '';
    try {
      ignored = execFileSync(
        'git',
        ['check-ignore', '--no-index', ...PAGE_NAMES.map((page) => `docs/reference/${page}`)],
        { cwd: REPO, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (error) {
      if (error.status !== 1) throw error; // 1 means "none of them is ignored"
    }
    assert.equal(ignored.trim(), '', `git ignores: ${ignored.trim()}`);
  });

  // Generate once in-process, for the controls; then the CLI, twice, side by side.
  let summary = '';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpod-reference-check-'));
  // On a forced exit the finally below never runs. The in-process generation exits on a signal
  // after stopping its own server; this listener then removes the directory and stops the CLI runs,
  // and a signal that arrives when no generation is listening exits through it.
  const cleanup = () => {
    for (const child of cliChildren) child.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  process.on('exit', cleanup);
  const onSignal = (signal) => {
    if (process.listenerCount(signal) === 1) process.exit(128 + (os.constants.signals[signal] ?? 0));
  };
  for (const signal of CLEANUP_SIGNALS) process.on(signal, onSignal);
  try {
    const altered = path.join(tmp, 'altered');
    fs.mkdirSync(altered);
    for (const page of PAGE_NAMES) {
      if (committed[page] !== null) fs.writeFileSync(path.join(altered, page), committed[page]);
    }
    if (committed['PLUGINS.md'] !== null) {
      fs.writeFileSync(path.join(altered, 'PLUGINS.md'), committed['PLUGINS.md'].replace(/\n## /, '\n## altered '));
    }

    const [{ pages, facts }, real, negative] = await Promise.all([
      generator.generate(),
      runCli(['--check']),
      runCli(['--check', '--reference-dir', altered]),
    ]);
    summary = `${facts.toolNames.length} tools served, ${facts.pluginNames.length} plugins`;

    check('`gen-tool-reference.js --check` finds every committed page current', () => {
      assert.equal(
        real.code,
        0,
        `exit ${real.code}. Regenerate with \`${REGENERATE}\` and commit the pages.\n${real.stderr.trim()}`,
      );
    });

    check('the in-process generation agrees: no page differs from its committed copy', () => {
      const stale = generator.findStale(pages, readCommitted);
      assert.deepEqual(
        stale.map((s) => s.page),
        [],
        stale.map((s) => `docs/reference/${s.page} ${s.problem}`).join('\n'),
      );
    });

    check('NEGATIVE CONTROL: an altered copy of TOOLS.md, in memory, is reported stale and nothing else is', () => {
      const read = (page) => (page === 'TOOLS.md' ? `${pages[page]}\naltered\n` : pages[page]);
      assert.deepEqual(
        generator.findStale(pages, read).map((s) => s.page),
        ['TOOLS.md'],
      );
      const missing = (page) => (page === 'PLUGIN_MANIFEST.md' ? null : pages[page]);
      assert.deepEqual(
        generator.findStale(pages, missing).map((s) => `${s.page} ${s.problem}`),
        ['PLUGIN_MANIFEST.md is missing'],
      );
    });

    check('NEGATIVE CONTROL: the CLI exits non-zero on an altered copy of PLUGINS.md, naming only it', () => {
      assert.notEqual(negative.code, 0, 'the --check run on an altered copy exited 0');
      // The CLI names the page by the path it read, here the altered copy, not docs/reference/.
      const named = PAGE_NAMES.filter((page) =>
        negative.stderr.split('\n').some((line) => line.startsWith('STALE ') && line.includes(`/${page} `)),
      );
      assert.deepEqual(named, ['PLUGINS.md'], `stderr was:\n${negative.stderr.trim()}`);
      assert.ok(
        !negative.stderr.includes('STALE docs/reference/'),
        `the CLI named docs/reference/ although it checked the copy:\n${negative.stderr.trim()}`,
      );
    });

    const tools = committed['TOOLS.md'] ?? '';
    check('TOOLS.md has one heading per tool tools/list returned, and states that count', () => {
      assert.ok(facts.toolNames.length > 0, 'tools/list returned no tools');
      const headings = codeHeadings(tools, 3);
      assert.deepEqual([...headings].sort(), facts.toolNames, 'tool headings differ from the served tool names');
      assert.equal(new Set(headings).size, headings.length, 'a tool heading appears more than once');
      const stated = /It serves (\d+) tools/.exec(tools);
      assert.ok(stated, 'TOOLS.md no longer states how many tools the server serves');
      assert.equal(Number(stated[1]), facts.toolNames.length, 'the stated tool count is not the served count');
    });

    check(`TOOLS.md lists the hand-named tools: ${REQUIRED_TOOLS.join(', ')}`, () => {
      const headings = new Set(codeHeadings(tools, 3));
      assert.deepEqual(
        REQUIRED_TOOLS.filter((name) => !headings.has(name)),
        [],
      );
    });

    check('PLUGINS.md has one entry per plugins/src/ directory', () => {
      const directories = fs
        .readdirSync(PLUGINS_SRC, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      assert.ok(directories.length > 0, 'no plugin directories under plugins/src/');
      assert.deepEqual([...codeHeadings(committed['PLUGINS.md'] ?? '', 2)].sort(), directories);
    });

    check('PLUGIN_MANIFEST.md has a heading for every top-level schema property and every $defs entry', () => {
      const schema = JSON.parse(fs.readFileSync(SCHEMA, 'utf8'));
      const headings = new Set(codeHeadings(committed['PLUGIN_MANIFEST.md'] ?? '', 3));
      const wanted = [
        ...Object.keys(schema.properties ?? {}),
        ...Object.keys(schema.$defs ?? {}).map((name) => `$defs.${name}`),
      ];
      assert.ok(wanted.length > 0, 'the schema has no properties: the schema read is broken');
      assert.deepEqual(
        wanted.filter((name) => !headings.has(name)),
        [],
      );
    });

    check('PLUGIN_MANIFEST.md repeats no pattern from the dist object or a definition it refers to', () => {
      const schema = JSON.parse(fs.readFileSync(SCHEMA, 'utf8'));
      const patterns = distPatterns(schema);
      assert.ok(patterns.length > 0, 'found no pattern under dist: the schema walk is broken');
      const page = committed['PLUGIN_MANIFEST.md'] ?? '';
      assert.deepEqual(
        patterns.filter(({ pattern }) => page.includes(pattern)).map(({ pointer }) => pointer),
        [],
        'PLUGIN_MANIFEST.md repeats the pattern at these schema locations',
      );
    });

    check('every environment variable PLUGINS.md lists is named in docs/ENVIRONMENT_VARIABLES.md', () => {
      const listed = [...new Set(Object.values(facts.envByPlugin).flat())].sort();
      assert.ok(listed.length > 0, 'the generation reported no environment variables: the scan is broken');
      const plugins = committed['PLUGINS.md'] ?? '';
      const doc = fs.readFileSync(ENV_DOC, 'utf8');
      assert.deepEqual(
        listed.filter((name) => !plugins.includes(`\`${name}\``)),
        [],
        'variables the generation found that PLUGINS.md does not list',
      );
      assert.deepEqual(
        listed.filter((name) => !doc.includes(`\`${name}\``)),
        [],
        'variables PLUGINS.md lists that docs/ENVIRONMENT_VARIABLES.md never names',
      );
    });

    checkSourceScan(generator, tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    process.removeListener('exit', cleanup);
    for (const signal of CLEANUP_SIGNALS) process.removeListener(signal, onSignal);
  }

  if (failures > 0) {
    console.error(`FAIL test_generated_reference_fresh (${failures} check(s) failed)`);
    process.exit(1);
  }
  console.log(`PASS test_generated_reference_fresh (${PAGE_NAMES.length} pages current; ${summary})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
