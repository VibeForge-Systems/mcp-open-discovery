import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

// Flat config. Non-type-checked recommended rules (fast, no cross-tsconfig project graph),
// tuned for a strict:false CommonJS TypeScript project with intentional escape-hatch casts.
export default tseslint.config(
  {
    ignores: [
      'dist/',
      'dist-ts/',
      'plugins/**/dist/',
      'plugins/builtin/',
      'node_modules/',
      'coverage/',
      // Agent worktrees live here. Each is a full checkout of this repository,
      // so without this eslint lints a second, stale copy of the tree and
      // reports findings against files that are not in the working tree at all.
      // Observed on 2026-07-31: `lint` failed on a leftover
      // .claude/worktrees/<id>/src/plugins/plugin-loader.ts while the real
      // source was clean. It is gitignored, but flat config does not read
      // .gitignore — that has to be declared here.
      '.claude/',
      '**/*.js',
      '**/*.d.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    // Baseline rules for the whole project. Empty catch blocks are used intentionally for
    // best-effort cleanup, and some regex escapes are defensive — keep those from being hard
    // errors so lint stays useful rather than a wall of style noise.
    rules: {
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-useless-escape': 'warn',
      // New in ESLint 10's recommended set: a `throw` inside a `catch` must carry the caught
      // error as `{ cause }` or the original stack is lost.
      //
      // THIS IS 'error' BECAUSE 'warn' DEMONSTRABLY DID NOT HOLD. It was set to 'warn' to keep
      // one pre-existing violation visible — plugins/src/openapi-bridge/src/config.ts, whose
      // JSON.parse catch re-threw a descriptive Error carrying only err.message and dropped the
      // SyntaxError's character position, the one fact that makes a malformed
      // OPENAPI_BRIDGE_CONFIG debuggable. `lint` is a BLOCKING commit gate, so a warning kept
      // the gate green and the loss shipped and sat. The last violation is now fixed and the
      // tree is at zero, so the rule blocks: a regression has to be argued for, not merely
      // scrolled past.
      'preserve-caught-error': 'error',
    },
  },
  {
    files: ['src/**/*.ts', 'plugins/src/**/src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      // Dynamic require() is used intentionally (e.g. plugin-loader loads plugin entry modules
      // by resolved path, which cannot be a static import).
      '@typescript-eslint/no-require-imports': 'off',
      // TypeScript's own checker handles undefined identifiers; the ESLint core rule does not
      // understand TS ambient/global types and produces false positives on .ts files.
      'no-undef': 'off',
      'no-console': 'off',
    },
  },
  {
    // Standalone .mjs helper scripts run under Node with its globals.
    files: ['scripts/**/*.mjs', '*.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
      },
    },
    rules: {
      'no-undef': 'off',
    },
  },
  {
    // The signing tool and its providers: plain CommonJS that Node runs as it is, with no build step.
    files: ['scripts/sign-plugin/**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'writable',
        process: 'readonly',
        __dirname: 'readonly',
        Buffer: 'readonly',
        SharedArrayBuffer: 'readonly',
        Atomics: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    // Test files are plain CommonJS node scripts: require() is correct and node globals apply.
    files: ['testing/**/*.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        require: 'readonly',
        module: 'readonly',
        exports: 'writable',
        process: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        global: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      'no-undef': 'off',
    },
  },
);
