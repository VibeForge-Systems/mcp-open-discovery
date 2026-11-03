'use strict';

// STAGE A COPY OF THIS SERVER'S APP TREE SOMEWHERE ELSE, so a suite can control what that tree holds.
//
// The host finds its own files (built-in plugin sources, schema.sql, the dependency allowlist) from
// the location of its compiled modules: src/runtime/app-root.ts derives the app root from its own
// __dirname. The working directory plays no part, so a suite can no longer get a different builtin
// tree by changing directory. It has to run modules that LIVE in a different tree, and this helper
// builds one:
//
//   <root>/dist-ts/          a COPY of this checkout's host build
//   <root>/node_modules      a symlink to the FULLY RESOLVED node_modules
//   <root>/plugins/src/      a copy of the shipped builtins, only when `builtins: true`
//   <root>/tools/plugins/    a copy of the dependency allowlist, only when `builtins: true`
//
// Both filesystem choices are the ones testing/helpers/routed_builtin_fixture.js measured:
//
//   dist-ts is COPIED, not symlinked. Node resolves __dirname from the module's REALPATH, so a
//   symlinked <root>/dist-ts would derive the real checkout as its app root and the staging would
//   be a no-op. (~4 MB.)
//
//   node_modules is linked to its realpath, so a sandbox child's grant set (a path and its
//   realpath) covers every link in the chain.
//
// Builtins are COPIED too when requested, rather than linked, for the same __dirname reason
// applied to plugin code: a linked plugins/src would resolve its realpath back into the checkout,
// outside the staged app root that the sandbox grants are computed from.

const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Build an app tree at `root` (which must exist and be empty) and return its key paths.
 *
 * @param {string} root
 * @param {{ builtins?: boolean }} [options] `builtins: true` also copies plugins/src and tools/plugins
 */
function stageAppTree(root, options = {}) {
  const dist = path.join(REPO_ROOT, 'dist-ts');
  if (!fs.existsSync(path.join(dist, 'src', 'main.js'))) {
    throw new Error(`${dist} has no host build. Run npm run build:ts first.`);
  }
  fs.cpSync(dist, path.join(root, 'dist-ts'), { recursive: true });
  fs.symlinkSync(fs.realpathSync(path.join(REPO_ROOT, 'node_modules')), path.join(root, 'node_modules'), 'dir');

  if (options.builtins) {
    fs.cpSync(path.join(REPO_ROOT, 'plugins', 'src'), path.join(root, 'plugins', 'src'), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, 'tools', 'plugins'), path.join(root, 'tools', 'plugins'), { recursive: true });
  }

  return {
    root,
    entry: path.join(root, 'dist-ts', 'src', 'main.js'),
    builtinSourceRoot: path.join(root, 'plugins', 'src'),
    /** A host module inside THIS tree, so a suite gets the app root the staged tree derives. */
    modulePath: (...parts) => path.join(root, 'dist-ts', 'src', ...parts),
  };
}

module.exports = { stageAppTree, REPO_ROOT };
