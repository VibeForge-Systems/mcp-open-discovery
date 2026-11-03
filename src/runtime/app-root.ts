import path from 'path';

// WHERE THIS SERVER'S OWN TREE IS, DERIVED FROM WHERE THIS FILE IS — NEVER FROM THE WORKING DIRECTORY.
//
// "App root" is the directory that holds dist-ts/, plugins/src/ and tools/: the checkout in
// development, /home/mcpuser/app in the container, APP_DIR in scripts/install_ubuntu.sh. (It is not
// the plugin INSTALL root, <PLUGINS_ROOT>/.installed, which plugin-manager sweeps at boot.)
//
// The server used to find its own tree through the working directory: the built-in plugin sources, the
// database schema and the dependency allowlist were all read relative to wherever the process was
// started. Every launcher this repository ships agreed on that by convention (the systemd unit's
// WorkingDirectory, the container's WORKDIR, npm scripts run from the checkout), and the one
// launcher it does not control did not: an MCP client such as a desktop host spawns a stdio server
// from an arbitrary directory, often with no way to choose one. Started that way, the server found
// no plugins/src, returned early from bootstrap without a word, and served an empty tool list
// behind a successful `initialize`. testing/test_foreign_cwd_boot.js is the regression suite.
//
// So the app root is computed from this module's own location, which the build fixes: tsconfig.json
// compiles with rootDir "." and outDir "dist-ts", so this file is always one of
//
//   <app>/src/runtime/app-root.ts            the TypeScript source, run directly
//   <app>/dist-ts/src/runtime/app-root.js    the build every launcher runs
//
// and the app root is the directory above `src/`, or above `dist-ts/` when there is one. That holds
// wherever the tree is copied: a suite that stages a whole deployment in a temp directory
// (testing/helpers/routed_builtin_fixture.js, testing/helpers/app_tree.js) gets that directory as
// its app root by construction, because the modules it loads live there.
//
// SYMLINKS. Node resolves a module's realpath before setting __dirname (unless the process runs with
// --preserve-symlinks), so a symlinked deployment resolves to the real tree, which is also the tree
// the sandbox grants are computed against (src/sandbox/grants.ts grants a path and its realpath).

/** tsconfig.json's outDir, relative to the app root. */
const BUILD_OUT_DIR = 'dist-ts';
/** The source directory this module sits under, relative to the app root (or to BUILD_OUT_DIR). */
const SOURCE_DIR = 'src';
/** This module's own directory inside SOURCE_DIR. */
const MODULE_DIR = 'runtime';

/**
 * The app root for a module living in `moduleDir`, which must be `<app>/src/runtime` or
 * `<app>/dist-ts/src/runtime`.
 *
 * Throws rather than guessing when the layout is anything else. A bundler that inlined this file
 * somewhere else would otherwise yield a plausible wrong root, and every read below would aim at
 * it; a refusal at module load names the problem instead.
 *
 * Exported so the derivation can be pinned against both layouts without staging either.
 */
export function deriveAppRoot(moduleDir: string): string {
  const resolved = path.resolve(moduleDir);
  const sourceDir = path.dirname(resolved);
  if (path.basename(resolved) !== MODULE_DIR || path.basename(sourceDir) !== SOURCE_DIR) {
    throw new Error(
      `Cannot derive the app root: expected this module under <app>/${SOURCE_DIR}/${MODULE_DIR} ` +
        `or <app>/${BUILD_OUT_DIR}/${SOURCE_DIR}/${MODULE_DIR}, but it is in ${resolved}`,
    );
  }
  const above = path.dirname(sourceDir);
  return path.basename(above) === BUILD_OUT_DIR ? path.dirname(above) : above;
}

/** The directory that holds dist-ts/, plugins/src/ and tools/. */
export const APP_ROOT = deriveAppRoot(__dirname);

/** Built-in plugin sources. Always read from the app tree, whatever PLUGINS_ROOT says. */
export const BUILTIN_SOURCE_ROOT = path.join(APP_ROOT, 'plugins', 'src');

/** A path inside the app tree. For files that ship with the server, never for state. */
export function appPath(...segments: string[]): string {
  return path.join(APP_ROOT, ...segments);
}

// THE TWO WRITABLE LOCATIONS, AND WHY THEIR DEFAULTS FOLLOW THE APP ROOT TOO.
//
// DATA_DIR and PLUGINS_ROOT stay operator-overridable, and the production launchers set them: the
// systemd env file sets both (DATA_DIR=/var/lib/mcp-open-discovery), docker/compose.yml sets
// DATA_DIR, and the image sets PLUGINS_ROOT. What changes is only the UNSET case, which used to
// mean <cwd>/data and <cwd>/plugins and now means <app>/data and <app>/plugins.
//
// For every launcher that ran from the app root those are the same directories, so nothing moves:
// the image's WORKDIR is /home/mcpuser/app, and so is its app root. For a launcher that did not, the
// cwd default was the same bug in a second form. An MCP host starting the server from `/` would
// have it create /data and /plugins at the filesystem root (as root) or fail to (as anyone else),
// and two hosts launching one install from different directories would each get a separate plugin
// database. State that belongs to an installation follows the installation.
//
// The cost, stated in docs/ENVIRONMENT_VARIABLES.md: an app tree the running user cannot write
// needs DATA_DIR (and, for marketplace installs, PLUGINS_ROOT) pointed somewhere writable, which is
// what the systemd unit already does. A RELATIVE value an operator sets is still resolved against
// the working directory, as it always was; only the default moved.

/** DATA_DIR, or `<app>/data` when it is unset. */
export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.DATA_DIR || path.join(APP_ROOT, 'data');
}

/** PLUGINS_ROOT, or `<app>/plugins` when it is unset. */
export function resolvePluginsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.PLUGINS_ROOT || path.join(APP_ROOT, 'plugins');
}

export interface RuntimeRoots {
  appRoot: string;
  builtinSourceRoot: string;
  dataDir: string;
  pluginsRoot: string;
  /** The variables this call set because they were unset. Empty when the operator set both. */
  pinned: string[];
}

/**
 * Write the resolved DATA_DIR and PLUGINS_ROOT defaults into the environment, once, at boot.
 *
 * WHY THE HOST WRITES ITS OWN ENVIRONMENT. The host is not the only reader of these names. The
 * credentials, proxmox, memory-cmdb and marketplace plugins each compute their own fallback,
 * `$DATA_DIR || <cwd>/data`, inside their bundles, and a bundle
 * cannot know where the host is installed: it is built, hashed and signed separately. Left alone,
 * a host started from a foreign directory would keep plugin_store.db under <app>/data while the
 * credential store and the memory database landed under <cwd>/data. Publishing the resolved value
 * the way an operator would, by setting the variable, gives every in-process reader the same
 * answer without editing any bundle.
 *
 * Only an UNSET variable is written; an operator's value is never replaced. Sandboxed plugin
 * children are unaffected: src/sandbox/grants.ts withholds DATA_DIR from them, and PLUGINS_ROOT is
 * not on their allowlist.
 */
export function pinRuntimeRoots(env: NodeJS.ProcessEnv = process.env): RuntimeRoots {
  const pinned: string[] = [];
  if (!env.DATA_DIR) {
    env.DATA_DIR = resolveDataDir(env);
    pinned.push('DATA_DIR');
  }
  if (!env.PLUGINS_ROOT) {
    env.PLUGINS_ROOT = resolvePluginsRoot(env);
    pinned.push('PLUGINS_ROOT');
  }
  return {
    appRoot: APP_ROOT,
    builtinSourceRoot: BUILTIN_SOURCE_ROOT,
    dataDir: resolveDataDir(env),
    pluginsRoot: resolvePluginsRoot(env),
    pinned,
  };
}
