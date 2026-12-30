#!/usr/bin/env node
'use strict';

/**
 * WRITES THE GENERATED REFERENCE UNDER docs/reference/: TOOLS.md, PLUGINS.md AND PLUGIN_MANIFEST.md.
 *
 * Usage:
 *   node scripts/gen-tool-reference.js            write the three pages
 *   node scripts/gen-tool-reference.js --check    regenerate in memory and exit 1, naming each page
 *                                                 that differs from the one on disk
 *   --reference-dir <dir>                         read (with --check) or write the pages in <dir>
 *                                                 instead of docs/reference/
 *
 * `npm run docs:reference` and `npm run docs:reference:check` build first and then run this.
 * testing/test_generated_reference_fresh.js runs the check in the merge bar.
 *
 * WHERE EACH FACT COMES FROM. Nothing about a plugin is written down in this file.
 *
 *   Tools and prompts     what the BUILT server serves. dist-ts/src/main.js is started as a child
 *                         in stdio mode and asked `initialize`, `tools/list`, `prompts/list`,
 *                         `resources/list` and `resources/templates/list` through the SDK's own
 *                         Client. Names, descriptions, annotations and input schemas are copied as
 *                         served. Every key a served tool, prompt or prompt argument carries must be
 *                         one this file renders (SERVED_KEYS); any other key, a served resource or
 *                         resource template, or a manifest that declares a resource stops the run,
 *                         so the pages cannot leave out part of the served surface unnoticed. The
 *                         child gets PATH, HOME, TRANSPORT_MODE=stdio and a fresh DATA_DIR and
 *                         PLUGINS_ROOT under the system temp directory, and nothing else from this
 *                         process, so a developer's MCPOD_SANDBOX_TIER, OPENAPI_BRIDGE_CONFIG or
 *                         any other variable cannot change the pages.
 *   Claim flags           `CLAIM_FLAG_NAMES` in src/discovery-claims/sink.ts, read from dist-ts: the
 *                         parameters the server adds to every plugin tool's input schema. TOOLS.md
 *                         describes them once and names them in each tool's list; each tool's JSON
 *                         schema still shows them as served.
 *   Tool ownership        each built-in manifest's `capabilities.tools` and `capabilities.prompts`.
 *                         A served tool that no manifest declares is a server tool only if the host
 *                         source under src/ names it; anything else, and any declared tool that is
 *                         not served, stops the run.
 *   Plugin name, version, plugins/src/<name>/mcp-plugin.json, one entry per directory.
 *   purpose, permissions
 *   Where it runs         the exported constants: `defaultRoutedPluginNames()` and
 *                         `dataDirBlockedPluginNames()` in src/plugins/plugin-tier.ts and
 *                         `SHARED_TIER_PLUGINS` in src/sandbox/grants.ts, read from dist-ts.
 *   External binaries     the TypeScript AST of plugins/src/<name>/src/: every call to a
 *                         child_process function, with its program argument followed back to the
 *                         string literals it can hold. child_process is reached through an import
 *                         declaration, or a require() or import() call that names the module as a
 *                         literal. A program that cannot be followed to a literal stops the run, and
 *                         so does any use of child_process other than a call the scan follows (a
 *                         function passed on as a value, a re-export, `import x = require()`), and
 *                         a plugin whose calls disagree with its manifest's `permissions.exec`. A
 *                         module name computed at run time is out of the scan's reach.
 *   Environment reads     the same AST: `process.env.NAME`, `process.env['NAME']`, a computed index
 *                         followed back to literals, and reads through a property that
 *                         `{ name: process.env }` hands the environment on under. A read whose name
 *                         cannot be followed to a literal is stated on the page as names computed
 *                         at run time.
 *   Credential store      `discoverPlugins('creds-crypto')` in plugins/scripts/sync-shared.js: the
 *                         plugins that carry the credential-store crypto module.
 *   Manifest fields       docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json, walked
 *                         in its own key order, $defs included. The `pattern` of a hash-bearing
 *                         field is not repeated on the page (PATTERNS_LEFT_TO_SCHEMA), and that
 *                         list fails closed: see checkWithheldPatterns().
 *
 * DETERMINISM. The pages are byte-identical across runs and working directories. Every list is
 * sorted by UTF-16 code unit, never by locale. Paths are resolved from this file, the child runs
 * with the repository as its working directory, and prettier formats each page with the
 * configuration it resolves for the page's path in the repository, wherever the page is written.
 * Nothing time- or machine-dependent is rendered, and a run stops if a page contains the
 * repository path, the temp directory it booted in, the home directory, the host name, the user
 * name as a path segment, or a 64-digit hexadecimal string (assertPortable()).
 *
 * REAPING THE CHILD. On POSIX it is spawned as the leader of its own process group, so one signal
 * reaches it and the sandbox child it starts. Shutdown is SIGTERM to the group, then SIGKILL after
 * a grace period; the same happens when the boot times out, when this process exits, and on
 * SIGINT, SIGTERM, SIGHUP or SIGQUIT to this process. The temp directory is removed afterwards.
 * SIGKILL to this process cannot be handled in-process: the group then outlives it and the temp
 * directory stays. Each temp directory records the pid of the run that made it and of the server
 * it started, and the next run removes any whose run is gone, after killing a server still
 * running from it (Linux only, where /proc confirms the process is that server).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const ENTRY = path.join(REPO, 'dist-ts', 'src', 'main.js');
const PLUGINS_SRC = path.join(REPO, 'plugins', 'src');
const HOST_SRC = path.join(REPO, 'src');
const SCHEMA_REL = 'docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json';
const REFERENCE_REL = 'docs/reference';
const SCRIPT_REL = 'scripts/gen-tool-reference.js';
const REGENERATE = 'npm run docs:reference';

/** The pages, by key, as paths relative to docs/reference/. */
const PAGES = Object.freeze({ tools: 'TOOLS.md', plugins: 'PLUGINS.md', manifest: 'PLUGIN_MANIFEST.md' });

const BOOT_TIMEOUT_MS = 120_000;
/** How long a declared tool may take to appear after the handshake before the run stops. */
const SETTLE_MS = 15_000;
const STOP_GRACE_MS = 10_000;
const POSIX = process.platform !== 'win32';
/** Signals after which this process stops the server and removes its temp directory. */
const CLEANUP_SIGNALS = POSIX ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
/** The temp directory of one run, under os.tmpdir(), and the files in it that name its processes. */
const SCRATCH_PREFIX = 'mcpod-reference-';
const OWNER_PID_FILE = 'owner.pid';
const SERVER_PID_FILE = 'server.pid';

/**
 * Every key a served tool, prompt or prompt argument may carry, and what the pages do with it:
 * 'rendered' keys are written out; 'uniform' keys must hold the same value on every tool, and that
 * one value is written out once. Any other key stops the run, so a new served field (outputSchema,
 * title, _meta) cannot reach clients while the pages leave it out.
 */
const SERVED_KEYS = Object.freeze({
  tool: {
    name: 'rendered',
    description: 'rendered',
    annotations: 'rendered',
    inputSchema: 'rendered',
    execution: 'uniform',
  },
  prompt: { name: 'rendered', description: 'rendered', arguments: 'rendered' },
  promptArgument: { name: 'rendered', description: 'rendered', required: 'rendered' },
});

/** child_process functions that run a program, and how to read the program from argument 0. */
const EXEC_FUNCTIONS = Object.freeze({
  spawn: 'program',
  spawnSync: 'program',
  execFile: 'program',
  execFileSync: 'program',
  exec: 'shell',
  execSync: 'shell',
  fork: 'node',
});
const CHILD_PROCESS_MODULES = new Set(['child_process', 'node:child_process']);

/**
 * Schema locations whose `pattern` PLUGIN_MANIFEST.md does not repeat; their rows point to the
 * schema file, which the page links. FAIL-CLOSED: checkWithheldPatterns() stops the run when an
 * entry no longer names a node with a string `pattern`, and when a hash-bearing node
 * (hashBearingPatterns()) has a `pattern` this list does not name; renderManifest() stops it when an
 * entry was never withheld while the page was rendered.
 */
const PATTERNS_LEFT_TO_SCHEMA = new Set(['/properties/dist/properties/hash', '/$defs/sha256']);
/** A property or definition name that marks a hash-bearing part of the manifest schema. */
const HASH_BEARING_NAME = /hash|sha\d|checksum|digest|integrit|signature/i;

class GenerationError extends Error {}

function fail(message) {
  throw new GenerationError(message);
}

/** Sorts by UTF-16 code unit, so the order never depends on the machine's locale. */
function byCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedUnique(values) {
  return [...new Set(values)].sort(byCodeUnit);
}

function rel(absolute) {
  return path.relative(REPO, absolute).split(path.sep).join('/');
}

/** "a", "a and b", "a, b and c". */
function listing(items) {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const isExecName = (name) => Object.prototype.hasOwnProperty.call(EXEC_FUNCTIONS, name);

// ---------------------------------------------------------------------------------------------
// Markdown helpers.
// ---------------------------------------------------------------------------------------------

/** Text that renders exactly as given: HTML-significant and Markdown-significant characters escaped. */
function text(value) {
  let out = String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]|~#$]/g, (c) => `\\${c}`)
    .replace(/\r\n|\r|\n/g, '<br>');
  out = out.replace(/^([+\-=])/, '\\$1').replace(/^(\d+)([.)])/, '$1\\$2');
  return out;
}

/** A code span holding `value` literally. In a table cell a pipe is escaped, as GFM requires. */
function code(value, { cell = false } = {}) {
  let s = String(value).replace(/\r\n|\r|\n/g, ' ');
  if (s === '') return '(empty)';
  const longest = Math.max(0, ...(s.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = s.startsWith('`') || s.endsWith('`') || (s.startsWith(' ') && s.endsWith(' ')) ? ' ' : '';
  // Only the pipe is escaped, never the backslash. Inside a table, GFM treats \| as the one escape
  // and leaves a code span's other backslashes literal, so escaping them too would print every
  // backslash twice. Checked against cmark-gfm and markdown-it for values such as a\|b and C:\dir.
  if (cell) s = s.replace(/\|/g, '\\|');
  return `${fence}${pad}${s}${pad}${fence}`;
}

/** github-slugger's slug, as testing/test_doc_links_resolve.js computes it. */
function slug(plain) {
  return plain
    .toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/** Heading anchors for one page, de-duplicated the way GitHub does it. */
function anchors() {
  const seen = Object.create(null);
  return (plain) => {
    const base = slug(plain);
    let result = base;
    while (Object.prototype.hasOwnProperty.call(seen, result)) {
      seen[base] += 1;
      result = `${base}-${seen[base]}`;
    }
    seen[result] = 0;
    return result;
  };
}

function table(header, rows) {
  const line = (cells) => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

function generatedNotice() {
  return (
    `Generated by [\`${SCRIPT_REL}\`](../../${SCRIPT_REL}) from the code and manifests in this ` +
    `repository; do not edit this page by hand. Regenerate it with \`${REGENERATE}\`.`
  );
}

// ---------------------------------------------------------------------------------------------
// The repository: plugin manifests, tier constants, and the credential-store vendors.
// ---------------------------------------------------------------------------------------------

function readPlugins() {
  if (!fs.existsSync(PLUGINS_SRC)) fail(`${rel(PLUGINS_SRC)} does not exist`);
  const names = fs
    .readdirSync(PLUGINS_SRC, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(byCodeUnit);
  if (names.length === 0) fail(`no plugin directories under ${rel(PLUGINS_SRC)}`);
  return names.map((dir) => {
    const manifestPath = path.join(PLUGINS_SRC, dir, 'mcp-plugin.json');
    if (!fs.existsSync(manifestPath)) fail(`${rel(manifestPath)} does not exist`);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (manifest.name !== dir) fail(`${rel(manifestPath)} names the plugin ${manifest.name}, not ${dir}`);
    const entry = path.join(PLUGINS_SRC, dir, String(manifest.entry ?? ''));
    if (!manifest.entry || !fs.existsSync(entry)) {
      fail(`${rel(entry)} is missing: build the plugins first with \`npm run build\``);
    }
    return {
      name: dir,
      manifest,
      declaredTools: [...(manifest.capabilities?.tools ?? [])],
      declaredPrompts: [...(manifest.capabilities?.prompts ?? [])],
    };
  });
}

function readTierFacts(pluginNames) {
  const tierModule = path.join(REPO, 'dist-ts', 'src', 'plugins', 'plugin-tier.js');
  const grantsModule = path.join(REPO, 'dist-ts', 'src', 'sandbox', 'grants.js');
  for (const file of [tierModule, grantsModule]) {
    if (!fs.existsSync(file)) fail(`${rel(file)} is missing: build first with \`npm run build\``);
  }
  const tier = require(tierModule);
  const grants = require(grantsModule);
  const facts = {
    defaultRouted: [...tier.defaultRoutedPluginNames()],
    refused: [...tier.dataDirBlockedPluginNames()],
    sharedTier: [...grants.SHARED_TIER_PLUGINS],
  };
  for (const [label, names] of Object.entries(facts)) {
    if (!Array.isArray(names)) fail(`the tier constant behind ${label} is not a list`);
    const unknown = names.filter((name) => !pluginNames.includes(name));
    if (unknown.length > 0) fail(`the tier constant behind ${label} names plugins with no directory: ${unknown}`);
  }
  if (facts.defaultRouted.length === 0) fail('defaultRoutedPluginNames() returned nothing');
  return facts;
}

/** 'sandbox' (routed by default), 'routable' (host by default, can be routed) or 'host'. */
function tierOf(name, facts) {
  if (facts.defaultRouted.includes(name)) return 'sandbox';
  if (facts.sharedTier.includes(name) && !facts.refused.includes(name)) return 'routable';
  return 'host';
}

const TIER_LABEL = { sandbox: 'sandbox child', routable: 'host process, routable', host: 'host process' };
const TIER_SENTENCE = {
  sandbox: 'the sandbox child process, by default',
  routable: 'the host process by default; `MCPOD_SANDBOX_TIER` can route it to the sandbox child',
  host: 'the host process; it cannot be routed to the sandbox child',
};

function readCredentialStoreUsers() {
  const { discoverPlugins } = require(path.join(REPO, 'plugins', 'scripts', 'sync-shared.js'));
  return discoverPlugins('creds-crypto');
}

/** The parameters the server adds to every plugin tool's input schema, from the build. */
function readClaimFlagNames() {
  const sinkModule = path.join(REPO, 'dist-ts', 'src', 'discovery-claims', 'sink.js');
  if (!fs.existsSync(sinkModule)) fail(`${rel(sinkModule)} is missing: build first with \`npm run build\``);
  const names = require(sinkModule).CLAIM_FLAG_NAMES;
  if (!Array.isArray(names) || names.length === 0) fail(`CLAIM_FLAG_NAMES in ${rel(sinkModule)} is not a list`);
  // TOOLS.md says what `dry_run` does not do; a rename has to revisit that sentence.
  if (!names.includes('dry_run')) fail(`CLAIM_FLAG_NAMES no longer includes dry_run; update renderTools()`);
  return [...names];
}

// ---------------------------------------------------------------------------------------------
// Source scan: external binaries and environment reads, from the TypeScript AST.
// ---------------------------------------------------------------------------------------------

function tsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => byCodeUnit(a.name, b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'dist') tsFiles(full, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * A scanner over one plugin's source files. `strings(node)` follows an expression back to the
 * string literals it can hold: through variables, destructuring, conditionals, `||` and `??`,
 * array and object literals, the return values of local functions, the arguments at every call
 * site of a parameter's function, for-of loops, and imports between the plugin's own files.
 * Whatever it cannot follow is reported, never guessed.
 */
function createScanner(files) {
  const ts = require('typescript');
  const sources = new Map();
  for (const file of files) {
    const textOf = fs.readFileSync(file, 'utf8');
    sources.set(file, ts.createSourceFile(file, textOf, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  }

  const unwrap = (node) => {
    while (
      node &&
      (ts.isParenthesizedExpression(node) ||
        ts.isAsExpression(node) ||
        ts.isNonNullExpression(node) ||
        ts.isTypeAssertionExpression(node) ||
        ts.isAwaitExpression(node) ||
        (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node)))
    ) {
      node = node.expression;
    }
    return node;
  };

  const where = (node) => {
    const sf = node.getSourceFile();
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return `${rel(sf.fileName)}:${line + 1} \`${node.getText(sf).slice(0, 80)}\``;
  };

  /** The access path from a binding pattern's initializer to `name`, or null. */
  function bindingPath(nameNode, name) {
    if (ts.isIdentifier(nameNode)) return nameNode.text === name ? [] : null;
    if (ts.isArrayBindingPattern(nameNode)) {
      for (let i = 0; i < nameNode.elements.length; i += 1) {
        const element = nameNode.elements[i];
        if (ts.isOmittedExpression(element)) continue;
        const inner = bindingPath(element.name, name);
        if (inner) return element.dotDotDotToken ? [{ unresolvable: 'rest element' }] : [{ index: i }, ...inner];
      }
      return null;
    }
    if (ts.isObjectBindingPattern(nameNode)) {
      for (const element of nameNode.elements) {
        const inner = bindingPath(element.name, name);
        if (!inner) continue;
        if (element.dotDotDotToken) return [{ unresolvable: 'rest element' }];
        const key = element.propertyName ?? element.name;
        if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) return [{ unresolvable: 'computed key' }];
        return [{ prop: key.text }, ...inner];
      }
    }
    return null;
  }

  const statementsOf = (node) =>
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node)
      ? node.statements
      : null;

  /** The nearest lexical declaration of an identifier. */
  function declarationOf(identifier) {
    const name = identifier.text;
    for (let node = identifier.parent; node; node = node.parent) {
      if (ts.isFunctionLike(node)) {
        for (let i = 0; i < node.parameters.length; i += 1) {
          const parameter = node.parameters[i];
          const found = bindingPath(parameter.name, name);
          if (found) return { kind: 'parameter', fn: node, index: i, parameter, path: found };
        }
        if (ts.isFunctionExpression(node) && node.name?.text === name) return { kind: 'function', fn: node };
      }
      if (
        (ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isForStatement(node)) &&
        node.initializer &&
        ts.isVariableDeclarationList(node.initializer)
      ) {
        for (const declaration of node.initializer.declarations) {
          const found = bindingPath(declaration.name, name);
          if (found) {
            return ts.isForOfStatement(node)
              ? { kind: 'for-of', loop: node, path: found }
              : { kind: 'variable', declaration, path: found };
          }
        }
      }
      if (ts.isCatchClause(node) && node.variableDeclaration) {
        if (bindingPath(node.variableDeclaration.name, name)) return { kind: 'unresolvable', why: 'a caught error' };
      }
      const statements = statementsOf(node);
      if (!statements) continue;
      for (const statement of statements) {
        if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            const found = bindingPath(declaration.name, name);
            if (found) return { kind: 'variable', declaration, path: found };
          }
        } else if (
          (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
          statement.name?.text === name
        ) {
          return ts.isFunctionDeclaration(statement) ? { kind: 'function', fn: statement } : { kind: 'class' };
        } else if (ts.isImportDeclaration(statement) && statement.importClause) {
          const clause = statement.importClause;
          const module = statement.moduleSpecifier.text;
          if (clause.name?.text === name)
            return { kind: 'import', module, imported: 'default', namespace: true, from: statement };
          const bindings = clause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings) && bindings.name.text === name) {
            return { kind: 'import', module, imported: '*', namespace: true, from: statement };
          }
          if (bindings && ts.isNamedImports(bindings)) {
            for (const element of bindings.elements) {
              if (element.name.text === name) {
                if (element.isTypeOnly || clause.isTypeOnly) return { kind: 'unresolvable', why: 'a type-only import' };
                return {
                  kind: 'import',
                  module,
                  imported: (element.propertyName ?? element.name).text,
                  namespace: false,
                  from: statement,
                };
              }
            }
          }
        }
      }
    }
    return null;
  }

  /** The source file a relative import names, among this plugin's files, or null. */
  function importedFile(fromFile, module) {
    if (!module.startsWith('.')) return null;
    const base = path.resolve(path.dirname(fromFile), module);
    for (const candidate of [base, `${base}.ts`, path.join(base, 'index.ts'), base.replace(/\.js$/, '.ts')]) {
      if (sources.has(candidate)) return sources.get(candidate);
    }
    return null;
  }

  /** A top-level declaration exported under `name` from a source file. */
  function exported(sourceFile, name) {
    for (const statement of sourceFile.statements) {
      const isExported = statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (!isExported) continue;
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === name)
        return { kind: 'function', fn: statement };
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const found = bindingPath(declaration.name, name);
          if (found) return { kind: 'variable', declaration, path: found };
        }
      }
    }
    return null;
  }

  /** What a function is called, for finding its call sites. */
  function functionName(fn) {
    if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name && ts.isIdentifier(fn.name)) {
      return fn.name.text;
    }
    const parent = fn.parent;
    if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
    if (parent && ts.isPropertyAssignment(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
    return null;
  }

  /** Is `callee` a reference to `fn`, in its own file or through an import of it? */
  function refersTo(callee, fn) {
    const target = resolveFunction(callee);
    return target === fn;
  }

  function resolveFunction(expression) {
    const node = unwrap(expression);
    if (!node) return null;
    if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node;
    if (ts.isIdentifier(node)) {
      const declaration = declarationOf(node);
      if (!declaration) return null;
      if (declaration.kind === 'function') return declaration.fn;
      if (declaration.kind === 'variable' && declaration.path.length === 0 && declaration.declaration.initializer) {
        return resolveFunction(declaration.declaration.initializer);
      }
      if (declaration.kind === 'import' && !declaration.namespace) {
        const target = importedFile(node.getSourceFile().fileName, declaration.module);
        const found = target && exported(target, declaration.imported);
        if (found?.kind === 'function') return found.fn;
        if (found?.kind === 'variable' && found.path.length === 0 && found.declaration.initializer) {
          return resolveFunction(found.declaration.initializer);
        }
      }
    }
    return null;
  }

  /**
   * Every call of `fn` in the plugin's source. A plain function is matched through its binding; an
   * object member (`executors.run`) by its property name, since it is called through the object.
   */
  function callSites(fn) {
    const name = functionName(fn);
    if (!name) return [];
    const member = ts.isMethodDeclaration(fn) || (fn.parent && ts.isPropertyAssignment(fn.parent));
    const calls = [];
    for (const sourceFile of sources.values()) {
      const visit = (node) => {
        if (ts.isCallExpression(node)) {
          const callee = unwrap(node.expression);
          if (ts.isIdentifier(callee) && callee.text === name && refersTo(callee, fn)) calls.push(node);
          else if (member && ts.isPropertyAccessExpression(callee) && callee.name.text === name) calls.push(node);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    return calls;
  }

  /** The expressions a function can return, not counting nested functions. */
  function returnedExpressions(fn) {
    if (!fn.body) return [];
    if (!ts.isBlock(fn.body)) return [fn.body];
    const found = [];
    const visit = (node) => {
      if (node !== fn && ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(fn.body, visit);
    return found;
  }

  /** Follow `expression`, then `access`, to string literals. */
  function strings(expression, access = []) {
    const result = { values: new Set(), unresolved: [] };
    const seen = new Set();
    const walk = (expr, accessPath, depth) => {
      const node = unwrap(expr);
      if (!node) {
        result.unresolved.push('an empty expression');
        return;
      }
      const key = `${node.getSourceFile().fileName}:${node.pos}:${node.end}:${JSON.stringify(accessPath)}`;
      if (seen.has(key)) return;
      seen.add(key);
      if (depth > 64) {
        result.unresolved.push(where(node));
        return;
      }
      const [step, ...rest] = accessPath;
      if (step?.unresolvable) {
        result.unresolved.push(`${where(node)} (${step.unresolvable})`);
        return;
      }
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (accessPath.length === 0) result.values.add(node.text);
        else result.unresolved.push(where(node));
        return;
      }
      if (ts.isConditionalExpression(node)) {
        walk(node.whenTrue, accessPath, depth + 1);
        walk(node.whenFalse, accessPath, depth + 1);
        return;
      }
      if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
      ) {
        walk(node.left, accessPath, depth + 1);
        walk(node.right, accessPath, depth + 1);
        return;
      }
      if (ts.isArrayLiteralExpression(node) && step && 'index' in step) {
        const elements = node.elements;
        if (step.index === '*') {
          for (const element of elements) {
            if (ts.isSpreadElement(element)) walk(element.expression, [{ index: '*' }, ...rest], depth + 1);
            else walk(element, rest, depth + 1);
          }
          return;
        }
        if (elements.slice(0, step.index + 1).some((element) => ts.isSpreadElement(element)) || !elements[step.index]) {
          result.unresolved.push(where(node));
          return;
        }
        walk(elements[step.index], rest, depth + 1);
        return;
      }
      if (ts.isObjectLiteralExpression(node) && step && 'prop' in step) {
        for (const property of node.properties) {
          if (ts.isSpreadAssignment(property)) {
            result.unresolved.push(where(property));
            continue;
          }
          const propertyName =
            property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
              ? property.name.text
              : null;
          if (propertyName !== step.prop) continue;
          if (ts.isPropertyAssignment(property)) walk(property.initializer, rest, depth + 1);
          else if (ts.isShorthandPropertyAssignment(property)) walk(property.name, rest, depth + 1);
          else result.unresolved.push(where(property));
          return;
        }
        result.unresolved.push(where(node));
        return;
      }
      if (ts.isPropertyAccessExpression(node)) {
        walk(node.expression, [{ prop: node.name.text }, ...accessPath], depth + 1);
        return;
      }
      if (ts.isElementAccessExpression(node)) {
        const argument = unwrap(node.argumentExpression);
        if (argument && ts.isNumericLiteral(argument))
          walk(node.expression, [{ index: Number(argument.text) }, ...accessPath], depth + 1);
        else if (argument && ts.isStringLiteral(argument))
          walk(node.expression, [{ prop: argument.text }, ...accessPath], depth + 1);
        else result.unresolved.push(where(node));
        return;
      }
      if (ts.isCallExpression(node)) {
        const fn = resolveFunction(node.expression);
        const returned = fn ? returnedExpressions(fn) : [];
        if (returned.length === 0) {
          result.unresolved.push(where(node));
          return;
        }
        for (const expressionReturned of returned) walk(expressionReturned, accessPath, depth + 1);
        return;
      }
      if (ts.isIdentifier(node)) {
        const declaration = declarationOf(node);
        if (
          !declaration ||
          declaration.kind === 'unresolvable' ||
          declaration.kind === 'function' ||
          declaration.kind === 'class'
        ) {
          result.unresolved.push(`${where(node)}${declaration?.why ? ` (${declaration.why})` : ''}`);
          return;
        }
        if (declaration.kind === 'variable') {
          if (!declaration.declaration.initializer) {
            result.unresolved.push(where(node));
            return;
          }
          walk(declaration.declaration.initializer, [...declaration.path, ...accessPath], depth + 1);
          return;
        }
        if (declaration.kind === 'for-of') {
          walk(declaration.loop.expression, [{ index: '*' }, ...declaration.path, ...accessPath], depth + 1);
          return;
        }
        if (declaration.kind === 'parameter') {
          if (declaration.parameter.dotDotDotToken) {
            result.unresolved.push(`${where(node)} (a rest parameter)`);
            return;
          }
          const calls = callSites(declaration.fn);
          if (calls.length === 0) {
            result.unresolved.push(`${where(node)} (a parameter of a function with no call site in the plugin)`);
            return;
          }
          for (const call of calls) {
            const argument = call.arguments[declaration.index];
            if (argument && !ts.isSpreadElement(argument)) {
              walk(argument, [...declaration.path, ...accessPath], depth + 1);
            } else if (!argument && declaration.parameter.initializer) {
              walk(declaration.parameter.initializer, [...declaration.path, ...accessPath], depth + 1);
            } else {
              result.unresolved.push(where(call));
            }
          }
          return;
        }
        if (declaration.kind === 'import') {
          const target = importedFile(node.getSourceFile().fileName, declaration.module);
          const found = target && !declaration.namespace ? exported(target, declaration.imported) : null;
          if (found?.kind === 'variable' && found.declaration.initializer) {
            walk(found.declaration.initializer, [...found.path, ...accessPath], depth + 1);
          } else {
            result.unresolved.push(where(node));
          }
          return;
        }
      }
      result.unresolved.push(where(node));
    };
    walk(expression, access, 0);
    return result;
  }

  /** The child_process function an expression refers to, or null. */
  function execFunction(expression) {
    const node = unwrap(expression);
    if (!node) return null;
    if (ts.isIdentifier(node)) {
      const declaration = declarationOf(node);
      if (!declaration) return null;
      if (declaration.kind === 'import' && CHILD_PROCESS_MODULES.has(declaration.module) && !declaration.namespace) {
        return isExecName(declaration.imported) ? declaration.imported : null;
      }
      const binding = childProcessBinding(declaration);
      if (binding) return binding.imported && isExecName(binding.imported) ? binding.imported : null;
      if (declaration.kind === 'variable' && declaration.path.length === 0 && declaration.declaration.initializer) {
        return execFunction(declaration.declaration.initializer);
      }
      return null;
    }
    if (ts.isCallExpression(node) && isPromisify(node.expression) && node.arguments.length === 1) {
      return execFunction(node.arguments[0]);
    }
    if (ts.isPropertyAccessExpression(node) && isChildProcessNamespace(node.expression)) {
      return isExecName(node.name.text) ? node.name.text : null;
    }
    return null;
  }

  function isPromisify(expression) {
    const node = unwrap(expression);
    return (
      (ts.isIdentifier(node) && node.text === 'promisify') ||
      (ts.isPropertyAccessExpression(node) && node.name.text === 'promisify')
    );
  }

  /** A require() or import() call that names child_process as a literal (`await` unwrapped). */
  function isChildProcessSource(expression) {
    const node = unwrap(expression);
    if (!node || !ts.isCallExpression(node) || node.arguments.length === 0) return false;
    const callee = node.expression;
    const loads = (ts.isIdentifier(callee) && callee.text === 'require') || callee.kind === ts.SyntaxKind.ImportKeyword;
    const specifier = node.arguments[0];
    return (
      loads &&
      (ts.isStringLiteral(specifier) || ts.isNoSubstitutionTemplateLiteral(specifier)) &&
      CHILD_PROCESS_MODULES.has(specifier.text)
    );
  }

  /**
   * What a variable bound from a child_process require() or import() holds, or null when its
   * initializer is not one: { namespace: true } for the module object (`const cp = ...`,
   * `const { default: cp } = ...`), { imported } for one member (`const { spawn } = ...`), and
   * { unfollowable: true } for any other binding pattern.
   */
  function childProcessBinding(declaration) {
    if (declaration?.kind !== 'variable' || !isChildProcessSource(declaration.declaration.initializer)) return null;
    let steps = declaration.path;
    if (steps[0] && 'prop' in steps[0] && steps[0].prop === 'default') steps = steps.slice(1);
    if (steps.length === 0) return { namespace: true };
    if (steps.length === 1 && 'prop' in steps[0]) return { imported: steps[0].prop };
    return { unfollowable: true };
  }

  function isChildProcessNamespace(expression) {
    const node = unwrap(expression);
    if (isChildProcessSource(node)) return true;
    if (!ts.isIdentifier(node)) return false;
    const declaration = declarationOf(node);
    if (!declaration) return false;
    if (declaration.kind === 'import') return declaration.namespace && CHILD_PROCESS_MODULES.has(declaration.module);
    const binding = childProcessBinding(declaration);
    if (binding) return binding.namespace === true;
    if (declaration.kind === 'variable' && declaration.path.length === 0 && declaration.declaration.initializer) {
      return isChildProcessNamespace(declaration.declaration.initializer);
    }
    return false;
  }

  /** The outermost node of `node` wrapped in parentheses, `as`, `!`, `satisfies` or a type assertion. */
  function outermost(node) {
    while (
      node.parent &&
      (ts.isParenthesizedExpression(node.parent) ||
        ts.isAsExpression(node.parent) ||
        ts.isNonNullExpression(node.parent) ||
        ts.isTypeAssertionExpression(node.parent) ||
        ts.isAwaitExpression(node.parent) ||
        (ts.isSatisfiesExpression && ts.isSatisfiesExpression(node.parent)))
    ) {
      node = node.parent;
    }
    return node;
  }

  /** The local names a binding pattern declares. */
  function boundNames(nameNode, out = []) {
    if (ts.isIdentifier(nameNode)) out.push(nameNode.text);
    else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
      for (const element of nameNode.elements) if (!ts.isOmittedExpression(element)) boundNames(element.name, out);
    }
    return out;
  }

  const isProcessEnv = (node) =>
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'env' &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'process';

  /** Every external program the plugin's source runs, and every environment variable it reads. */
  function scan() {
    const programs = new Set();
    const envNames = new Set();
    const execCalls = [];
    const programProblems = [];
    let envComputed = false;
    const envAliases = new Set();
    const readIndex = (argument) => {
      const found = strings(argument);
      for (const value of found.values) envNames.add(value);
      if (found.unresolved.length > 0) envComputed = true;
    };
    // Every way in to child_process, gathered while walking, and checked after it.
    const childProcessReferences = [];
    const childProcessSources = [];
    const childProcessNames = new Set();
    const undeclaredReferences = [];
    const promisifiedReferences = [];
    const loose = [];
    for (const sourceFile of sources.values()) {
      const visit = (node) => {
        if (ts.isCallExpression(node) && isChildProcessSource(node)) {
          childProcessSources.push(node);
          const parent = outermost(node).parent;
          if (ts.isVariableDeclaration(parent)) boundNames(parent.name).forEach((name) => childProcessNames.add(name));
        }
        if (ts.isImportDeclaration(node) && CHILD_PROCESS_MODULES.has(node.moduleSpecifier.text)) {
          const clause = node.importClause;
          if (clause?.name) childProcessNames.add(clause.name.text);
          const bindings = clause?.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) childProcessNames.add(bindings.name.text);
          if (bindings && ts.isNamedImports(bindings))
            bindings.elements.forEach((e) => childProcessNames.add(e.name.text));
        }
        if (
          ts.isImportEqualsDeclaration(node) &&
          ts.isExternalModuleReference(node.moduleReference) &&
          ts.isStringLiteral(node.moduleReference.expression) &&
          CHILD_PROCESS_MODULES.has(node.moduleReference.expression.text)
        ) {
          loose.push(`${where(node)} (an import = require() of child_process)`);
        }
        if (
          ts.isExportDeclaration(node) &&
          node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier) &&
          CHILD_PROCESS_MODULES.has(node.moduleSpecifier.text)
        ) {
          loose.push(`${where(node)} (a re-export of child_process)`);
        }
        if (ts.isCallExpression(node)) {
          const fn = execFunction(node.expression);
          if (fn) {
            execCalls.push(node);
            const how = EXEC_FUNCTIONS[fn];
            if (how === 'node') {
              programs.add('node');
            } else if (node.arguments.length === 0) {
              programProblems.push(where(node));
            } else {
              const found = strings(node.arguments[0]);
              for (const value of found.values) {
                const program = how === 'shell' ? value.trim().split(/\s+/)[0] : value;
                if (program) programs.add(program);
                else programProblems.push(where(node));
              }
              programProblems.push(...found.unresolved);
            }
          }
        }
        if (ts.isIdentifier(node) && isReference(node)) {
          const declaration = declarationOf(node);
          if (declaration?.kind === 'import' && CHILD_PROCESS_MODULES.has(declaration.module)) {
            const binding = declaration.namespace ? { namespace: true } : { imported: declaration.imported };
            childProcessReferences.push({ node, binding });
          } else if (childProcessBinding(declaration)) {
            childProcessReferences.push({ node, binding: childProcessBinding(declaration) });
          } else if (!declaration) {
            undeclaredReferences.push(node);
          } else if (
            declaration.kind === 'variable' &&
            declaration.path.length === 0 &&
            declaration.declaration.initializer &&
            ts.isCallExpression(unwrap(declaration.declaration.initializer)) &&
            isPromisify(unwrap(declaration.declaration.initializer).expression)
          ) {
            const fn = execFunction(declaration.declaration.initializer);
            if (fn) promisifiedReferences.push({ node, binding: { imported: fn } });
          }
        }
        if (isProcessEnv(node)) {
          const parent = node.parent;
          if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
            envNames.add(parent.name.text);
          } else if (ts.isElementAccessExpression(parent) && parent.expression === node) {
            readIndex(parent.argumentExpression);
          } else if (ts.isPropertyAssignment(parent) && parent.initializer === node && ts.isIdentifier(parent.name)) {
            envAliases.add(parent.name.text);
          } else {
            envComputed = true;
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    // `{ env: process.env }` hands the environment on under a property name; reads through that
    // property (`probes.env.NAME`, `probes.env[KEY]`) are followed by the property's name.
    if (envAliases.size > 0) {
      for (const sourceFile of sources.values()) {
        const visit = (node) => {
          if (ts.isPropertyAccessExpression(node) && envAliases.has(node.name.text) && !isProcessEnv(node)) {
            const parent = node.parent;
            if (ts.isPropertyAccessExpression(parent) && parent.expression === node) envNames.add(parent.name.text);
            else if (ts.isElementAccessExpression(parent) && parent.expression === node)
              readIndex(parent.argumentExpression);
            else envComputed = true;
          }
          ts.forEachChild(node, visit);
        };
        visit(sourceFile);
      }
    }
    // Every way in to child_process must end in a call this scan followed. A child_process
    // function used any other way (passed on as a value, stored in an object, re-exported) would
    // run a program the scan does not see, so each such use stops the run.
    //
    // A function is followed when it is called, or handed to a promisify() that is itself called
    // or bound to a variable, whose references are then held to the same rule.
    const followed = (expression) => {
      const outer = outermost(expression);
      const parent = outer.parent;
      if (ts.isCallExpression(parent) && parent.expression === outer) return true;
      if (ts.isCallExpression(parent) && isPromisify(parent.expression) && parent.arguments.includes(outer)) {
        const promisified = outermost(parent);
        const user = promisified.parent;
        return (
          (ts.isCallExpression(user) && user.expression === promisified) ||
          (ts.isVariableDeclaration(user) && user.initializer === promisified && ts.isIdentifier(user.name))
        );
      }
      return false;
    };
    // A use of the module object: only `ns.member`, where an exec member is followed. `ns.default`
    // is the module object again, so it is not followed.
    const namespaceUseIsFollowed = (node) => {
      const parent = outermost(node).parent;
      if (!ts.isPropertyAccessExpression(parent) || parent.expression !== outermost(node)) return false;
      if (parent.name.text === 'default') return false;
      return !isExecName(parent.name.text) || followed(parent);
    };
    const notFollowed = (node, what) => `${where(node)} (${what} that is not a call this scan follows)`;
    const unaccounted = [...loose];
    for (const { node, binding } of [...childProcessReferences, ...promisifiedReferences]) {
      const ok = binding.unfollowable
        ? false
        : binding.namespace
          ? namespaceUseIsFollowed(node)
          : !isExecName(binding.imported) || followed(node);
      if (!ok) unaccounted.push(notFollowed(node, 'a child_process reference'));
    }
    // A require() or import() of child_process is bound to a variable (whose references are checked
    // above) or used in place as the module object.
    for (const source of childProcessSources) {
      const outer = outermost(source);
      if (ts.isVariableDeclaration(outer.parent) && outer.parent.initializer === outer) continue;
      if (!namespaceUseIsFollowed(source))
        unaccounted.push(notFollowed(source, 'a require() or import() of child_process'));
    }
    // A name a child_process binding declares, used where the scan cannot find its declaration
    // (a `var` hoisted out of a block), is not followed either.
    for (const node of undeclaredReferences) {
      if (childProcessNames.has(node.text)) unaccounted.push(notFollowed(node, 'a child_process name'));
    }
    return {
      programs: sortedUnique(programs),
      programProblems: [...programProblems, ...unaccounted],
      execCallCount: execCalls.length,
      envNames: sortedUnique(envNames),
      envComputed,
    };
  }

  /** An identifier in a value position (not a declaration name, property name or import specifier). */
  function isReference(node) {
    const parent = node.parent;
    if (!parent) return false;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
    if (
      (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) &&
      parent.name === node
    ) {
      return false;
    }
    if (ts.isVariableDeclaration(parent) && parent.name === node) return false;
    if (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) return false;
    if (ts.isParameter(parent) && parent.name === node) return false;
    if ((ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent)) && parent.name === node) return false;
    if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return false;
    if (ts.isTypeReferenceNode(parent) || ts.isQualifiedName(parent)) return false;
    return true;
  }

  return { scan };
}

function scanPlugin(name) {
  const files = tsFiles(path.join(PLUGINS_SRC, name, 'src'));
  if (files.length === 0) fail(`plugins/src/${name}/src has no TypeScript source to scan`);
  return createScanner(files).scan();
}

/** Host source under src/, for confirming that a tool no manifest declares is the server's own. */
function hostSourceText() {
  return tsFiles(HOST_SRC)
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
}

// ---------------------------------------------------------------------------------------------
// The served surface: boot the built server over stdio and ask it.
// ---------------------------------------------------------------------------------------------

function childEnvironment(scratch) {
  const env = {
    PATH: process.env.PATH ?? '',
    TRANSPORT_MODE: 'stdio',
    DATA_DIR: path.join(scratch, 'data'),
    PLUGINS_ROOT: path.join(scratch, 'plugins'),
  };
  if (process.env.HOME !== undefined) env.HOME = process.env.HOME;
  return env;
}

/** A transport for the SDK Client over a child this file spawned and owns. */
function childTransport(child) {
  const { ReadBuffer, serializeMessage } = require('@modelcontextprotocol/sdk/shared/stdio.js');
  const buffer = new ReadBuffer();
  const transport = {
    stdoutProblems: [],
    async start() {
      child.stdout.on('data', (chunk) => {
        buffer.append(chunk);
        for (;;) {
          let message;
          try {
            message = buffer.readMessage();
          } catch (error) {
            transport.stdoutProblems.push(error.message);
            continue;
          }
          if (message === null) break;
          transport.onmessage?.(message);
        }
      });
      child.on('close', () => transport.onclose?.());
      child.on('error', (error) => transport.onerror?.(error));
    },
    async send(message) {
      if (!child.stdin.writable) throw new Error('the server process has closed its stdin');
      child.stdin.write(serializeMessage(message));
    },
    async close() {},
  };
  return transport;
}

function signalGroup(child, signal) {
  try {
    if (POSIX) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {}
}

async function stopChild(child) {
  const exited = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('close', resolve);
  });
  const within = (ms) => Promise.race([exited.then(() => true), new Promise((r) => setTimeout(r, ms, false).unref())]);
  if (child.exitCode === null && child.signalCode === null) {
    signalGroup(child, 'SIGTERM');
    if (!(await within(STOP_GRACE_MS))) {
      signalGroup(child, 'SIGKILL');
      await within(5_000);
    }
  }
  // The leader is gone; reap anything left in its group (the sandbox child).
  signalGroup(child, 'SIGKILL');
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy();
}

function readPid(file) {
  try {
    const pid = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** Whether a process exists. Only ESRCH means it does not; EPERM means it exists as another user. */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

/**
 * Remove the temp directory of every earlier run whose process is gone: one that was SIGKILLed, or
 * died some other way its handlers could not see. A directory without an owner pid (being created,
 * or not this file's) and one owned by another user are left alone. On Linux a server still running
 * from such a directory is killed first, with its process group; /proc confirms that the pid is a
 * process whose DATA_DIR is that directory, so a reused pid is never signalled.
 */
function sweepAbandonedScratch() {
  let entries;
  try {
    entries = fs.readdirSync(os.tmpdir(), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(SCRATCH_PREFIX)) continue;
    const dir = path.join(os.tmpdir(), entry.name);
    try {
      if (POSIX && fs.statSync(dir).uid !== process.getuid()) continue;
      const owner = readPid(path.join(dir, OWNER_PID_FILE));
      if (owner === null || owner === process.pid || isAlive(owner)) continue;
      const server = readPid(path.join(dir, SERVER_PID_FILE));
      if (server !== null && process.platform === 'linux') {
        let environ = '';
        try {
          environ = fs.readFileSync(`/proc/${server}/environ`, 'utf8');
        } catch {}
        if (environ.split('\0').includes(`DATA_DIR=${path.join(dir, 'data')}`)) {
          try {
            process.kill(-server, 'SIGKILL');
          } catch {}
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

async function collectServed(declaredTools) {
  if (!fs.existsSync(ENTRY)) fail(`${rel(ENTRY)} is missing: build first with \`npm run build\``);
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');

  sweepAbandonedScratch();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), SCRATCH_PREFIX));
  fs.writeFileSync(path.join(scratch, OWNER_PID_FILE), String(process.pid));
  fs.mkdirSync(path.join(scratch, 'data'));
  const child = spawn(process.execPath, [ENTRY], {
    cwd: REPO,
    env: childEnvironment(scratch),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: POSIX,
    windowsHide: true,
  });
  if (child.pid !== undefined) fs.writeFileSync(path.join(scratch, SERVER_PID_FILE), String(child.pid));
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-16_384);
  });
  const killOnExit = () => signalGroup(child, 'SIGKILL');
  const onSignal = (signal) => {
    signalGroup(child, 'SIGKILL');
    fs.rmSync(scratch, { recursive: true, force: true });
    process.exit(128 + (os.constants.signals[signal] ?? 0));
  };
  process.on('exit', killOnExit);
  for (const signal of CLEANUP_SIGNALS) process.on(signal, onSignal);

  const describeFailure = (what) =>
    `${what}\n--- last server stderr ---\n${stderr.trim().split('\n').slice(-20).join('\n') || '(empty)'}`;

  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new GenerationError(describeFailure(`the server did not answer within ${BOOT_TIMEOUT_MS} ms`))),
      BOOT_TIMEOUT_MS,
    );
    timer.unref();
  });
  const exitedEarly = new Promise((_, reject) => {
    child.once('exit', (code, signal) =>
      reject(
        new GenerationError(describeFailure(`the server exited before answering (code ${code}, signal ${signal})`)),
      ),
    );
  });
  const spawnFailed = new Promise((_, reject) =>
    child.once('error', (error) => reject(new GenerationError(error.message))),
  );

  const transport = childTransport(child);
  const client = new Client({ name: 'gen-tool-reference', version: '1.0.0' }, { capabilities: {} });
  const options = { timeout: BOOT_TIMEOUT_MS };
  const listAll = async (method, key) => {
    const items = [];
    let cursor;
    do {
      const page = await client[method](cursor ? { cursor } : undefined, options);
      items.push(...page[key]);
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  };

  try {
    return await Promise.race([
      deadline,
      exitedEarly,
      spawnFailed,
      (async () => {
        await client.connect(transport, options);
        const settleBy = Date.now() + SETTLE_MS;
        let tools = await listAll('listTools', 'tools');
        while (declaredTools.some((name) => !tools.some((tool) => tool.name === name)) && Date.now() < settleBy) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          tools = await listAll('listTools', 'tools');
        }
        const prompts = await listAll('listPrompts', 'prompts');
        // Neither page renders resources yet, so buildModel() stops the run if any are served.
        const servesResources = Boolean(client.getServerCapabilities()?.resources);
        const resources = servesResources ? await listAll('listResources', 'resources') : [];
        const resourceTemplates = servesResources ? await listAll('listResourceTemplates', 'resourceTemplates') : [];
        if (transport.stdoutProblems.length > 0) {
          fail(`the server wrote lines to stdout that are not JSON-RPC: ${transport.stdoutProblems.join('; ')}`);
        }
        return { tools, prompts, resources, resourceTemplates, scratch };
      })(),
    ]);
  } finally {
    clearTimeout(timer);
    exitedEarly.catch(() => {});
    spawnFailed.catch(() => {});
    await stopChild(child);
    process.removeListener('exit', killOnExit);
    for (const signal of CLEANUP_SIGNALS) process.removeListener(signal, onSignal);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// The model: who serves what, checked from both sides.
// ---------------------------------------------------------------------------------------------

/** Stop the run on a served key the pages do not handle (SERVED_KEYS). */
function checkServedKeys(kind, items, label) {
  const unknown = new Set();
  for (const item of items) {
    for (const key of Object.keys(item ?? {})) if (!Object.hasOwn(SERVED_KEYS[kind], key)) unknown.add(key);
  }
  if (unknown.size > 0) {
    fail(
      `${label} carry keys this generator does not render: ${sortedUnique(unknown).join(', ')}. ` +
        `Render them in ${SCRIPT_REL} and add them to SERVED_KEYS.`,
    );
  }
}

/**
 * The served flag parameters, checked: a plugin tool carries all of CLAIM_FLAG_NAMES or none, each
 * flag optional and served identically on every tool. Returns { properties, carriers }, where
 * properties maps each flag to its served schema, or null when no tool carries them.
 */
function claimFlagsOf(pluginTools, flagNames) {
  let properties = null;
  let carriers = 0;
  for (const tool of pluginTools) {
    const schema = tool.inputSchema ?? {};
    const present = flagNames.filter((name) => Object.hasOwn(schema.properties ?? {}, name));
    if (present.length === 0) continue;
    if (present.length !== flagNames.length) {
      fail(`tool ${tool.name} carries only some of the claim flags (${present}); TOOLS.md describes them as a set`);
    }
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    if (flagNames.some((name) => required.has(name))) fail(`tool ${tool.name} serves a claim flag as required`);
    const mine = Object.fromEntries(flagNames.map((name) => [name, schema.properties[name]]));
    if (properties === null) properties = mine;
    else if (JSON.stringify(mine) !== JSON.stringify(properties)) {
      fail(`tool ${tool.name} serves the claim flags differently from the other tools; TOOLS.md describes them once`);
    }
    carriers += 1;
  }
  return { properties, carriers };
}

function buildModel(plugins, served, tierFacts, credentialStoreUsers, hostText, claimFlagNames) {
  checkServedKeys('tool', served.tools, 'served tools');
  checkServedKeys('prompt', served.prompts, 'served prompts');
  checkServedKeys(
    'promptArgument',
    served.prompts.flatMap((prompt) => prompt.arguments ?? []),
    'served prompt arguments',
  );
  const executions = sortedUnique(served.tools.map((tool) => JSON.stringify(tool.execution ?? null)));
  if (executions.length > 1) {
    fail(`tools differ in the execution field they are served with (${executions.join(', ')}); render it per tool`);
  }
  if (served.resources.length > 0 || served.resourceTemplates.length > 0) {
    fail(
      `the server serves ${served.resources.length} resources and ${served.resourceTemplates.length} resource ` +
        `templates, and neither page renders resources; render them in ${SCRIPT_REL}`,
    );
  }
  const declaringResources = plugins.filter((plugin) => (plugin.manifest.capabilities?.resources ?? []).length > 0);
  if (declaringResources.length > 0) {
    fail(
      `built-in manifests declare resources (${declaringResources.map((p) => p.name)}), and neither page ` +
        `renders resources; render them in ${SCRIPT_REL}`,
    );
  }

  const toolOwner = new Map();
  const promptOwner = new Map();
  for (const plugin of plugins) {
    for (const name of plugin.declaredTools) {
      if (toolOwner.has(name)) fail(`tool ${name} is declared by both ${toolOwner.get(name)} and ${plugin.name}`);
      toolOwner.set(name, plugin.name);
    }
    for (const name of plugin.declaredPrompts) {
      if (promptOwner.has(name)) fail(`prompt ${name} is declared by both ${promptOwner.get(name)} and ${plugin.name}`);
      promptOwner.set(name, plugin.name);
    }
  }

  const servedNames = served.tools.map((tool) => tool.name);
  const duplicates = servedNames.filter((name, i) => servedNames.indexOf(name) !== i);
  if (duplicates.length > 0) fail(`tools/list returned these tools more than once: ${sortedUnique(duplicates)}`);
  if (servedNames.length === 0) fail('tools/list returned no tools');

  const notServed = [...toolOwner.keys()].filter((name) => !servedNames.includes(name)).sort(byCodeUnit);
  if (notServed.length > 0) {
    fail(
      `declared in a built-in manifest but not served on a fresh boot: ${notServed.map((n) => `${n} (${toolOwner.get(n)})`)}`,
    );
  }
  const hostTools = servedNames.filter((name) => !toolOwner.has(name)).sort(byCodeUnit);
  const unexplained = hostTools.filter((name) => !hostText.includes(`'${name}'`) && !hostText.includes(`"${name}"`));
  if (unexplained.length > 0) {
    fail(`served, declared by no built-in manifest, and not named in the host source under src/: ${unexplained}`);
  }

  const servedPrompts = served.prompts.map((prompt) => prompt.name);
  const unownedPrompts = servedPrompts.filter((name) => !promptOwner.has(name));
  if (unownedPrompts.length > 0) fail(`served prompts that no built-in manifest declares: ${unownedPrompts}`);
  const promptsNotServed = [...promptOwner.keys()].filter((name) => !servedPrompts.includes(name));
  if (promptsNotServed.length > 0) fail(`declared prompts that are not served on a fresh boot: ${promptsNotServed}`);

  const toolsByName = new Map(served.tools.map((tool) => [tool.name, tool]));
  const promptsByName = new Map(served.prompts.map((prompt) => [prompt.name, prompt]));
  const pluginModels = plugins.map((plugin) => {
    const source = scanPlugin(plugin.name);
    if (source.programProblems.length > 0) {
      fail(
        `plugins/src/${plugin.name}: cannot tell which program these child_process calls run, so the ` +
          `External binaries entry would be a guess:\n  ${source.programProblems.join('\n  ')}`,
      );
    }
    const declaresExec = plugin.manifest.permissions?.exec === true;
    if (declaresExec !== source.execCallCount > 0) {
      fail(
        `plugins/src/${plugin.name}: the manifest's permissions.exec is ${declaresExec}, but the source scan ` +
          `found ${source.execCallCount} child_process calls; one of them is wrong`,
      );
    }
    return {
      name: plugin.name,
      manifest: plugin.manifest,
      tier: tierOf(plugin.name, tierFacts),
      tools: servedNames
        .filter((name) => toolOwner.get(name) === plugin.name)
        .sort(byCodeUnit)
        .map((n) => toolsByName.get(n)),
      prompts: servedPrompts
        .filter((name) => promptOwner.get(name) === plugin.name)
        .sort(byCodeUnit)
        .map((n) => promptsByName.get(n)),
      programs: source.programs,
      envNames: source.envNames,
      envComputed: source.envComputed,
      credentialStore: credentialStoreUsers.includes(plugin.name),
    };
  });

  const claimFlags = claimFlagsOf(
    pluginModels.flatMap((plugin) => plugin.tools),
    claimFlagNames,
  );
  return {
    plugins: pluginModels,
    hostTools: hostTools.map((name) => toolsByName.get(name)),
    toolCount: servedNames.length,
    tierFacts,
    execution: executions.length === 1 && executions[0] !== 'null' ? executions[0] : null,
    claimFlags: { names: claimFlagNames, ...claimFlags },
  };
}

// ---------------------------------------------------------------------------------------------
// JSON Schema rendering, shared by the tool parameters and the manifest fields.
// ---------------------------------------------------------------------------------------------

const STRUCTURAL_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'description',
  'items',
  'anyOf',
  'oneOf',
  'allOf',
  '$schema',
  '$id',
  '$ref',
  '$defs',
  'definitions',
  'title',
  'patternProperties',
]);

function refName(ref) {
  const match = /^#\/\$defs\/(.+)$/.exec(ref);
  return match ? match[1] : ref;
}

function typeLabel(schema) {
  if (!schema || typeof schema !== 'object') return 'any';
  if (schema.$ref) return refName(schema.$ref);
  if (Array.isArray(schema.type)) return schema.type.join(' or ');
  if (schema.type === 'array') {
    if (schema.items && !Array.isArray(schema.items)) return `array of ${typeLabel(schema.items)}`;
    return 'array';
  }
  if (schema.type) return schema.type;
  const union = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(union)) return union.map(typeLabel).join(' or ');
  if ('const' in schema) return 'constant';
  if (Array.isArray(schema.enum)) return 'enum';
  return 'any';
}

/**
 * The constraints a schema node states, as Markdown fragments. Every keyword that is not structure
 * is rendered, the unrecognised ones as `keyword: JSON`, so nothing the schema says is dropped.
 * `withhold` ({ pointers, used }) names the locations whose `pattern` is not repeated, and records
 * each one it withheld.
 */
function constraints(schema, pointer, { cell = false, withhold = null } = {}) {
  if (!schema || typeof schema !== 'object') return [];
  const c = (value) => code(value, { cell });
  const nested = { cell, withhold };
  const json = (value) => c(JSON.stringify(value));
  const out = [];
  for (const [keyword, value] of Object.entries(schema)) {
    if (STRUCTURAL_KEYWORDS.has(keyword)) continue;
    switch (keyword) {
      case 'enum':
        out.push(`one of ${value.map(json).join(', ')}`);
        break;
      case 'const':
        out.push(`exactly ${json(value)}`);
        break;
      case 'default':
        out.push(`default ${json(value)}`);
        break;
      case 'format':
        out.push(`format ${c(value)}`);
        break;
      case 'pattern':
        if (withhold?.pointers.has(pointer)) {
          withhold.used.add(pointer);
          out.push('a pattern, given in the schema file');
        } else {
          out.push(`pattern ${c(value)}`);
        }
        break;
      case 'minLength':
      case 'maxLength':
      case 'minimum':
      case 'maximum':
      case 'exclusiveMinimum':
      case 'exclusiveMaximum':
      case 'multipleOf':
      case 'minItems':
      case 'maxItems':
      case 'minProperties':
      case 'maxProperties':
        out.push(`${keyword} ${c(String(value))}`);
        break;
      case 'uniqueItems':
        out.push(value ? 'unique items' : `uniqueItems ${json(value)}`);
        break;
      case 'additionalProperties':
        if (value === false) out.push('no other properties');
        else if (value === true || (value && typeof value === 'object' && Object.keys(value).length === 0)) {
          out.push('other properties allowed');
        } else {
          out.push(
            `other properties: ${typeLabel(value)}${suffix(constraints(value, `${pointer}/additionalProperties`, nested))}`,
          );
        }
        break;
      case 'propertyNames': {
        // JSON property names are always strings, so `{ "type": "string" }` alone says nothing.
        const names = constraints(value, `${pointer}/propertyNames`, nested);
        if (names.length > 0) out.push(`property names: ${names.join(', ')}`);
        else if (value?.type !== 'string') out.push(`propertyNames ${json(value)}`);
        break;
      }
      default:
        out.push(`${keyword} ${json(value)}`);
    }
  }
  if (schema.type === 'array' && schema.items && !Array.isArray(schema.items) && !schema.items.$ref) {
    const items = constraints(schema.items, `${pointer}/items`, nested);
    if (items.length > 0) out.push(`each item: ${items.join(', ')}`);
  }
  return out;
}

const suffix = (list) => (list.length > 0 ? ` (${list.join(', ')})` : '');

// ---------------------------------------------------------------------------------------------
// TOOLS.md
// ---------------------------------------------------------------------------------------------

/**
 * One list item per parameter: name, type, whether it is required, constraints, description.
 * Nested object properties get dotted names. A list rather than a table: prettier pads every row
 * of a table to its widest cell, which more than doubles the page for no gain on GitHub.
 */
function parameterItems(schema, prefix = '', pointer = '', options = {}) {
  const items = [];
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  for (const [name, property] of Object.entries(schema?.properties ?? {})) {
    const full = `${prefix}${name}`;
    const here = `${pointer}/properties/${name}`;
    const list = constraints(property, here, options);
    items.push(
      `- ${code(full)}: ${text(typeLabel(property))}${required.has(name) ? ', **required**' : ''}` +
        `${list.length > 0 ? `; ${list.join(', ')}` : ''}.${property?.description ? ` ${text(property.description)}` : ''}`,
    );
    if (property?.type === 'object' && property.properties)
      items.push(...parameterItems(property, `${full}.`, here, options));
    if (property?.type === 'array' && property.items?.type === 'object' && property.items.properties) {
      items.push(...parameterItems(property.items, `${full}[].`, `${here}/items`, options));
    }
  }
  return items;
}

function jsonBlock(value) {
  const body = JSON.stringify(value, null, 2);
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}json\n${body}\n${fence}`;
}

const CLAIM_FLAGS_HEADING = 'Discovery-claim flags';

/**
 * One tool. A plugin tool's claim flags (flagNames, when it carries them) are named in one line that
 * links the section describing them; its JSON schema below still shows them as served.
 */
function renderTool(tool, anchor, flagNames = []) {
  const parts = [`### ${code(tool.name)}`];
  if (anchor(tool.name) !== slug(tool.name)) fail(`the anchor for tool ${tool.name} is not unique on TOOLS.md`);
  parts.push(tool.description ? text(tool.description) : '_No description is served._');
  const annotations = Object.entries(tool.annotations ?? {});
  if (annotations.length > 0) {
    parts.push(
      `Annotations: ${annotations.map(([key, value]) => code(`${key}: ${JSON.stringify(value)}`)).join(', ')}.`,
    );
  }
  const schema = tool.inputSchema ?? {};
  const flags = flagNames.filter((name) => Object.hasOwn(schema.properties ?? {}, name));
  const own = { ...schema, properties: { ...(schema.properties ?? {}) } };
  for (const name of flags) delete own.properties[name];
  const items = parameterItems(own);
  if (flags.length > 0) {
    items.push(
      `- ${flags.map((name) => code(name)).join(', ')}: the [${CLAIM_FLAGS_HEADING.toLowerCase()}](#${slug(CLAIM_FLAGS_HEADING)}).`,
    );
  }
  parts.push(items.length > 0 ? `Parameters:\n\n${items.join('\n')}` : 'No parameters.');
  parts.push(
    [
      '<details>',
      '<summary>Input schema as served (JSON)</summary>',
      '',
      jsonBlock(tool.inputSchema),
      '',
      '</details>',
    ].join('\n'),
  );
  return parts.join('\n\n');
}

function renderTools(model) {
  const anchor = anchors();
  anchor('Tool reference');
  const groups = [
    { key: 'host', heading: 'Server', plain: 'Server', tools: model.hostTools, tier: 'host' },
    ...model.plugins
      .filter((plugin) => plugin.tools.length > 0)
      .map((plugin) => ({
        key: plugin.name,
        heading: `Plugin ${code(plugin.name)}`,
        plain: `Plugin ${plugin.name}`,
        tools: plugin.tools,
        tier: plugin.tier,
        plugin,
      })),
  ];
  const groupAnchors = new Map();
  const toolless = model.plugins.filter((plugin) => plugin.tools.length === 0);
  const pluginToolCount = model.plugins.reduce((sum, plugin) => sum + plugin.tools.length, 0);
  const withTools = model.plugins.length - toolless.length;
  const sandboxed = model.plugins.filter((plugin) => plugin.tier === 'sandbox' && plugin.tools.length > 0);
  const routable = model.plugins.filter((plugin) => plugin.tier === 'routable' && plugin.tools.length > 0);
  const flags = model.claimFlags;

  const out = [
    '# Tool reference',
    'Every MCP tool that MCP Open Discovery serves when it starts with an empty data directory, no installed plugins and no configuration, with its description, annotations and input schema as served.',
    generatedNotice(),
    `It serves ${model.toolCount} tools: ${model.hostTools.length} that the server registers itself and ` +
      `${pluginToolCount} from ${withTools} of the ${model.plugins.length} built-in plugins.` +
      (toolless.length > 0
        ? ` ${toolless.map((plugin) => `[${code(plugin.name)}](PLUGINS.md#${slug(plugin.name)})`).join(', ')} ${toolless.length === 1 ? 'serves' : 'serve'} no tools.`
        : '') +
      " A plugin can register more tools from its configuration; [the plugin reference](PLUGINS.md) carries each plugin's own note on that.",
    (sandboxed.length > 0
      ? `By default, tools from ${listing(sandboxed.map((plugin) => code(plugin.name)))} run in the sandbox child process and every other tool runs in the host process.`
      : 'By default, every tool runs in the host process.') +
      (routable.length > 0
        ? ` [\`MCPOD_SANDBOX_TIER\`](../ENVIRONMENT_VARIABLES.md#sandbox-tier) can also route the tools of ${listing(routable.map((plugin) => code(plugin.name)))} to the sandbox child.`
        : '') +
      ' [Plugin sandboxing](../PLUGIN_SANDBOXING.md) explains the tiers.',
    'A caller needs a permission level for each tool: [the level of each tool](../SECURITY_MODEL.md#the-level-of-each-tool). The annotations below describe a tool to a client and do not decide it.',
  ];
  if (model.execution !== null) {
    out.push(
      `Every tool is served with the same ${code('execution')} value, ${code(model.execution)}: the MCP field that says whether a client may run a call to the tool as a task.`,
    );
  }

  const summaryRows = groups.map((group) => {
    const id = slug(group.plain);
    groupAnchors.set(group.key, id);
    return [
      `[${group.key === 'host' ? 'Server' : code(group.key, { cell: true })}](#${id})`,
      String(group.tools.length),
      TIER_LABEL[group.tier],
    ];
  });
  out.push(table(['Group', 'Tools', 'Runs in'], summaryRows));

  if (flags.properties !== null) {
    if (anchor(CLAIM_FLAGS_HEADING) !== slug(CLAIM_FLAGS_HEADING)) {
      fail(`the anchor for ${CLAIM_FLAGS_HEADING} is not unique on TOOLS.md`);
    }
    const names = listing(flags.names.map((name) => code(name)));
    out.push(
      `## ${CLAIM_FLAGS_HEADING}`,
      `Every plugin tool that declares an input schema also takes ${names}, which the server adds to that schema ` +
        `(\`withClaimFlags\` in \`src/plugins/plugin-loader.ts\`); ${flags.carriers} tools on this page carry them. ` +
        "It takes them out of the arguments before the plugin's own handler runs. They control discovery-claim " +
        'staging only: the tool runs either way, so `dry_run` does not turn a tool into a preview, and a tool ' +
        'that changes or deletes data does so with `dry_run` set. ' +
        '[Findings as OpenTelemetry events](../../README.md#findings-as-opentelemetry-events) explains claims. ' +
        'Each tool below names them in one line, and its JSON schema shows them in full. As served:',
      parameterItems({ type: 'object', properties: flags.properties }).join('\n'),
    );
  }

  for (const group of groups) {
    const id = anchor(group.plain);
    if (id !== groupAnchors.get(group.key)) fail(`the anchor for ${group.plain} is not unique on TOOLS.md`);
    out.push(`## ${group.heading}`);
    if (group.key === 'host') {
      const claims = group.tools.some((tool) => tool.name.startsWith('mcp_od_claims_'));
      out.push(
        `The tools the server registers outside any plugin. They run in the host process. ${group.tools.length} tools.` +
          (claims
            ? ' [Findings as OpenTelemetry events](../../README.md#findings-as-opentelemetry-events) explains claims, and ' +
              '[Discovery Claim Export](../ENVIRONMENT_VARIABLES.md#discovery-claim-export) defines the variables that ' +
              'allow an export and name the collector it goes to.'
            : ''),
      );
    } else {
      if (group.plugin.manifest.description) out.push(text(group.plugin.manifest.description));
      out.push(
        `Version ${code(group.plugin.manifest.version)}. Runs in ${TIER_SENTENCE[group.tier]}. ` +
          `[Plugin entry](PLUGINS.md#${slug(group.key)}). ${group.tools.length} tools.`,
      );
    }
    for (const tool of group.tools) {
      out.push(renderTool(tool, anchor, group.key === 'host' || flags.properties === null ? [] : flags.names));
    }
  }
  return out.join('\n\n');
}

// ---------------------------------------------------------------------------------------------
// PLUGINS.md
// ---------------------------------------------------------------------------------------------

function renderPlugins(model) {
  const out = [
    '# Plugin reference',
    'The built-in plugins, one per directory under `plugins/src/`: what each one is for, where it runs, the programs it runs, what it reads, and what it serves.',
    generatedNotice(),
    `There are ${model.plugins.length} built-in plugins. [The tool reference](TOOLS.md) describes every tool, ` +
      '[Plugin sandboxing](../PLUGIN_SANDBOXING.md) explains where a plugin runs, ' +
      '[Environment variables](../ENVIRONMENT_VARIABLES.md) is where the variables are documented, and ' +
      '[the manifest reference](PLUGIN_MANIFEST.md) describes each manifest field.',
  ];
  out.push(
    table(
      ['Plugin', 'Version', 'Runs in', 'Tools', 'Prompts', 'External binaries'],
      model.plugins.map((plugin) => [
        `[${code(plugin.name, { cell: true })}](#${slug(plugin.name)})`,
        code(plugin.manifest.version, { cell: true }),
        TIER_LABEL[plugin.tier],
        String(plugin.tools.length),
        String(plugin.prompts.length),
        plugin.programs.length > 0 ? plugin.programs.map((p) => code(p, { cell: true })).join(', ') : 'none',
      ]),
    ),
  );
  out.push(
    [
      'What the columns and fields mean:',
      '',
      `- **Runs in.** The host process is the server's own process. The sandbox child is a separate child process that the server starts and shares among the plugins routed to it. _sandbox child_: the plugin runs in the sandbox child by default (\`defaultRoutedPluginNames()\` in \`src/plugins/plugin-tier.ts\`). _host process, routable_: it runs in the host process by default, and \`MCPOD_SANDBOX_TIER\` can route it to the sandbox child (\`SHARED_TIER_PLUGINS\` in \`src/sandbox/grants.ts\`). _host process_: it always runs in the host process; it is outside the shared tier or refused by it (\`dataDirBlockedPluginNames()\` in \`src/plugins/plugin-tier.ts\`).`,
      "- **External binaries.** Every program name the plugin's source passes to a `child_process` function, on any platform, found by following the argument back to its string literals. The list includes platform branches and fallbacks, such as a command that locates another one or a container runtime; [System tools](../INSTALL.md#system-tools) says which binaries each install path provides.",
      '- **Credential store.** _used_: the plugin carries a copy of `plugins/scripts/creds-crypto-canonical.ts`, the module that loads, or on first use creates, the key of the encrypted credential store under the data directory, and encrypts and decrypts the values in that store.',
      "- **Environment variables read.** Every `process.env` name the plugin's source reads. _Also names computed at run time_ marks a plugin that also reads a variable whose name the source does not spell as a literal, such as one taken from its configuration.",
      "- **Declared permissions.** The manifest's `permissions` flags that are true. [`permissions`](PLUGIN_MANIFEST.md#permissions) says what they do and do not do.",
    ].join('\n'),
  );

  for (const plugin of model.plugins) {
    const m = plugin.manifest;
    const lines = [];
    lines.push(`- **Version:** ${code(m.version)}`);
    lines.push(`- **Runs in:** ${TIER_SENTENCE[plugin.tier]}`);
    const permissions = Object.entries(m.permissions ?? {})
      .filter(([, value]) => value === true)
      .map(([key]) => code(key));
    lines.push(`- **Declared permissions:** ${permissions.length > 0 ? permissions.join(', ') : 'none'}`);
    lines.push(
      `- **External binaries:** ${plugin.programs.length > 0 ? plugin.programs.map((p) => code(p)).join(', ') : 'none'}`,
    );
    lines.push(`- **Credential store:** ${plugin.credentialStore ? 'used' : 'not used'}`);
    const env = plugin.envNames.map((name) => code(name));
    if (plugin.envComputed) env.push('_also names computed at run time_');
    lines.push(`- **Environment variables read:** ${env.length > 0 ? env.join(', ') : 'none'}`);
    const hostDependencies = Array.isArray(m.hostDependencies) ? m.hostDependencies : [];
    if (hostDependencies.length > 0) {
      lines.push(
        `- **Host-provided packages:** ${hostDependencies.map((d) => `${code(d.name)} ${code(d.version)}`).join(', ')}`,
      );
    }
    lines.push(
      `- **Tools (${plugin.tools.length}):** ${
        plugin.tools.length > 0
          ? plugin.tools.map((tool) => `[${code(tool.name)}](TOOLS.md#${slug(tool.name)})`).join(', ')
          : 'none'
      }`,
    );
    if (plugin.prompts.length > 0) {
      lines.push(`- **Prompts (${plugin.prompts.length}):**`);
      for (const prompt of plugin.prompts) {
        const served = prompt.arguments ?? [];
        const described = served.some((a) => typeof a.description === 'string' && a.description !== '');
        const label = (a) => `${code(a.name)}${a.required ? ', required' : ''}`;
        if (!described) {
          const args = served.map(label);
          lines.push(
            `  - ${code(prompt.name)}${args.length > 0 ? ` (arguments: ${args.join('; ')})` : ''}: ${text(prompt.description ?? '')}`,
          );
        } else {
          lines.push(`  - ${code(prompt.name)}: ${text(prompt.description ?? '')} Arguments:`);
          for (const a of served) lines.push(`    - ${label(a)}${a.description ? `: ${text(a.description)}` : ''}`);
        }
      }
    }
    if (typeof m._capabilitiesNote === 'string')
      lines.push(`- **Manifest note on its tools:** ${text(m._capabilitiesNote)}`);
    out.push(`## ${code(plugin.name)}`);
    if (m.description) out.push(text(m.description));
    out.push(lines.join('\n'));
  }
  return out.join('\n\n');
}

// ---------------------------------------------------------------------------------------------
// PLUGIN_MANIFEST.md
// ---------------------------------------------------------------------------------------------

function resolveRef(schema, root) {
  if (!schema?.$ref) return { node: schema, pointer: null };
  const name = refName(schema.$ref);
  const target = root.$defs?.[name];
  if (!target) fail(`${SCHEMA_REL}: ${schema.$ref} does not resolve`);
  return { node: target, pointer: `/$defs/${name}` };
}

/** Every field, depth-first in the schema's own key order, as { path, schema, pointer, required, parent }. */
function manifestFields(schema, root, prefix = '', pointer = '', parent = null, out = []) {
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    const fieldPath = `${prefix}${name}`;
    const here = `${pointer}/properties/${name}`;
    out.push({ path: fieldPath, schema: property, pointer: here, required: required.has(name), parent });
    const { node } = resolveRef(property, root);
    if (property.$ref) continue;
    if (node?.type === 'object' && node.properties) manifestFields(node, root, `${fieldPath}.`, here, fieldPath, out);
    if (
      node?.type === 'array' &&
      node.items &&
      !node.items.$ref &&
      node.items.type === 'object' &&
      node.items.properties
    ) {
      manifestFields(node.items, root, `${fieldPath}[].`, `${here}/items`, `${fieldPath}[]`, out);
    }
  }
  return out;
}

/** "yes" or "no", and for a nested field the condition under which "yes" applies. */
function requiredText(field, { cell = false } = {}) {
  if (!field.required) return 'no';
  if (!field.parent) return 'yes';
  if (field.parent.endsWith('[]')) return `yes, in each item of ${code(field.parent.slice(0, -2), { cell })}`;
  return `yes, when ${code(field.parent, { cell })} is present`;
}

/** A field's type for the summary table, naming the definition a `$ref` points to. */
function fieldTypeLabel(schema, root) {
  if (schema.$ref) return `${typeLabel(resolveRef(schema, root).node)} (${refName(schema.$ref)})`;
  return typeLabel(schema);
}

function fieldSection(field, root, level, anchor, defAnchors, withhold) {
  const heading = `${'#'.repeat(level)} ${code(field.path)}`;
  anchor(field.path);
  const own = field.schema;
  const { node: resolved, pointer: refPointer } = resolveRef(own, root);
  let type = text(typeLabel(resolved));
  if (own.$ref)
    type = `${type}, as defined by [${code(`$defs.${refName(own.$ref)}`)}](#${defAnchors.get(refName(own.$ref))})`;
  else if (own.type === 'array' && own.items?.$ref) {
    type = `array of [${code(`$defs.${refName(own.items.$ref)}`)}](#${defAnchors.get(refName(own.items.$ref))})`;
  }
  const lines = [`- **Type:** ${type}`, `- **Required:** ${requiredText(field)}`];
  const list = [
    ...(own.$ref ? constraints(resolved, refPointer, { withhold }) : []),
    ...constraints(own, field.pointer, { withhold }),
  ];
  if (list.length > 0) lines.push(`- **Constraints:** ${list.join(', ')}`);
  const parts = [heading, lines.join('\n')];
  const description = own.description ?? (own.$ref ? resolved.description : undefined);
  if (description) parts.push(text(description));
  return parts.join('\n\n');
}

/** The node a pointer names, with segments unescaped as this file builds them, or undefined. */
function nodeAt(root, pointer) {
  let node = root;
  for (const segment of pointer.split('/').slice(1)) {
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

/**
 * The location of every `pattern` in a hash-bearing part of the schema: the `dist` object and
 * everything under it, every property or definition whose name HASH_BEARING_NAME matches, and every
 * definition any of those refers to with $ref.
 */
function hashBearingPatterns(schema) {
  const found = new Set();
  const visited = new Set();
  const visit = (node, pointer) => {
    if (!node || typeof node !== 'object' || visited.has(pointer)) return;
    visited.add(pointer);
    if (Array.isArray(node)) {
      node.forEach((item, i) => visit(item, `${pointer}/${i}`));
      return;
    }
    if (typeof node.pattern === 'string') found.add(pointer);
    if (typeof node.$ref === 'string') {
      const name = refName(node.$ref);
      if (schema.$defs && Object.hasOwn(schema.$defs, name)) visit(schema.$defs[name], `/$defs/${name}`);
    }
    for (const [key, value] of Object.entries(node)) visit(value, `${pointer}/${key}`);
  };
  visit(schema.properties?.dist, '/properties/dist');
  const byName = (node, pointer) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      const here = `${pointer}/${key}`;
      if ((key === 'properties' || key === '$defs') && value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [name, child] of Object.entries(value)) {
          if (HASH_BEARING_NAME.test(name)) visit(child, `${here}/${name}`);
        }
      }
      byName(value, here);
    }
  };
  byName(schema, '');
  return found;
}

/**
 * Stop the run unless PATTERNS_LEFT_TO_SCHEMA still matches the schema exactly: each entry names a
 * node with a string `pattern`, and every hash-bearing `pattern` is an entry. Messages name schema
 * locations, never a pattern.
 */
function checkWithheldPatterns(schema) {
  for (const pointer of PATTERNS_LEFT_TO_SCHEMA) {
    if (typeof nodeAt(schema, pointer)?.pattern !== 'string') {
      fail(
        `${SCHEMA_REL}: PATTERNS_LEFT_TO_SCHEMA names ${pointer}, which no longer has a pattern; update ${SCRIPT_REL}`,
      );
    }
  }
  const missing = [...hashBearingPatterns(schema)].filter((pointer) => !PATTERNS_LEFT_TO_SCHEMA.has(pointer));
  if (missing.length > 0) {
    fail(
      `${SCHEMA_REL}: hash-bearing locations have a pattern that PATTERNS_LEFT_TO_SCHEMA does not withhold: ` +
        `${missing.sort(byCodeUnit).join(', ')}; add them in ${SCRIPT_REL}`,
    );
  }
}

function renderManifest(schema) {
  checkWithheldPatterns(schema);
  const withhold = { pointers: PATTERNS_LEFT_TO_SCHEMA, used: new Set() };
  const anchor = anchors();
  anchor('Plugin manifest reference');
  const defNames = Object.keys(schema.$defs ?? {});
  const fields = manifestFields(schema, schema);
  // Field anchors are taken first, in page order, then the definitions, so the summary table and
  // the type links can point at headings that come later on the page.
  const preview = anchors();
  preview('Plugin manifest reference');
  for (const heading of ['The manifest object', 'Fields']) preview(heading);
  const fieldAnchors = new Map(fields.map((field) => [field.path, preview(field.path)]));
  preview('Definitions');
  const defAnchors = new Map(defNames.map((name) => [name, preview(`$defs.${name}`)]));

  const out = [
    '# Plugin manifest reference',
    'Every field of a plugin manifest, `mcp-plugin.json`, as the manifest schema defines it.',
    generatedNotice(),
    `The schema is [\`${SCHEMA_REL}\`](../mcp-od-marketplace/specs/schemas/${path.posix.basename(SCHEMA_REL)})` +
      `${schema.title ? `, titled ${text(JSON.stringify(schema.title))}` : ''}${schema.$schema ? `, written against ${code(schema.$schema)}` : ''}. ` +
      '[Plugin authoring](../PLUGIN_AUTHORING.md) explains how a bundle is built and what the installer refuses.',
  ];
  if (schema.description) out.push(text(schema.description));

  anchor('The manifest object');
  const objectLines = [`- **Type:** ${text(typeLabel(schema))}`];
  if (Array.isArray(schema.required))
    objectLines.push(`- **Required fields:** ${schema.required.map((name) => code(name)).join(', ')}`);
  const objectConstraints = constraints(schema, '', { withhold });
  if (objectConstraints.length > 0) objectLines.push(`- **Constraints:** ${objectConstraints.join(', ')}`);
  for (const [pattern, value] of Object.entries(schema.patternProperties ?? {})) {
    objectLines.push(
      `- **Fields whose name matches** ${code(pattern)}: ${text(typeLabel(value))}${suffix(constraints(value, `/patternProperties/${pattern}`, { withhold }))}`,
    );
  }
  out.push('## The manifest object', objectLines.join('\n'));

  anchor('Fields');
  out.push(
    '## Fields',
    table(
      ['Field', 'Type', 'Required'],
      fields.map((field) => [
        `[${code(field.path, { cell: true })}](#${fieldAnchors.get(field.path)})`,
        text(fieldTypeLabel(field.schema, schema)),
        requiredText(field, { cell: true }),
      ]),
    ),
  );
  for (const field of fields) {
    out.push(fieldSection(field, schema, field.parent ? 4 : 3, anchor, defAnchors, withhold));
  }

  if (defNames.length > 0) {
    anchor('Definitions');
    out.push('## Definitions', 'Shapes that fields refer to with `$ref`.');
    for (const name of defNames) {
      const def = schema.$defs[name];
      const heading = `### ${code(`$defs.${name}`)}`;
      anchor(`$defs.${name}`);
      const lines = [`- **Type:** ${text(typeLabel(def))}`];
      const list = constraints(def, `/$defs/${name}`, { withhold });
      if (list.length > 0) lines.push(`- **Constraints:** ${list.join(', ')}`);
      const parts = [heading, lines.join('\n')];
      if (def.description) parts.push(text(def.description));
      if (def.properties)
        parts.push(`Fields:\n\n${parameterItems(def, '', `/$defs/${name}`, { withhold }).join('\n')}`);
      out.push(parts.join('\n\n'));
    }
  }
  const unused = [...PATTERNS_LEFT_TO_SCHEMA].filter((pointer) => !withhold.used.has(pointer));
  if (unused.length > 0) {
    fail(
      `PLUGIN_MANIFEST.md was rendered without reaching these PATTERNS_LEFT_TO_SCHEMA entries: ${unused.join(', ')}; ` +
        `the page builds a different location for them, so their pattern may be on it`,
    );
  }
  const page = out.join('\n\n');
  for (const pointer of PATTERNS_LEFT_TO_SCHEMA) {
    if (page.includes(nodeAt(schema, pointer).pattern)) fail(`PLUGIN_MANIFEST.md repeats the pattern at ${pointer}`);
  }
  return page;
}

// ---------------------------------------------------------------------------------------------
// Formatting, generation, checking.
// ---------------------------------------------------------------------------------------------

async function format(page, markdown) {
  const prettier = require('prettier');
  // Always the repository path of the page, so the output does not depend on where it is written.
  const filepath = path.join(REPO, REFERENCE_REL, page);
  const config = (await prettier.resolveConfig(filepath, { editorconfig: true })) ?? {};
  const formatted = await prettier.format(`${markdown}\n`, { ...config, filepath });
  if (!(await prettier.check(formatted, { ...config, filepath })))
    fail(`prettier does not accept its own output for ${page}`);
  return formatted;
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Stop the run when a page carries something that belongs to this machine or this run, which would
 * make it differ elsewhere: the repository path, the temp directory, the home directory, the host
 * name as a whole token, the user name as a path segment, or a 64-digit hexadecimal string (a digest
 * is never stable page content). The host name is skipped when it is `localhost` or a single
 * lower-case word, and the user name when it is shorter than four characters, since either then
 * occurs as an ordinary word.
 */
function assertPortable(pages, scratch) {
  const checks = [REPO, scratch, os.homedir()]
    .filter((value) => value && value.length > 1)
    .map((value) => ({ test: (content) => content.includes(value), what: `a machine-specific path (${value})` }));
  const host = os.hostname();
  if (host && !/^localhost(\.|$)/i.test(host) && !/^[a-z]+$/.test(host)) {
    const token = new RegExp(`(^|[^A-Za-z0-9_.-])${escapeRegExp(host)}($|[^A-Za-z0-9_.-])`);
    checks.push({ test: (content) => token.test(content), what: `the host name (${host})` });
  }
  let user = '';
  try {
    user = os.userInfo().username;
  } catch {}
  if (user.length >= 4) {
    const segment = new RegExp(`[/\\\\]${escapeRegExp(user)}[/\\\\]`);
    checks.push({ test: (content) => segment.test(content), what: `the user name as a path segment (${user})` });
  }
  checks.push({ test: (content) => /\b[0-9a-f]{64}\b/i.test(content), what: 'a 64-digit hexadecimal string' });
  for (const [page, content] of Object.entries(pages)) {
    for (const { test, what } of checks) {
      if (test(content)) fail(`${page} contains ${what}; it would differ on another machine or run`);
    }
  }
}

/**
 * Generate all three pages in memory. Returns { pages: { 'TOOLS.md': text, ... }, facts } where
 * facts holds what the server served, for a caller that wants to check the pages against it.
 */
async function generate() {
  const plugins = readPlugins();
  const pluginNames = plugins.map((plugin) => plugin.name);
  const tierFacts = readTierFacts(pluginNames);
  const credentialStoreUsers = readCredentialStoreUsers();
  const claimFlagNames = readClaimFlagNames();
  const schema = JSON.parse(fs.readFileSync(path.join(REPO, SCHEMA_REL), 'utf8'));
  // Before the boot, so a schema change that would put a withheld pattern on the page fails fast.
  checkWithheldPatterns(schema);
  const declaredTools = plugins.flatMap((plugin) => plugin.declaredTools);
  const served = await collectServed(declaredTools);
  const model = buildModel(plugins, served, tierFacts, credentialStoreUsers, hostSourceText(), claimFlagNames);

  const pages = {
    [PAGES.tools]: await format(PAGES.tools, renderTools(model)),
    [PAGES.plugins]: await format(PAGES.plugins, renderPlugins(model)),
    [PAGES.manifest]: await format(PAGES.manifest, renderManifest(schema)),
  };
  assertPortable(pages, served.scratch);
  return {
    pages,
    facts: {
      toolNames: served.tools.map((tool) => tool.name).sort(byCodeUnit),
      hostToolNames: model.hostTools.map((tool) => tool.name),
      promptNames: served.prompts.map((prompt) => prompt.name).sort(byCodeUnit),
      pluginNames,
      toolsByPlugin: Object.fromEntries(
        model.plugins.map((plugin) => [plugin.name, plugin.tools.map((tool) => tool.name)]),
      ),
      envByPlugin: Object.fromEntries(model.plugins.map((plugin) => [plugin.name, [...plugin.envNames]])),
    },
  };
}

/** The first line at which two texts differ, as a short hint. */
function diffHint(expected, actual) {
  const a = expected.split('\n');
  const b = actual.split('\n');
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) {
      const show = (line) =>
        line === undefined ? '(end of file)' : JSON.stringify(line.length > 160 ? `${line.slice(0, 160)}…` : line);
      return `first difference at line ${i + 1}:\n      generated: ${show(a[i])}\n      on disk:   ${show(b[i])}`;
    }
  }
  return 'the texts differ only in their final newline';
}

/**
 * Which pages differ from what `readPage(name)` returns (null for a missing page), as
 * [{ page, problem }]. The CLI's --check and the freshness suite both use this.
 */
function findStale(pages, readPage) {
  const stale = [];
  for (const [page, expected] of Object.entries(pages)) {
    const actual = readPage(page);
    if (actual === null) stale.push({ page, problem: 'is missing' });
    else if (actual !== expected) stale.push({ page, problem: `is stale; ${diffHint(expected, actual)}` });
  }
  return stale;
}

function parseArgs(argv) {
  const options = { check: false, dir: path.join(REPO, REFERENCE_REL) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--check') options.check = true;
    else if (argv[i] === '--reference-dir' && argv[i + 1]) options.dir = path.resolve(argv[(i += 1)]);
    else {
      console.error(`usage: node ${SCRIPT_REL} [--check] [--reference-dir <dir>]`);
      process.exit(2);
    }
  }
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  const { pages } = await generate();
  const isDefaultDir = options.dir === path.join(REPO, REFERENCE_REL);
  // The path of a page as it was read or written: docs/reference/<page> for the default directory,
  // otherwise relative to the working directory, so a check on a copy names the copy.
  const shownDir = isDefaultDir
    ? REFERENCE_REL
    : path.relative(process.cwd(), options.dir).split(path.sep).join('/') || '.';
  const shown = (page) => `${shownDir}/${page}`;
  if (options.check) {
    const stale = findStale(pages, (page) => {
      const file = path.join(options.dir, page);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    });
    if (stale.length > 0) {
      for (const { page, problem } of stale) console.error(`STALE ${shown(page)} ${problem}`);
      console.error(`Regenerate with \`${REGENERATE}\` and commit the result.`);
      process.exitCode = 1;
      return;
    }
    console.log(`${shownDir} is current: ${Object.keys(pages).join(', ')}`);
    return;
  }
  fs.mkdirSync(options.dir, { recursive: true });
  for (const [page, content] of Object.entries(pages)) {
    fs.writeFileSync(path.join(options.dir, page), content);
    console.log(`wrote ${shown(page)}`);
  }
}

module.exports = { generate, findStale, createScanner, PAGES, REFERENCE_REL, REGENERATE };

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof GenerationError ? `gen-tool-reference: ${error.message}` : error);
    process.exitCode = 1;
  });
}
