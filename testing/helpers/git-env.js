'use strict';

// THE ENVIRONMENT A SUITE HANDS TO git, SHARED SO TWO SUITES ASKING git ABOUT ONE TREE AGREE.
//
// A git hook exports variables that tell git which repository, index or configuration to use
// (GIT_DIR, GIT_INDEX_FILE, and `git -c ...` exports GIT_CONFIG_PARAMETERS). A suite that runs git
// from inside a hook inherits them, so git can answer about another tree or with another config.
// They are removed before git runs, so git finds the repository from the root it is run in. Every
// suite that calls git takes this list from here: two hand-kept copies drifted once, and a
// GIT_CONFIG_COUNT that reached one suite's `check-ignore` and not the other's walk made them
// disagree about the same file.

/** Variables that tell git which repository, index or configuration to use. */
const GIT_LOCATION_VARS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_PREFIX',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
]);

/** A copy of `env` (default process.env) without GIT_LOCATION_VARS. */
function gitEnv(env = process.env) {
  const out = { ...env };
  for (const key of GIT_LOCATION_VARS) delete out[key];
  return out;
}

module.exports = { GIT_LOCATION_VARS, gitEnv };
