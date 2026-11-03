/**
 * HOST-PROVIDED DEPENDENCIES — the one way a packaged plugin uses a package it does not vendor.
 *
 * WHY THIS EXISTS. memory-cmdb's packaged bundle used to vendor better-sqlite3, compiled addon
 * included. A compiled addon is built for ONE Node ABI and ONE libc: the committed bundle carried
 * `node_register_module_v127` (Node 22) linked against glibc. The first CI run on Node 24 (ABI 137)
 * caught it — testing/test_blessed_build_is_content_addressed.js saw the blessed build pack the
 * runner's ABI-137 binary into a bundle the repository holds at ABI 127 — and the same bundle is what
 * the marketplace imports and redistributes, where it cannot load on Node 24, on musl (the
 * node:24-alpine image), or on arm64. package.json admits all three: engines.node is
 * "^22.15.0 || >=24", which is open-ended, so no set of binaries built ahead of time can cover it.
 *
 * THE RULE. A bundle never carries a compiled addon. For the packages on the list below, the bundle
 * DECLARES the dependency in `hostDependencies` and the host binds the plugin's `require()` of it to
 * the host's OWN copy. That copy is right for the running ABI and libc by construction: the host
 * opens its plugin store with it at boot (src/plugins/db/plugin-db.ts), so a host whose copy does not
 * load never gets as far as loading a plugin. The bundle is then pure JavaScript, byte-identical on
 * every Node and platform the host supports, which is what lets the content-addressing suite mean the
 * same thing on every runner.
 *
 * WHAT THE DECLARATION COSTS, said out loud. A declaring plugin is coupled to the host's MAJOR
 * version of the package. A host that moves better-sqlite3 to 13.x refuses every bundle declaring
 * ^12 — at verify, by name, before any of the plugin's code runs — until the bundle is republished.
 * That is the right failure: loud, early, and attributable, instead of a TypeError inside a tool
 * handler hours later. It is also the coupling the builtins have always had: an in-repo plugin under
 * plugins/src resolves the host's node_modules by plain directory walk.
 *
 * NOT A SANDBOX, and not a permission. The binding hands a plugin a native module that can open any
 * file the server's user can, which no manifest `permissions` flag describes. That was equally true
 * of the vendored addon, only less visibly: the declaration makes it reviewable, and for an
 * INSTALLED plugin it is refused unless the operator set PLUGIN_ALLOW_NATIVE — the flag whose whole
 * meaning is "native code may run on behalf of a plugin". Builtins are exempt for the reason the
 * dist-hash and signature checks exempt them: they are compiled from in-repo source.
 *
 * SCOPE OF THE BINDING. It covers CommonJS `require()` — which is how the loader loads every plugin
 * (`require(entryPath)`) and what tsc emits for plugins/src — from files inside a root that DECLARED
 * the name. A root that did not declare it resolves exactly as before, so an undeclared plugin
 * installed outside the application tree still gets MODULE_NOT_FOUND: the binding never widens
 * resolution for anyone who did not ask, in writing, in a manifest the operator can read.
 */

import fs from 'fs';
import Module, { createRequire } from 'module';
import path from 'path';

import type { HostDependency, PluginManifestV2 } from '../types';

/**
 * The packages a host binds instead of a bundle vendoring them.
 *
 * EVERY ENTRY IS A NATIVE ADDON THE HOST ITSELF LOADS AT BOOT, and that is the whole admission test.
 * A pure-JavaScript dependency belongs in the bundle (docs/PLUGIN_AUTHORING.md, Packaging Rules):
 * sharing one would couple plugins to the host's version for no portability gain. A native package
 * the host does not itself load would be bound to a copy nothing has proved loads on this host.
 *
 * plugins/scripts/build-blessed-plugins.js carries the same list as HOST_BOUND_PACKAGES (it is plain
 * CommonJS and runs before dist-ts/ exists, so it cannot import this file);
 * testing/test_host_dependencies.js fails if the two disagree.
 */
export const HOST_PROVIDED_DEPENDENCIES: readonly string[] = Object.freeze(['better-sqlite3']);

const HOST_PROVIDED = new Set(HOST_PROVIDED_DEPENDENCIES);

/**
 * Resolves from THIS file, which sits in the host build beside plugin-db — so it resolves to the copy
 * the host opened its store with, and the plugin shares that module instance rather than loading the
 * addon a second time.
 */
const hostRequire = createRequire(__filename);

// `^MAJOR.MINOR.PATCH` with MAJOR >= 1 and nothing else. Caret on a 0.x range means "same minor", a
// different rule; nothing on the list is 0.x, so it is refused rather than half-implemented.
const CARET_RANGE = /^\^([1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function envFlag(name: string): boolean {
  return /^(1|true|yes|on)$/i.test(process.env[name] ?? '');
}

/**
 * Does `version` satisfy the caret `range`? Null when `range` is not one this host accepts.
 *
 * A HOST PRERELEASE NEVER SATISFIES, matching npm semver: `^12.8.0` does not admit `12.9.0-beta.1`.
 * The host's copy is lockfile-pinned, so in practice this only bites a deliberate prerelease pin, and
 * a deliberate prerelease is exactly what a published bundle should not silently bind to.
 *
 * The builder carries a copy of this function (satisfiesCaret in build-blessed-plugins.js) and
 * testing/test_host_dependencies.js drives both through one table, so they cannot disagree quietly.
 */
export function satisfiesCaret(version: string, range: string): boolean | null {
  const wanted = CARET_RANGE.exec(range);
  if (!wanted) {
    return null;
  }
  const have = RELEASE_VERSION.exec(version);
  if (!have) {
    return false;
  }
  const [, wantMajor, wantMinor, wantPatch] = wanted.map(Number) as [number, number, number, number];
  const [, haveMajor, haveMinor, havePatch] = have.map(Number) as [number, number, number, number];
  if (haveMajor !== wantMajor) {
    return false;
  }
  if (haveMinor !== wantMinor) {
    return haveMinor > wantMinor;
  }
  return havePatch >= wantPatch;
}

/** The version of `name` this host resolves, read from the package's own package.json. */
export function hostDependencyVersion(name: string): string {
  // Not hostRequire.resolve(`${name}/package.json`): a package with an `exports` map that omits
  // ./package.json makes that throw. Walk up from the resolved entry instead.
  let directory = path.dirname(hostRequire.resolve(name));
  for (;;) {
    const candidate = path.join(directory, 'package.json');
    if (fs.existsSync(candidate)) {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { name?: unknown; version?: unknown };
      if (parsed.name === name && typeof parsed.version === 'string') {
        return parsed.version;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new Error(`Cannot read the host's version of ${name}: no package.json names it above its entry`);
    }
    directory = parent;
  }
}

/** The declared list, shape-checked. Throws on anything the schema would refuse. */
function declaredHostDependencies(manifest: PluginManifestV2): HostDependency[] {
  const raw = (manifest as { hostDependencies?: unknown }).hostDependencies;
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new Error(`Plugin '${manifest.name}': hostDependencies must be an array`);
  }
  const seen = new Set<string>();
  return raw.map((entry: unknown, index) => {
    const record = entry as { name?: unknown; version?: unknown } | null;
    if (!record || typeof record.name !== 'string' || typeof record.version !== 'string') {
      throw new Error(`Plugin '${manifest.name}': hostDependencies[${index}] must be { name, version } strings`);
    }
    if (seen.has(record.name)) {
      throw new Error(`Plugin '${manifest.name}': hostDependencies names '${record.name}' twice`);
    }
    seen.add(record.name);
    return { name: record.name, version: record.version };
  });
}

/**
 * Refuse a manifest whose host dependencies this host cannot honour. Runs inside verifyPluginBundle,
 * so before any of the plugin's code is required and on both the host and the routed path.
 */
export function assertHostDependenciesSatisfiable(
  manifest: PluginManifestV2,
  options: { isBuiltin?: boolean | undefined } = {},
): void {
  const declared = declaredHostDependencies(manifest);
  if (declared.length === 0) {
    return;
  }

  for (const { name, version: range } of declared) {
    if (!HOST_PROVIDED.has(name)) {
      throw new Error(
        `Plugin '${manifest.name}' declares host dependency '${name}', which this host does not provide ` +
          `(host-provided: ${HOST_PROVIDED_DEPENDENCIES.join(', ')}). Vendor it into dist/node_modules instead.`,
      );
    }
    const have = hostDependencyVersion(name);
    const verdict = satisfiesCaret(have, range);
    if (verdict === null) {
      throw new Error(
        `Plugin '${manifest.name}' declares host dependency ${name}@${JSON.stringify(range)}; ` +
          'a host dependency range must be a caret range on a release, ^MAJOR.MINOR.PATCH with MAJOR >= 1',
      );
    }
    if (!verdict) {
      throw new Error(
        `Plugin '${manifest.name}' needs the host's ${name} at ${range}, and this host provides ${have}. ` +
          'Republish the plugin against this host, or run it on a host whose copy matches.',
      );
    }
  }

  if (!options.isBuiltin && !envFlag('PLUGIN_ALLOW_NATIVE')) {
    throw new Error(
      `Plugin '${manifest.name}' binds the host's native ${declared.map((entry) => entry.name).join(', ')} ` +
        'addon, and native code is disabled for installed plugins (PLUGIN_ALLOW_NATIVE=false). ' +
        'Set PLUGIN_ALLOW_NATIVE=true to permit it.',
    );
  }
}

/**
 * The routed tier has no binding: the sandbox child resolves inside its own grant and never sees this
 * module's hook. Refusing here names the cause; letting it through would surface as MODULE_NOT_FOUND
 * (or ERR_ACCESS_DENIED) from inside the child, attributed to nothing.
 */
export function assertNoHostDependencies(manifest: PluginManifestV2, placement: string): void {
  const declared = declaredHostDependencies(manifest);
  if (declared.length > 0) {
    throw new Error(
      `Plugin '${manifest.name}' declares host dependencies (${declared.map((entry) => entry.name).join(', ')}), ` +
        `which are bound in the host tier only and cannot be honoured in ${placement}`,
    );
  }
}

/** The package a bare specifier names: `a`, `a/sub`, `@s/a`, `@s/a/sub`. Null for anything else. */
function packageNameOf(request: string): string | null {
  if (request.length === 0 || request.startsWith('.') || path.isAbsolute(request) || request.startsWith('node:')) {
    return null;
  }
  const parts = request.split('/');
  if (request.startsWith('@')) {
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts[0] ?? null;
}

/** Is `request` a host dependency this manifest declared? Used by the load-time guard. */
export function isDeclaredHostDependency(manifest: PluginManifestV2, request: string): boolean {
  const name = packageNameOf(request);
  if (name === null || !HOST_PROVIDED.has(name)) {
    return false;
  }
  // verifyPluginBundle has already shape-checked the list by the time the guard asks.
  return declaredHostDependencies(manifest).some((entry) => entry.name === name);
}

// Plugin roots that declared host dependencies, keyed by REAL path plus a trailing separator. Node
// reports module filenames as real paths (symlinks resolved), so a key built from a symlinked
// PLUGINS_ROOT would never match a filename and the binding would silently not apply.
const boundRoots = new Map<string, ReadonlySet<string>>();
let hookInstalled = false;

function rootKey(rootDir: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync(rootDir);
  } catch {
    resolved = path.resolve(rootDir);
  }
  return resolved.endsWith(path.sep) ? resolved : resolved + path.sep;
}

function boundNamesFor(filename: string): ReadonlySet<string> | undefined {
  for (const [root, names] of boundRoots) {
    if (filename.startsWith(root)) {
      return names;
    }
  }
  return undefined;
}

type ResolveFilename = (request: string, parent: NodeModule | undefined, isMain: boolean, options?: unknown) => string;

function installResolveHook(): void {
  if (hookInstalled) {
    return;
  }
  const target = Module as unknown as { _resolveFilename: ResolveFilename };
  const original = target._resolveFilename;
  // Module._resolveFilename rather than module.registerHooks: the loader already relies on Module
  // internals (_load, plugin-loader.ts), it behaves identically on every Node in engines, and it is
  // consulted for exactly the CommonJS requires this binding is scoped to.
  target._resolveFilename = function resolveHostDependency(
    this: unknown,
    request: string,
    parent: NodeModule | undefined,
    isMain: boolean,
    options?: unknown,
  ): string {
    if (boundRoots.size > 0 && typeof request === 'string' && parent?.filename) {
      const name = packageNameOf(request);
      if (name !== null && HOST_PROVIDED.has(name) && boundNamesFor(parent.filename)?.has(name)) {
        return hostRequire.resolve(request);
      }
    }
    return original.call(this, request, parent, isMain, options);
  };
  hookInstalled = true;
}

/**
 * Bind `rootDir`'s declared host dependencies to the host's copies. Call AFTER verification and
 * BEFORE the plugin's entry is required: the entry's own top level is where a plugin requires them.
 * Idempotent per root; a later call for the same root replaces the earlier declaration.
 */
export function bindHostDependencies(rootDir: string, manifest: PluginManifestV2): void {
  const names = declaredHostDependencies(manifest)
    .map((entry) => entry.name)
    .filter((name) => HOST_PROVIDED.has(name));
  const key = rootKey(rootDir);
  if (names.length === 0) {
    boundRoots.delete(key);
    return;
  }
  boundRoots.set(key, new Set(names));
  installResolveHook();
}

/** Drop a root's binding. For uninstall and for tests; a stale binding grants nothing new on its own. */
export function unbindHostDependencies(rootDir: string): void {
  boundRoots.delete(rootKey(rootDir));
}
