'use strict';

// ASK THE CHILD WHAT IT LOADED, RATHER THAN ASKING ITS package.json.
//
// Preloaded into the sandbox child with `--require`. On exit it writes every key of `require.cache`
// to stderr behind a marker, so a suite can regenerate CHILD_RUNTIME_PACKAGES from the process that
// actually ran instead of from a list somebody maintained by eye. That is the whole reason the
// nine-package grant in src/sandbox/grants.ts is defensible: it is a measurement with a way to
// re-take it.
//
// WHY stderr AND NOT A FILE. The child runs under `--permission` with no write grant of any kind —
// there is none in the model, and this must not become the reason one is invented. stderr is
// already the child's own channel (child-host.js takes stdout away from everything but the
// transport), and the supervisor already reads it.
//
// WHY `exit` AND NOT AFTER BOOT. The hazard this exists for is the package required LATE — on an
// error branch, or at first tool call. A snapshot taken at boot cannot see one. Taken at exit,
// after the suite has driven activation, a real call and a real refusal, it can.
//
// THIS FILE IS TEST-ONLY AND MUST NEVER BE GRANTED TO A PRODUCTION CHILD. A suite that preloads it
// grants its own path explicitly; computeSharedTierGrants does not know it exists.

const fs = require('fs');

/** The marker a suite greps for. Distinctive enough not to collide with plugin output on stderr. */
const REQUIRE_CACHE_MARKER = '@@MCPOD_REQUIRE_CACHE@@';
const REQUIRE_CACHE_END = '@@MCPOD_REQUIRE_CACHE_END@@';

process.on('exit', () => {
  try {
    fs.writeSync(2, `\n${REQUIRE_CACHE_MARKER}${JSON.stringify(Object.keys(require.cache))}${REQUIRE_CACHE_END}\n`);
  } catch (error) {
    // Reported rather than swallowed: a suite that sees no marker must be able to tell "the probe
    // failed" from "the child never exited", and those two demand different fixes.
    fs.writeSync(
      2,
      `\n${REQUIRE_CACHE_MARKER}ERROR:${String((error && error.message) || error)}${REQUIRE_CACHE_END}\n`,
    );
  }
});

module.exports = { REQUIRE_CACHE_MARKER, REQUIRE_CACHE_END };
