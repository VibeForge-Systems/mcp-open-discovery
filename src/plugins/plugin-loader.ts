import fs from 'fs';
import path from 'path';
import Module from 'module';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { appPath } from '../runtime/app-root';
import { booleanEnv } from '../runtime/boolean-env';
import type { PluginManifestV2, PluginPermissions } from '../types';
import { assertManifestEntryInDist, parseDistHash, verifyDistHashString } from './integrity/dist-hash-v2';
import { validatePluginRootOffThread } from './bundle-verifier';
import { extractDeactivationHook, runDeactivationHook, type DeactivationHook } from './deactivation-hook';
import { assertPluginRootLayout, computeDistHashDetailed } from './integrity/hash-utils';
import { assertHostDependenciesSatisfiable, bindHostDependencies, isDeclaredHostDependency } from './host-dependencies';
import { singleLine } from './manifest-validation';
import { describePermissionDenial } from '../types/tool.types';
import { logText } from '../utils/log-text';

const RESTRICTED_MODULES = ['fs', 'child_process', 'net', 'dgram', 'tls', 'http', 'https', 'dns'] as const;

function isRelativeRequest(request: string): boolean {
  return (
    request.startsWith('./') || request.startsWith('../') || request.startsWith('/') || request.startsWith('file:')
  );
}

function isCoreModule(request: string): boolean {
  // Normalised, because Module.builtinModules lists bare names only: 'node:fs' is a perfectly
  // valid way to require a core module and is NOT in that array. Answering false for it made the
  // runtime guard treat a core module as an external dependency — the wrong rule, and a message
  // naming the wrong problem.
  return Module.builtinModules.includes(normalizeModuleRequest(request));
}

/**
 * Strip the node: scheme so a specifier can be compared against a bare module name.
 *
 * `node:fs` and `fs` are the same module. Any check that compares the raw request against a list
 * of bare names silently exempts the prefixed form.
 */
function normalizeModuleRequest(request: string): string {
  return request.replace(/^node:/, '');
}

/**
 * Which RESTRICTED core module this specifier actually reaches, or null.
 *
 * THE HOLE THIS CLOSES, and it defeated the permission model outright. Both the static scan and
 * the runtime guard compared the RAW specifier against RESTRICTED_MODULES, which holds bare names.
 * So:
 *
 *   require('fs')             -> matched, blocked.
 *   require('fs/promises')    -> NOT matched. And because Module.builtinModules DOES contain
 *                                'fs/promises', it then passed the external-dependency gate as a
 *                                core module — allowed unconditionally, with no permission needed.
 *   require('node:fs')        -> NOT matched, and NOT reported as core, so it fell through to the
 *                                external-dependency rules instead.
 *
 * A plugin declaring no fs permission could therefore read and write the filesystem — on a server
 * whose data directory holds the encrypted credential store. Submodules of a restricted module are
 * the module: fs/promises is fs.
 *
 * Splitting on '/' is deliberate and does not over-block. An npm package named `fs-extra` yields
 * 'fs-extra', not 'fs'; a scoped package yields '@scope'. Only a true submodule of a restricted
 * core module resolves to that module's name.
 */
function restrictedCoreModuleOf(request: string): (typeof RESTRICTED_MODULES)[number] | null {
  const root = normalizeModuleRequest(request).split('/')[0] ?? '';
  return RESTRICTED_MODULES.includes(root as (typeof RESTRICTED_MODULES)[number])
    ? (root as (typeof RESTRICTED_MODULES)[number])
    : null;
}

/**
 * The restricted core modules this `permissions` block admits, and the ONLY statement of that
 * mapping. Both advisory mechanisms call it: the static scan and the `Module._load` guard.
 *
 * WHY IT IS A FUNCTION AND NOT TWO COPIES. It used to be two copies, and they were verbatim
 * identical in a way that made a manifest field mean something it did not say:
 *
 *     if (permissions.fsRead || permissions.fsWrite) { allow('fs'); }
 *
 * written out at the scan site and again at the guard site. `fs` is ONE module and it carries
 * `writeFileSync`, `appendFileSync`, `mkdirSync` and `rmSync`, so the OR made the two booleans
 * interchangeable: either one alone admitted the whole module. MEASURED against the loader as it
 * then stood, with a synthetic bundle that writes a file while it registers:
 *
 *   {fsRead:true, fsWrite:false}  LOADED, wrote the file
 *   {fsRead:false, fsWrite:true}  LOADED, wrote the file
 *   {} (control)                  REFUSED
 *
 * A reviewer reading `{ fsRead: true, fsWrite: false }` off a manifest concluded the plugin could
 * not write. It could. `fsWrite` has been deleted from `PluginPermissions` rather than made real,
 * because there is no mechanism here that could make it real — see the type's header for the
 * argument and testing/test_plugin_fs_permission_semantics.js for what is pinned.
 *
 * THERE IS ONE FILESYSTEM PERMISSION AND ITS NAME IS NARROWER THAN WHAT IT GRANTS: `fsRead` admits
 * the whole `fs` module, writes included. Renaming it to `fs` is named debt, because it changes
 * the manifest format; the PluginPermissions header in manifest.types.ts says what has to move.
 *
 * NOT A BOUNDARY, at either call site. Both callers document their own gaps, and neither runs in a
 * routed tier at all.
 */
export function restrictedModulesAllowedBy(permissions: PluginPermissions): Set<string> {
  const allowed = new Set<string>();

  if (permissions.network) {
    ['net', 'dns', 'http', 'https', 'tls'].forEach((moduleName) => allowed.add(moduleName));
  }
  if (permissions.fsRead) {
    allowed.add('fs');
  }
  if (permissions.exec) {
    allowed.add('child_process');
  }

  // `dgram` is deliberately absent, and no field can add it: RESTRICTED_MODULES lists it and this
  // vocabulary has no way to declare an intent to open a UDP socket. Alongside that, the shipped
  // `snmp` plugin shells out to snmpget/snmpwalk and declares `exec` — a strictly larger permission
  // than a UDP socket would be. Whether the missing field is WHY it shells out is not recorded
  // anywhere in this tree, so it is not asserted here; the two facts are stated and left adjacent.
  // Pinned as a documented-open case, not as a boundary.
  return allowed;
}

function getCapabilityNames(values: string[] | undefined): Set<string> {
  return new Set(values ?? []);
}

function getGlobalDependencyAllowlist(): Set<string> | null {
  try {
    // Ships in the app tree (the image copies tools/plugins/ beside dist-ts/), so it is read from there.
    const allowFile = appPath('tools', 'plugins', 'allowlist-deps.json');
    if (!fs.existsSync(allowFile)) {
      return null;
    }

    const raw = JSON.parse(fs.readFileSync(allowFile, 'utf8')) as unknown;
    if (Array.isArray(raw)) {
      return new Set(raw.filter((value): value is string => typeof value === 'string'));
    }
    if (raw && typeof raw === 'object') {
      const record = raw as { allow?: unknown; dependencies?: unknown };
      if (Array.isArray(record.allow)) {
        return new Set(record.allow.filter((value): value is string => typeof value === 'string'));
      }
      if (Array.isArray(record.dependencies)) {
        return new Set(record.dependencies.filter((value): value is string => typeof value === 'string'));
      }
    }
  } catch {}

  return null;
}

function validateDependencyPolicy(manifest: PluginManifestV2): void {
  const policy = manifest.dependenciesPolicy ?? 'bundled-only';
  const allowRuntimeDeps = booleanEnv('PLUGIN_ALLOW_RUNTIME_DEPS');
  const strictIntegrity = booleanEnv('STRICT_INTEGRITY');

  if (policy === 'external-allowed' && !allowRuntimeDeps) {
    throw new Error('Plugin expects external dependencies but runtime deps are disabled');
  }

  if (policy === 'external-allowlist' && !allowRuntimeDeps) {
    throw new Error('external-allowlist policy requires PLUGIN_ALLOW_RUNTIME_DEPS=true');
  }

  if (policy === 'sandbox-required' && !booleanEnv('SANDBOX_AVAILABLE')) {
    throw new Error("dependenciesPolicy 'sandbox-required' but SANDBOX_AVAILABLE=false");
  }

  if ((manifest.externalDependencies?.length ?? 0) > 0 && policy === 'bundled-only') {
    throw new Error("externalDependencies provided but dependenciesPolicy is 'bundled-only'");
  }

  if (policy === 'external-allowlist' && strictIntegrity) {
    const missingIntegrity = (manifest.externalDependencies ?? []).filter((dependency) => {
      return !dependency.integrity && !(Array.isArray(dependency.integrities) && dependency.integrities.length > 0);
    });
    if (missingIntegrity.length > 0) {
      throw new Error(
        `STRICT_INTEGRITY: ${missingIntegrity.length} allowlisted externalDependencies missing integrity`,
      );
    }
  }
}

/**
 * ADVISORY AUTHOR-TIME LINT. NOT A SECURITY CONTROL, AND NOTHING SHOULD DESCRIBE IT AS ONE.
 *
 * A regex over the *.js/*.cjs/*.mjs text in dist/. It catches a careless restricted import and says
 * so before the plugin loads, which is worth having and is the whole of what it is for. It does not
 * stop a plugin that does not want to be stopped:
 *
 *   - it is TEXT MATCHING, so any specifier it cannot spell is invisible to it. Six spellings of
 *     `require('fs')` — a backtick, a space before the paren, a comment, a hex escape, string
 *     concatenation, `import e from"fs"` — walk straight past it;
 *   - it reads only files whose EXTENSION is .js/.cjs/.mjs, while `require()` will execute a file
 *     with any extension at all. A payload in dist/p.dat is never opened;
 *   - it says nothing about dynamic `import()` or `worker_threads`, which are not `require()`.
 *
 * Eleven such escapes are demonstrated by testing/test_plugin_sandbox_escapes.js, which is opt-in
 * because they are known rather than because they are unimportant. The thing that actually refuses
 * them is Node's permission model in the sandbox child (src/sandbox/), measured by
 * testing/test_sandbox_escape_containment.js — and this function is NOT on that path: the child
 * requires the bundle with no scan, because containment there is the operating system's job.
 *
 * Keep it, keep it honest, and do not let a caller treat a clean scan as a permission budget.
 */
function staticSecurityScan(distDir: string, manifest: PluginManifestV2): void {
  const permissions = manifest.permissions ?? {};
  const allowedModules = restrictedModulesAllowedBy(permissions);
  const policy = manifest.dependenciesPolicy ?? 'bundled-only';

  const violations: string[] = [];
  const allowNative = booleanEnv('PLUGIN_ALLOW_NATIVE');

  function walk(directory: string): void {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !/\.(m?js|cjs|js)$/i.test(entry.name)) {
        continue;
      }

      const source = fs.readFileSync(fullPath, 'utf8');
      const relativePath = path.relative(distDir, fullPath).replace(/\\/g, '/');

      for (const restrictedModule of RESTRICTED_MODULES) {
        const escaped = restrictedModule.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // Matches fs, node:fs, fs/promises and node:fs/promises alike. The exact-literal version
        // matched only the first, so a submodule specifier walked past this scan AND past the
        // runtime guard — see restrictedCoreModuleOf.
        const specifier = `(?:node:)?${escaped}(?:/[^'"]*)?`;
        if (!allowedModules.has(restrictedModule)) {
          if (new RegExp(`require\\(\\s*['"]${specifier}['"]\\s*\\)`).test(source)) {
            violations.push(`${restrictedModule} import in ${relativePath}`);
          }
          if (new RegExp(`from\\s+['"]${specifier}['"]`).test(source)) {
            violations.push(`${restrictedModule} import in ${relativePath}`);
          }
        }
      }

      if (!allowNative && /require\(\s*['"][^'"]+\.node['"]\s*\)/i.test(source)) {
        violations.push(`native addon (.node) require in ${relativePath} (PLUGIN_ALLOW_NATIVE=false)`);
      }

      if (policy === 'sandbox-required') {
        if (/\beval\s*\(/.test(source)) {
          violations.push(`eval() usage in ${relativePath}`);
        }
        if (/new\s+Function\s*\(/.test(source)) {
          violations.push(`new Function() usage in ${relativePath}`);
        }
      }
    }
  }

  walk(distDir);

  if (violations.length > 0) {
    throw new Error(`Security scan failed: ${violations.join('; ')}`);
  }
}

const MAX_LISTED_NAMES = 20;

function listNames(names: string[]): string {
  const shown = names.slice(0, MAX_LISTED_NAMES).map((name) => singleLine(name));
  return names.length > shown.length ? `${shown.join(',')},(and ${names.length - shown.length} more)` : shown.join(',');
}

function reconcileCapabilities(manifest: PluginManifestV2, captured: CapturedRegistrations): void {
  if (!manifest.capabilities) {
    return;
  }

  // Both names read before either is used, so an unrecognised alias is refused even when the other
  // name is already on.
  const strictCapabilitiesPrimary = booleanEnv('STRICT_CAPABILITIES');
  const strictCapabilitiesAlias = booleanEnv('PLUGIN_STRICT_CAPABILITIES');
  const strictCapabilities = strictCapabilitiesPrimary || strictCapabilitiesAlias;
  const declared = {
    tools: getCapabilityNames(manifest.capabilities.tools),
    resources: getCapabilityNames(manifest.capabilities.resources),
    prompts: getCapabilityNames(manifest.capabilities.prompts),
  };
  const actual = {
    tools: new Set(captured.tools.map((tool) => tool.name)),
    resources: new Set(captured.resources.map((resource) => resource.name)),
    prompts: new Set(captured.prompts.map((prompt) => prompt.name)),
  };

  const diff = (left: Set<string>, right: Set<string>) => ({
    missing: [...left].filter((value) => !right.has(value)),
    extra: [...right].filter((value) => !left.has(value)),
  });

  const toolDiff = diff(declared.tools, actual.tools);
  const resourceDiff = diff(declared.resources, actual.resources);
  const promptDiff = diff(declared.prompts, actual.prompts);

  if (
    toolDiff.missing.length === 0 &&
    toolDiff.extra.length === 0 &&
    resourceDiff.missing.length === 0 &&
    resourceDiff.extra.length === 0 &&
    promptDiff.missing.length === 0 &&
    promptDiff.extra.length === 0
  ) {
    return;
  }

  // One line whatever the names hold: they come from the plugin, on both sides of the comparison.
  const message =
    `[Plugin Loader] Capability mismatch for '${singleLine(manifest.name)}': ` +
    `tools missing=${listNames(toolDiff.missing)} extra=${listNames(toolDiff.extra)} ` +
    `resources missing=${listNames(resourceDiff.missing)} extra=${listNames(resourceDiff.extra)} ` +
    `prompts missing=${listNames(promptDiff.missing)} extra=${listNames(promptDiff.extra)}`;

  if (strictCapabilities) {
    throw new Error(message);
  }

  console.warn(message);
}

type ModuleLoad = (this: unknown, request: string, parent: NodeModule | undefined, isMain: boolean) => unknown;
/** Throws when the plugin that owns `parentFile` may not require `request`. Ignores any other file. */
type LoadCheck = (request: string, parentFile: string) => void;

const activeLoadChecks = new Set<LoadCheck>();
let restoreModuleLoad: (() => void) | null = null;

/**
 * Run `check` on every require() until the returned function is called.
 *
 * ONE PATCH, SHARED. Two activations can overlap, because createPlugin is awaited. When each saved and
 * restored Module._load on its own, the one that finished last put back the other's patch, and that
 * plugin's rules then applied for as long as the process ran.
 */
function guardModuleLoads(check: LoadCheck): () => void {
  if (!restoreModuleLoad) {
    const target = Module as unknown as { _load: ModuleLoad };
    const originalLoad = target._load;
    target._load = function patchedLoad(request, parent, isMain) {
      const parentFile = parent?.filename ?? '';
      for (const activeCheck of activeLoadChecks) {
        activeCheck(request, parentFile);
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    restoreModuleLoad = () => {
      target._load = originalLoad;
    };
  }
  activeLoadChecks.add(check);
  return () => {
    activeLoadChecks.delete(check);
    if (activeLoadChecks.size === 0) {
      restoreModuleLoad?.();
      restoreModuleLoad = null;
    }
  };
}

/**
 * ADVISORY AUTHOR-TIME LINT, the second of two. NOT A SECURITY CONTROL.
 *
 * Installs a `Module._load` patch, runs `createPlugin`, and removes the patch in its finally block.
 * The window is the problem and it is not fixable from here:
 *
 *   - the patch is NOT installed while the entry module's own top level runs — importPluginModule
 *     happens first — so a handle grabbed at top level is never seen;
 *   - it is long gone by the time a TOOL HANDLER runs, which is where a plugin that wanted to hide
 *     would do its work;
 *   - it patches CommonJS `Module._load` only. Dynamic `import()`, ESM `import`, and worker threads
 *     never touch it, so it cannot see them even inside its window.
 *
 * It is genuinely useful for catching an honest mistake early, and testing/test_plugin_sandbox_escapes.js
 * has a control proving it still does. It is not a boundary. See staticSecurityScan above for where
 * the real refusal lives.
 */
async function runCreatePluginWithRuntimeGuards(
  server: McpServer,
  rootDir: string,
  manifest: PluginManifestV2,
  createPlugin: (server: McpServer, services?: { pluginManager: unknown; pluginDb: unknown }) => Promise<void> | void,
): Promise<CapturedRegistrations> {
  const captured: CapturedRegistrations = { tools: [], resources: [], prompts: [] };
  const proxy = createCaptureProxy(server, captured);
  const pluginRoot = path.resolve(rootDir);
  const policy = manifest.dependenciesPolicy ?? 'bundled-only';
  const allowRuntimeDeps = booleanEnv('PLUGIN_ALLOW_RUNTIME_DEPS');
  const strictIntegrity = booleanEnv('STRICT_INTEGRITY');
  const allowNative = booleanEnv('PLUGIN_ALLOW_NATIVE');
  const permissions = manifest.permissions ?? {};
  // The SAME mapping the static scan uses, resolved through the same function. They were two
  // hand-written copies, and the copy is how `fsWrite` came to mean `fsRead` at both sites without
  // either one saying so.
  //
  // ONE CALL SITE IS NOT A GUARANTEE, so this does not claim to be one. Nothing here detects a
  // future re-duplication: inlining correct copies of this mapping at both sites passes every
  // suite, because what is pinned is the BEHAVIOUR at each site, not the number of places the
  // mapping is written. A copy that also drifts is caught; a faithful copy is not.
  const allowedRestrictedModules = restrictedModulesAllowedBy(permissions);
  const externalAllowlist = new Set((manifest.externalDependencies ?? []).map((dependency) => dependency.name));
  const globalAllowlist = getGlobalDependencyAllowlist();

  const checkLoad: LoadCheck = (request, parentFile) => {
    if (!parentFile.startsWith(pluginRoot + path.sep)) {
      return;
    }
    // Resolve to the restricted ROOT first. Comparing the raw specifier let fs/promises and
    // node:fs straight through — see restrictedCoreModuleOf.
    const restrictedRoot = restrictedCoreModuleOf(request);
    if (restrictedRoot && !allowedRestrictedModules.has(restrictedRoot)) {
      throw new Error(
        `Plugin '${manifest.name}' attempted to require restricted core module '${request}' ` +
          `(resolves to '${restrictedRoot}') without the matching permission`,
      );
    }

    if (/\.node$/i.test(request) && !allowNative) {
      throw new Error(`Native addon requires are disabled (PLUGIN_ALLOW_NATIVE=false): ${request}`);
    }

    // A declared host dependency is not an external runtime dependency: verifyPluginBundle has
    // already checked it against the host's list, its version and PLUGIN_ALLOW_NATIVE, and the
    // resolve hook in host-dependencies.ts hands back the host's own copy.
    if (!isCoreModule(request) && !isRelativeRequest(request) && !isDeclaredHostDependency(manifest, request)) {
      if (!allowRuntimeDeps) {
        throw new Error(`External dependency '${request}' denied (PLUGIN_ALLOW_RUNTIME_DEPS disabled)`);
      }

      if (policy !== 'external-allowed' && policy !== 'external-allowlist' && policy !== 'sandbox-required') {
        throw new Error(`External dependency '${request}' denied by dependenciesPolicy='${policy}'`);
      }

      if ((policy === 'external-allowlist' || policy === 'sandbox-required') && !externalAllowlist.has(request)) {
        throw new Error(`External dependency '${request}' not in manifest.externalDependencies allowlist`);
      }

      if (globalAllowlist && !globalAllowlist.has(request)) {
        const message = `External dependency '${request}' not in global allowlist`;
        if (strictIntegrity) {
          throw new Error(message);
        }
        console.warn(`[Plugin Loader] ${message}`);
      }
    }
  };

  const release = guardModuleLoads(checkLoad);
  try {
    // Hand the plugin the host modules THIS PROCESS HAS ALREADY LOADED, rather than letting it
    // require() them out of <cwd>/dist-ts at tool-call time. Those requires were what dragged
    // better-sqlite3 and the whole host build into marketplace's and registry-tools' permission
    // budgets — an addon requirement they inherited rather than needed.
    //
    // FIRST-PARTY ONLY. This used to be unconditional, with a comment observing that a plugin
    // "that does not take a second argument ignores it" — true of the nine builtins that do not
    // declare the parameter, and no constraint at all on a plugin that does. Declaring a second
    // parameter is one character of JavaScript.
    //
    // Resolved lazily and tolerantly still: a plugin that does not take a second argument ignores
    // whatever arrives, so the one-argument authoring API is unchanged either way.
    await createPlugin(proxy, hostServicesFor(rootDir, manifest));
  } finally {
    release();
  }

  reconcileCapabilities(manifest, captured);
  return captured;
}

/**
 * The host modules to hand THIS bundle: the real ones for a first-party builtin, undefined for
 * anything else.
 *
 * WHAT IS BEING WITHHELD, precisely. `getHostServices()` returns the `plugin-manager` and
 * `plugin-db` MODULES, by reference — not a narrowed surface, so every export both files have,
 * `install()` among them. A plugin holding that reference can call
 * `install(itsOwnDirectory, { isBuiltin: true })`: `resolvePluginRoot` looks for a builtin root
 * under plugins/src, gets null because the name is not a real builtin, and falls through to the
 * extraction record — the plugin's own directory. The row then claims builtin status while
 * pointing at attacker-controlled bytes, and `isBuiltin` is the column the tier decision reads
 * (plugin-tier.ts rule 4), so a plugin that got in once could opt itself out of containment.
 *
 * SCOPE IT HONESTLY: this is not currently exploitable and escalates nothing. It needs a
 * third-party plugin already running in-process, which is already arbitrary code execution as the
 * service account, and nothing on the live deployment installs anything but builtins. It matters
 * because it removes a primitive a future tier would otherwise have to defend against.
 *
 * AND IT IS NOT A BARRIER TO IN-PROCESS CODE, which nothing running in this process could be. The
 * modules stay reachable: a bundle can `require` the manager out of the build tree itself, and this
 * very function is exported and will answer for whatever `rootDir` and `manifest` a caller invents,
 * so an in-process caller that names a builtin directory gets the same objects back. The predicate
 * is read off the plugin-manager module object too, whose properties in-process code can overwrite
 * ahead of a later load. What this removes is the LOADER'S OWN HANDOUT — the reference arriving
 * unasked, through the authoring API, at every plugin the host loads. Turning that into a boundary
 * needs the bundle to run somewhere this process cannot reach, which is what tier 3 is for.
 *
 * TRUST IS DERIVED FROM THE DIRECTORY, NEVER FROM `isBuiltin`. Gating on that flag would hand the
 * modules to precisely the plugin that lied about it — the row is written by `install()`, and
 * `install()` is the thing being protected — so `loadAndRegisterPlugin`'s own `options.isBuiltin`
 * is deliberately not passed in here. What is consulted instead is how a builtin is actually
 * identified on disk: `findBuiltinPluginRoot` is the function the manager resolves roots with
 * (`resolvePluginRoot`) and the one it hands to the tier decision and to the grant computation
 * (`plugin-tier-runtime.ts` passes it as `resolvePluginRoot: deps.builtinRootFor`), and its answer
 * is `<deployment>/plugins/src/<name>` or null. It is not the only statement of the rule in the
 * tree: `grants.ts`'s `defaultPluginRootResolver` restates it — its own comment admits as much —
 * and that default is what a `SandboxSupervisor` built without an injected resolver computes grants
 * through. Calling the manager's function here is what keeps this decision from becoming a THIRD
 * copy, not a claim that the second one does not exist. The question asked here is therefore the
 * same one plugin-tier.ts rule 5 asks — is the directory we are about to EXECUTE the builtin
 * directory for this manifest's name? — and it is asked by calling that function rather than by
 * restating the rule, so the two cannot drift.
 *
 * A bundle cannot write that answer. `install()` extracts under `<PLUGINS_ROOT>/.installed/<id>`,
 * held there by `assertContainedIn`; no install path can place bytes under plugins/src. The
 * comparison is lexical, like the resolvers it mirrors, and realpath would add nothing: planting a
 * symlink at `plugins/src/<name>` needs write access to the host's own source tree, and code with
 * that has already won by a shorter route.
 *
 * Withholding is not logged. The two consumers announce their own fallback loudly (see their
 * host-adapter), which is the message an operator can act on; a line here would fire on every load
 * of every plugin that never wanted the modules in the first place.
 */
export function hostServicesFor(
  rootDir: string,
  manifest: PluginManifestV2,
): { pluginManager: unknown; pluginDb: unknown } | undefined {
  const services = getHostServices();
  if (!services) {
    return undefined;
  }

  const builtinRootFor = (services.pluginManager as { findBuiltinPluginRoot?: (pluginName: string) => string | null })
    .findBuiltinPluginRoot;
  if (typeof builtinRootFor !== 'function') {
    // Deny, and say so. This cannot happen today; it can only start happening if the manager's
    // export is renamed, and a rename that silently downgraded every plugin to the fallback would
    // look like a permission-budget regression with no cause anyone could see.
    console.warn(
      '[Plugin Loader] plugin-manager exposes no findBuiltinPluginRoot; ' +
        'no plugin can be shown to be first-party, so host services are withheld from all of them.',
    );
    return undefined;
  }

  // `typeof !== 'string'` rather than `=== null`, so "not a builtin" in any shape — null, or an
  // undefined a future resolver returns — denies rather than reaching path.resolve with it.
  const builtinRoot = builtinRootFor(manifest.name);
  if (typeof builtinRoot !== 'string' || path.resolve(rootDir) !== path.resolve(builtinRoot)) {
    return undefined;
  }

  return services;
}

/**
 * The host modules a plugin would otherwise require() out of the build tree.
 *
 * Deliberately lazy and non-fatal. This runs during plugin load, and a host module that cannot be
 * resolved must not turn into a plugin-load failure for the nine plugins that never wanted it —
 * they simply receive undefined and never look at it.
 */
function getHostServices(): { pluginManager: unknown; pluginDb: unknown } | undefined {
  try {
    const pluginManager: unknown = require('./plugin-manager');
    const pluginDb: unknown = require('./db/plugin-db');
    return { pluginManager, pluginDb };
  } catch (error) {
    console.warn(
      `[Plugin Loader] Could not resolve host services to inject: ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        `Plugins needing them will fall back to requiring the host build themselves.`,
    );
    return undefined;
  }
}

export interface CapturedRegistrations {
  tools: Array<{ name: string; config: unknown; handler: unknown }>;
  resources: Array<{ name: string; uriOrTemplate: unknown; metadata: unknown; reader: unknown }>;
  prompts: Array<{ name: string; config: unknown; handler: unknown }>;
}

/**
 * The reversal side of a registration.
 *
 * registerTool/registerResource/registerPrompt each return an SDK handle
 * (RegisteredTool / RegisteredResource / RegisteredPrompt) whose remove() is the
 * only way to take a capability back off a server that is already serving a
 * client. Discarding it makes registration one-way, so deactivate can report
 * success while every connected session keeps the tool.
 */
export interface RegistrationHandle {
  remove(): void;
  /**
   * The SDK's per-capability gate, when the server hands one back.
   *
   * RegisteredTool/RegisteredResource/RegisteredPrompt each carry enable()/disable(), and the SDK
   * ENFORCES the flag on both paths — a disabled tool is filtered out of tools/list AND rejected
   * by tools/call, so it is a real control rather than list cosmetics.
   *
   * Optional for the same reason `handle` itself is nullable: the legacy tool()/resource()/prompt()
   * shims and stub servers in tests return something that is not a RegisteredX. A handle that can
   * be removed but not disabled is not a contradiction, and a caller that cannot disable must
   * REPORT it — the capability is still being served while the operator has been told it is off.
   */
  enable?(): void;
  disable?(): void;
}

/**
 * One registration this process made on one server, and the handle that undoes it.
 *
 * `handle` is null when the server handed something back that cannot be
 * reversed: the legacy `tool()`/`resource()`/`prompt()` shims, a stub server in
 * a test, or a future SDK that stops returning
 * RegisteredTool/RegisteredResource/RegisteredPrompt. That registration is LIVE
 * and irreversible, so it is kept and reported at removal time rather than
 * dropped. Dropping it left the only trace an undercount in
 * registrationsRemoved, a field no caller inspects — silence that would let this
 * whole fix quietly revert to the no-op it replaced.
 */
export interface TrackedRegistration {
  name: string;
  handle: RegistrationHandle | null;
}

/**
 * Handles for one plugin's registrations on ONE server, in registration order.
 *
 * A LIST, not a map keyed by name, because a name is not a unique key. The MCP
 * SDK keys static resources by URI (`_registeredResources[uri]`) and only
 * rejects a duplicate URI, while resource templates live in a separate table
 * keyed by name — so one plugin may legally register 'report' at two URIs and
 * again as a template, and all three succeed. Keyed by name, the later handles
 * overwrote the earlier ones: the earlier registrations survived deactivate,
 * still listed and still readable, with nothing in removalFailures to say so,
 * and re-activation then failed forever with "already registered".
 *
 * Registrations fan out across the template server and every live session
 * server, and each server hands back its own distinct handles — a handle removes
 * the capability from the server that issued it and no other. So this is always
 * per (plugin, server), never shared.
 */
export interface AppliedRegistrations {
  tools: TrackedRegistration[];
  resources: TrackedRegistration[];
  prompts: TrackedRegistration[];
}

export function createAppliedRegistrations(): AppliedRegistrations {
  return { tools: [], resources: [], prompts: [] };
}

// A server may hand back something that is not a removable handle: the legacy
// `tool()`/`resource()`/`prompt()` shims, a stub server in a test, or a future
// SDK that changes the return type. Narrow to what can actually be reversed;
// the caller keeps the null so the un-reversible registration is still reported.
function asRegistrationHandle(value: unknown): RegistrationHandle | null {
  if (value && typeof value === 'object' && typeof (value as { remove?: unknown }).remove === 'function') {
    return value as RegistrationHandle;
  }
  return null;
}

export interface PluginLoadResult {
  captured: CapturedRegistrations;
  applied: AppliedRegistrations;
  /** What the entry exports as `deactivatePlugin`, or null when it exports none. */
  deactivationHook: DeactivationHook | null;
}

type ExtendedMcpServer = McpServer & {
  tool?: (name: string, config: unknown, handler: unknown) => unknown;
  resource?: (name: string, uriOrTemplate: unknown, reader: unknown) => unknown;
  prompt?: (name: string, descriptionOrConfig: unknown, schemaOrHandler: unknown, handler?: unknown) => unknown;
  registerResource?: (name: string, uriOrTemplate: unknown, metadata: unknown, reader: unknown) => unknown;
  registerPrompt?: (name: string, config: unknown, handler: unknown) => unknown;
};

function normalizePromptConfig(descriptionOrConfig: unknown, schemaOrHandler: unknown): unknown {
  if (typeof descriptionOrConfig === 'string') {
    return {
      description: descriptionOrConfig,
      argsSchema: schemaOrHandler,
    };
  }

  return descriptionOrConfig;
}

/**
 * The server a plugin is handed instead of a real one, so its registrations can be captured.
 *
 * EXPORTED FOR THE SANDBOX CHILD, and that is the whole reason it is not private. The child hosting
 * process (src/sandbox/child-host.ts) drives `createPlugin` exactly as this file does, and it must
 * intercept the SAME set of registration methods: a method captured here but not there is a
 * capability the sandbox silently drops — it would register on the child's own server, work inside
 * the child, and never be advertised to the host, so the plugin would look loaded and serve nothing.
 * That guarantee used to be a copy of this function kept in step by a source-scanning assertion;
 * one definition removes the possibility of drift instead of detecting it.
 */
export function createCaptureProxy(server: McpServer, captured: CapturedRegistrations): McpServer {
  return new Proxy(server, {
    get(target, property, receiver) {
      if (property === 'registerTool') {
        return (name: string, config: unknown, handler: unknown) => {
          captured.tools.push({ name, config, handler });
          return true;
        };
      }

      if (property === 'tool') {
        return (name: string, config: unknown, handler: unknown) => {
          captured.tools.push({ name, config, handler });
          return true;
        };
      }

      if (property === 'registerResource') {
        return (name: string, uriOrTemplate: unknown, metadata: unknown, reader: unknown) => {
          captured.resources.push({ name, uriOrTemplate, metadata, reader });
          return true;
        };
      }

      if (property === 'resource') {
        return (name: string, uriOrTemplate: unknown, reader: unknown) => {
          captured.resources.push({ name, uriOrTemplate, metadata: { uri: uriOrTemplate }, reader });
          return true;
        };
      }

      if (property === 'registerPrompt') {
        return (name: string, config: unknown, handler: unknown) => {
          captured.prompts.push({ name, config, handler });
          return true;
        };
      }

      if (property === 'prompt') {
        return (name: string, descriptionOrConfig: unknown, schemaOrHandler: unknown, handler?: unknown) => {
          const promptHandler = handler ?? schemaOrHandler;
          const promptConfig = handler
            ? normalizePromptConfig(descriptionOrConfig, schemaOrHandler)
            : descriptionOrConfig;
          captured.prompts.push({ name, config: promptConfig, handler: promptHandler });
          return true;
        };
      }

      return Reflect.get(target, property, receiver);
    },
  }) as McpServer;
}

function resolvePluginEntry(rootDir: string, manifest: PluginManifestV2, distFiles?: ReadonlySet<string>): string {
  // The integrity hash only covers <rootDir>/dist. The manifest.entry must therefore be
  // "dist/" + p, byte for byte, for a path p that passes the dist path rules and — when the dist
  // set was just walked, i.e. for every bundle that is not a built-in — is one of its files
  // (MANIFEST_ENTRY_INVALID otherwise). So the module required is a file the verified hash covers,
  // named exactly as the hash named it.
  assertManifestEntryInDist(manifest.entry, distFiles);
  // Containment, kept as defence in depth: the rule above already excludes absolute paths, dot
  // segments and anything outside dist/, so neither of these can fire on an entry it accepted.
  if (path.isAbsolute(manifest.entry)) {
    throw new Error(`Plugin entry must be a relative path, got absolute: ${manifest.entry}`);
  }

  const distDir = path.resolve(rootDir, 'dist');
  const entryPath = path.resolve(rootDir, manifest.entry);
  const containmentPrefix = distDir + path.sep;
  if (entryPath !== distDir && !entryPath.startsWith(containmentPrefix)) {
    throw new Error(
      `Plugin entry escapes the hash-verified dist/ directory: ${manifest.entry} (resolved ${entryPath})`,
    );
  }

  if (!fs.existsSync(entryPath)) {
    throw new Error(`Plugin entry not found: ${entryPath}`);
  }
  return entryPath;
}

/**
 * Verify a bundle on disk and return the entry path, WITHOUT loading it.
 *
 * THE SANDBOX PATH'S ONLY CHANCE TO SEE THE BUNDLE. `src/sandbox/child-host.ts` states as a fact
 * that "the host verifies the bundle before it names the path" — the child is handed a rootDir and
 * reads the manifest itself, so if the host does not run these checks nobody does. Before this
 * export existed the checks were reachable only from inside `loadAndRegisterPlugin`, which the
 * routed path never calls.
 *
 * What this restores for a sandboxed plugin: the manifest-version check, the dist-hash check for a
 * non-builtin, the dependency policy, the entry-path containment guard, and the static scan.
 *
 * Two checks in `loadAndRegisterPlugin` are deliberately NOT restored here and must be recorded
 * rather than left silent:
 *   - `reconcileCapabilities` — compensated. `plugin-manager` still reconciles the capability rows
 *     against the child's own advertisement after activation, which is better evidence than the
 *     manifest was.
 *   - the `Module._load` runtime lint — an in-process lint of what the plugin requires. In the
 *     child, `--permission` supersedes it: the lint reports what a module asked for, the permission
 *     model refuses it.
 *
 * `loadAndRegisterPlugin` calls this too, so the host path and the sandbox path cannot drift.
 */
export function verifyPluginBundle(
  rootDir: string,
  manifest: PluginManifestV2,
  // `boolean | undefined` rather than a bare optional, because `loadAndRegisterPlugin` forwards its
  // OWN optional straight through and `exactOptionalPropertyTypes` (tsconfig.strict.json, and a
  // blocking push-stage check) refuses an explicit `undefined` against `?: boolean`. Writing the
  // union is the honest signature: "absent" and "present and undefined" mean the same thing here,
  // and both mean not-a-builtin.
  options: { isBuiltin?: boolean | undefined } = {},
): string {
  return acceptPluginBundle(rootDir, manifest, options, validatePluginRoot(rootDir, manifest, !options.isBuiltin));
}

/** verifyPluginBundle for the in-process path, with the whole-tree part of it off the main thread. */
async function verifyPluginBundleOffThread(
  rootDir: string,
  manifest: PluginManifestV2,
  options: { isBuiltin?: boolean | undefined },
): Promise<string> {
  // A built-in is not hashed and its dist/ is small, so a thread would cost more than it saves.
  if (options.isBuiltin) {
    return verifyPluginBundle(rootDir, manifest, options);
  }
  return acceptPluginBundle(rootDir, manifest, options, await validatePluginRootOffThread(rootDir, manifest));
}

function acceptPluginBundle(
  rootDir: string,
  manifest: PluginManifestV2,
  options: { isBuiltin?: boolean | undefined },
  distFiles: ReadonlySet<string> | undefined,
): string {
  // Before any of the plugin's code runs, and on both placements: a declared host dependency this
  // host cannot honour is refused here by name rather than as a require() failure at import.
  assertHostDependenciesSatisfiable(manifest, { isBuiltin: options.isBuiltin });
  return resolvePluginEntry(rootDir, manifest, distFiles);
}

/**
 * Everything checked about a bundle root before any of its code is required. Returns the walked
 * dist set for a bundle that is not a built-in, so the entry can be checked against it, and
 * undefined for a built-in, which is not walked.
 *
 * For a bundle that is not a built-in, in this order:
 *   1. the STORED manifest's dist.hash is classified (activation reads manifest_json from the
 *      database row, not from disk). A retired v1 value is refused by name, with what to do
 *      about it, before anything is walked: it can never match, and reporting it as a mismatch
 *      would send an operator hunting for corruption that is not there;
 *   2. the root holds exactly mcp-plugin.json and dist/, nothing beside them;
 *   3. dist/ is walked under the path and tree rules;
 *   4. the computed value must equal the stored one exactly.
 * A refusal throws before resolvePluginEntry and before require(), so no plugin code runs; boot
 * collects the failure (plugin-registry initialize) and carries on with the other plugins.
 *
 * Built-in plugins are compiled from in-repo source at build time, so their committed hash is
 * self-referential and not byte-stable across build environments, and their root is a source
 * tree with src/ and tsconfig.json beside dist/ — all four steps are skipped for them. The entry
 * rule, dependency policy and static scan always run.
 */
export function validatePluginRoot(
  rootDir: string,
  manifest: PluginManifestV2,
  verifyHash = true,
): ReadonlySet<string> | undefined {
  if (manifest.manifestVersion !== '2') {
    throw new Error(`Unsupported manifest version for ${manifest.name}: ${manifest.manifestVersion}`);
  }

  const distDir = path.join(rootDir, 'dist');
  let distFiles: ReadonlySet<string> | undefined;
  if (verifyHash) {
    const subject = `plugin ${manifest.name}@${manifest.version}`;
    parseDistHash(manifest.dist?.hash, {
      subject,
      v1Remedy:
        'It was installed under the retired v1 dist-hash format; uninstall it and install the re-signed release.',
    });
    assertPluginRootLayout(rootDir);
    const walked = computeDistHashDetailed(distDir);
    verifyDistHashString(manifest.dist.hash, walked.hash, { subject });
    distFiles = new Set(walked.records.map((record) => record.path));
  } else if (!fs.existsSync(distDir)) {
    throw new Error(`dist directory missing for plugin ${manifest.name}`);
  }

  validateDependencyPolicy(manifest);
  staticSecurityScan(distDir, manifest);
  return distFiles;
}

async function importPluginModule(entryPath: string): Promise<Record<string, unknown>> {
  delete require.cache[require.resolve(entryPath)];
  return require(entryPath) as Record<string, unknown>;
}

function extractCreatePlugin(
  moduleExports: Record<string, unknown>,
): (server: McpServer, services?: { pluginManager: unknown; pluginDb: unknown }) => Promise<void> | void {
  const defaultExport = moduleExports.default as { createPlugin?: unknown } | undefined;
  const createPlugin =
    typeof moduleExports.createPlugin === 'function'
      ? (moduleExports.createPlugin as (
          server: McpServer,
          services?: { pluginManager: unknown; pluginDb: unknown },
        ) => Promise<void> | void)
      : typeof defaultExport?.createPlugin === 'function'
        ? (defaultExport.createPlugin as (
            server: McpServer,
            services?: { pluginManager: unknown; pluginDb: unknown },
          ) => Promise<void> | void)
        : null;

  if (!createPlugin) {
    throw new Error('Plugin entry does not export createPlugin(server)');
  }

  return createPlugin;
}

/**
 * The error text as one bounded, single-line string.
 *
 * Upstream error text arrives with newlines in it (a rendered stack, a pasted response body), and a
 * multi-line log entry is a log entry no line-oriented tool can count. The same goes for the fields of
 * a denial, which a sandboxed plugin can fill in itself.
 */
const summariseToolError = (text: string): string => logText(text);

/** `denied` rendered for a log line. The response keeps the structured object; this is a copy. */
function summariseDenial(denied: { code: string; permission?: string; resource?: string }): string {
  return (
    ` [refused: ${logText(denied.code)}` +
    `${denied.permission ? ` permission=${logText(denied.permission)}` : ''}` +
    `${denied.resource ? ` resource=${logText(denied.resource)}` : ''}]`
  );
}

/**
 * The operator-facing summary of a handler RESULT that reported failure, or null if it did not.
 *
 * Reads only what the caller was already sent — the error text and, when the plugin classified one,
 * the denial. Handler ARGUMENTS are deliberately never touched: credentials_add takes a plaintext
 * secret as an argument, so logging args would create an exposure that returning the response does
 * not. Nothing here can print anything the client did not already receive.
 */
function describeErrorResult(result: unknown): string | null {
  if (!result || typeof result !== 'object') {
    return null;
  }
  const candidate = result as { isError?: unknown; content?: unknown; structuredContent?: unknown };
  if (candidate.isError !== true) {
    return null;
  }

  const structured =
    candidate.structuredContent && typeof candidate.structuredContent === 'object'
      ? (candidate.structuredContent as { error?: unknown; denied?: unknown })
      : undefined;

  let message = typeof structured?.error === 'string' ? structured.error : '';
  if (!message && Array.isArray(candidate.content)) {
    const text = (candidate.content as Array<{ type?: unknown; text?: unknown }>).find(
      (entry) => entry && entry.type === 'text' && typeof entry.text === 'string' && entry.text !== '',
    );
    message = typeof text?.text === 'string' ? text.text : '';
  }

  // A refusal the plugin CAUGHT carries its classification in the response and nowhere else; the
  // throw-site log below never sees it, because nothing was thrown. Surface it here or it stays
  // invisible on the path every shipped plugin actually takes.
  const denied = describePermissionDenial(
    structured?.denied && typeof structured.denied === 'object' ? structured.denied : undefined,
  );

  return `${summariseToolError(message || '(no message text)')}${denied ? summariseDenial(denied) : ''}`;
}

/**
 * Apply a previously captured registration set to a server.
 *
 * Exported because capture and apply are independent: a plugin is loaded and
 * captured once, then replayed onto every live session server. The MCP SDK
 * refuses to bind one server to multiple transports, so each connection needs
 * its own server instance carrying the same capabilities.
 *
 * Returns the removal handles for everything it registered. Callers that need
 * to reverse a PARTIAL application (this throws as soon as one registration
 * does — a duplicate tool name, for instance) must pass `into` and keep their
 * own reference to it: it is filled in place as each registration lands, so
 * whatever was applied before the throw is still reachable and removable.
 */
/**
 * Wrap a tool handler so its failures are visible to the OPERATOR, and so a runtime REFUSAL that
 * escapes it is classified instead of surfacing as an anonymous failure.
 *
 * This is the one place every plugin tool handler passes through, on every session, so a plugin
 * written later inherits this without its author doing anything — which is the property that made
 * it worth doing here rather than in each plugin. Eleven plugins each remembering to log is eleven
 * chances to forget, and every future plugin author would inherit the obligation.
 *
 * BOTH failure paths are logged, because both were silent:
 *
 *   RETURNED - `{isError: true}` from a handler that caught its own error. This is what every
 *              shipped plugin does, so in practice it is the only path. The result is inspected and
 *              passed through UNCHANGED; the wire response is not this function's business.
 *   THROWN   - an error the handler let escape. Logged at the throw site and rethrown untouched,
 *              so no existing error behaviour changes shape.
 *
 * LEVELS. Both go to stderr, which is not a style choice: stdout is the MCP stdio transport's
 * framing channel, so console.log/console.debug there would corrupt the protocol. A returned error
 * is an expected, handled outcome (not-found, host unreachable) and gets warn. An error that
 * escapes the handler is a handler defect that reaches the client as a protocol failure, so it gets
 * error. One bounded line each, no stack, no arguments — enough to correlate with the response the
 * caller saw, not enough to bury it.
 */
/**
 * HOW THE HOST OBSERVES A TOOL CALL'S DISCOVERY CLAIMS, without this module knowing anything about
 * claims, OpenTelemetry or HTTP.
 *
 * THE SINK IS A PARAMETER, AND THAT IS THE WHOLE DESIGN. This module is imported by
 * src/sandbox/child-host.ts, so everything reachable from here is reachable inside the
 * `node --permission` child, whose node_modules grant is a measured nine-name list asserted in two
 * independent places and whose environment is a four-name allowlist hashed into a grant
 * fingerprint. An emitter wired in directly would therefore have to be granted to the child, and
 * the child would have to be restarted whenever its configuration changed — for a capability the
 * child has no business performing.
 *
 * Passing it in solves two problems at once, both structurally rather than by convention:
 *
 *   1. NO DOUBLE EMISSION. applyCapturedRegistrations runs in BOTH processes for a routed plugin —
 *      once in the child around the plugin's real handler, once in the host around the
 *      supervisor's proxy closure. The child never receives a sink, so it cannot emit. This is the
 *      same hazard the file documents for classification, answered by construction instead of by
 *      a rule someone has to remember.
 *   2. NOTHING CLAIM-SHAPED ENTERS THE CHILD'S IMPORT GRAPH. The interface is a TYPE, and the
 *      schema fragment arrives as plain data, so this file gains no new import of any kind — not
 *      zod, not an encoder, not an HTTP client.
 */
export interface DiscoveryClaimSink {
  /**
   * Input fields to advertise on every captured tool that declares an input schema, as a raw shape
   * fragment. Supplied as DATA so this module needs no schema library of its own.
   */
  readonly flagShape: Readonly<Record<string, unknown>>;
  /**
   * The same fields built with zod 3, merged instead into a tool whose own shape is zod 3, because
   * the SDK refuses a shape that mixes the two. Every marketplace-built plugin bundles zod 3.
   */
  readonly flagShapeZod3: Readonly<Record<string, unknown>>;
  /** The names to remove from the arguments before the plugin's handler sees them. */
  readonly flagNames: readonly string[];
  /**
   * Called after every tool call that this host wrapped. MUST NOT throw, MUST NOT write to stderr
   * on a successful call, and MUST NOT mutate `result`: a successful call is asserted to be
   * silent, and the result object is asserted to come back by identity.
   */
  observe(event: {
    toolName: string;
    result: unknown;
    flags: Readonly<Record<string, unknown>>;
    /** The SDK's request context, which names the caller when the transport signed them in. */
    extra?: unknown;
    /** When the call began, in epoch milliseconds: nothing it observed can be older. */
    startedAt?: number;
  }): void;
}

/**
 * Puts the permission check in front of one tool handler (src/tool-levels/guard.ts).
 *
 * A PARAMETER FOR THE SAME REASON THE SINK IS ONE: the sandbox child applies registrations too, and it
 * neither knows who is calling nor may decide. A routed call is checked in the host, before it is sent.
 */
export type ToolCallGuard = (toolName: string, handler: unknown, takesArguments: boolean) => unknown;

/** Whether a captured tool declared an input schema. Decides the handler's ARITY — see below. */
function toolDeclaresInputSchema(config: unknown): boolean {
  return Boolean(config && typeof config === 'object' && (config as { inputSchema?: unknown }).inputSchema);
}

/**
 * A captured config with the sink's flag fields merged into its input schema, and whether they were.
 *
 * One edit at one chokepoint, rather than a field added to every plugin's own shape: this function
 * holds every registered tool's schema already, so the flags reach all of them uniformly and no
 * plugin can decline them. Spread, never mutated — the captured config is replayed onto every
 * session server, so writing to it would compound across sessions.
 *
 * TWO FORMS OF SCHEMA, because the SDK takes both:
 *   - a RAW SHAPE (`{ host: z.string() }`, what every built-in passes) gets the flags by spread;
 *   - a SCHEMA, such as `z.object({...})`, gets them through its own `.extend()`, with the flag
 *     fields built in the schema's own major. A spread would copy the schema's internals (`def`,
 *     `type` for zod 4; `_def` and its methods for zod 3) instead of its fields, which the SDK then
 *     refused as a mixed shape or registered with only the flags. `.extend()` keeps the schema's own
 *     settings, strictness and refinements included.
 *
 * A schema with no `.extend()` (a zod 3 `.refine()`, a zod 4-mini object), or whose `.extend()`
 * throws, is registered exactly as declared, without the flags. Its handler then reads no flags
 * either; see applyCapturedRegistrations.
 */
function withClaimFlags(config: unknown, sink: DiscoveryClaimSink): { config: unknown; flagged: boolean } {
  if (!config || typeof config !== 'object') {
    return { config, flagged: false };
  }
  const typed = config as { inputSchema?: unknown };
  const schema = typed.inputSchema;
  if (!schema || typeof schema !== 'object') {
    return { config, flagged: false };
  }
  if (!isSchemaInstance(schema)) {
    const shape = schema as Record<string, unknown>;
    const flags = isZod3Shape(shape) ? sink.flagShapeZod3 : sink.flagShape;
    return { config: { ...typed, inputSchema: { ...shape, ...flags } }, flagged: true };
  }
  const extend = (schema as { extend?: unknown }).extend;
  if (typeof extend === 'function') {
    const flags = '_zod' in schema ? sink.flagShape : sink.flagShapeZod3;
    try {
      return { config: { ...typed, inputSchema: extend.call(schema, flags) as unknown }, flagged: true };
    } catch {
      // Registered as declared, below.
    }
  }
  return { config, flagged: false };
}

/** Whether a value is a zod schema rather than a raw shape: zod 4 carries `_zod`, zod 3 `_def`. */
function isSchemaInstance(value: object): boolean {
  return '_zod' in value || '_def' in value;
}

/** Tools already reported as registered without the flags, so the note is written once each. */
const reportedUnflaggedTools = new Set<string>();

function reportUnflaggedTool(toolName: string): void {
  if (reportedUnflaggedTools.has(toolName)) {
    return;
  }
  reportedUnflaggedTools.add(toolName);
  console.error(
    `[Plugin Loader] Tool ${toolName} declares an input schema with no usable .extend(), so it is ` +
      'registered without the discovery-claim flags (dry_run, batch_id, action_id).',
  );
}

/**
 * Whether a raw shape is zod 3, by the SDK's own test: a zod 4 schema carries `_zod` and a zod 3
 * one does not. Read by duck typing because this module imports no schema library. An empty shape
 * counts as zod 4, which is what the SDK defaults it to.
 */
function isZod3Shape(shape: Record<string, unknown> | undefined): boolean {
  const values = shape && typeof shape === 'object' ? Object.values(shape) : [];
  return values.length > 0 && values.every((value) => !(value && typeof value === 'object' && '_zod' in value));
}

/**
 * Wrap a handler so the host can observe the claims it produced.
 *
 * Composed OUTSIDE classifyRuntimeRefusals rather than folded into it. That function's contract is
 * pinned by a suite — the result returns by identity and a successful call writes nothing — and
 * growing a second responsibility inside it would put both guarantees at the mercy of one edit.
 * Outside, the claims concern can be removed entirely by passing no sink.
 *
 * ARITY IS DECIDED BY THE SCHEMA, NOT BY THE HANDLER. The SDK calls a handler as (args, extra) when
 * a tool declared an input schema and as (extra) when it did not. So for a schema-less tool the
 * first argument is the request context, and destructuring it would both lose its methods and
 * never find a flag. Flags are therefore only ever read from a tool that declared a schema.
 */
function observeDiscoveryClaims(
  toolName: string,
  handler: unknown,
  sink: DiscoveryClaimSink,
  readsFlagsFromFirstArgument: boolean,
  declaresInputSchema: boolean,
): unknown {
  if (typeof handler !== 'function') {
    return handler;
  }
  const original = handler as (...args: unknown[]) => unknown;
  return async function claimObservingHandler(this: unknown, ...args: unknown[]): Promise<unknown> {
    const flags: Record<string, unknown> = {};
    let forwarded = args;
    const first = args[0];
    if (readsFlagsFromFirstArgument && first && typeof first === 'object' && !Array.isArray(first)) {
      const remaining: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(first as Record<string, unknown>)) {
        if (sink.flagNames.includes(key)) {
          flags[key] = value;
        } else {
          remaining[key] = value;
        }
      }
      // A COPY is forwarded, so the plugin never sees a field it did not declare and the object the
      // SDK validated is left exactly as it was.
      forwarded = [remaining, ...args.slice(1)];
    }
    const startedAt = Date.now();
    const result = await original.apply(this, forwarded);
    try {
      // The context's position follows the schema, as the note above says, flags or not.
      sink.observe({ toolName, result, flags, extra: declaresInputSchema ? args[1] : args[0], startedAt });
    } catch (error) {
      // A side channel may never fail a probe that already succeeded. Reported on stderr because
      // silent is worse, and only on the failing path so the asserted success-path silence holds.
      console.error(
        `[Plugin Loader] Discovery-claim observation for ${toolName} failed: ` +
          summariseToolError(error instanceof Error ? error.message : String(error)),
      );
    }
    return result;
  };
}

function classifyRuntimeRefusals(toolName: string, handler: unknown): unknown {
  if (typeof handler !== 'function') {
    return handler;
  }
  const original = handler as (...args: unknown[]) => unknown;
  const loggedName = logText(toolName);
  return async function classifyingHandler(this: unknown, ...args: unknown[]): Promise<unknown> {
    let result: unknown;
    try {
      result = await original.apply(this, args);
    } catch (error) {
      const denied = describePermissionDenial(error);
      if (!denied) {
        // Rethrow UNCHANGED — but not unseen. Before this, an ordinary failure left the process
        // with the caller as its only witness, and the caller is not who operates the server.
        console.error(
          `[Plugin Loader] Tool ${loggedName} threw: ` +
            summariseToolError(error instanceof Error ? error.message : String(error)),
        );
        throw error;
      }
      // Log at the throw site. A refusal the operator cannot see is a refusal nobody can act on,
      // and the client-facing response alone is not somewhere anyone is watching.
      console.warn(
        `[Plugin Loader] Tool ${loggedName} was refused by the runtime: ${logText(denied.code)}` +
          `${denied.permission ? ` permission=${logText(denied.permission)}` : ''}` +
          `${denied.resource ? ` resource=${logText(denied.resource)}` : ''}`,
      );
      const message = error instanceof Error ? error.message : String(error);
      const text =
        denied.resource && !message.includes(denied.resource) ? `${message} (refused: ${denied.resource})` : message;
      // Returned directly rather than falling through to the result inspection below: this refusal
      // has just been logged at the throw site, and logging it twice would double-count it.
      return {
        resultType: 'complete',
        isError: true,
        content: [{ type: 'text', text }],
        structuredContent: { error: text, denied },
      };
    }

    const failure = describeErrorResult(result);
    if (failure !== null) {
      console.warn(`[Plugin Loader] Tool ${loggedName} returned an error: ${failure}`);
    }
    return result;
  };
}

export async function applyCapturedRegistrations(
  server: McpServer,
  captured: CapturedRegistrations,
  into: AppliedRegistrations = createAppliedRegistrations(),
  /**
   * OMITTED BY THE SANDBOX CHILD, and by every existing caller. That is what makes double emission
   * impossible rather than merely discouraged: src/sandbox/child-host.ts calls this function to
   * register the plugin's real handlers and passes three arguments, so a routed tool call is
   * observed exactly once, in the host, around the supervisor's proxy closure.
   */
  sink?: DiscoveryClaimSink,
  /** Outermost, so a refused call reaches neither the plugin nor the claims staging. */
  guard?: ToolCallGuard,
): Promise<AppliedRegistrations> {
  const extendedServer = server as ExtendedMcpServer;

  // THE WRAPPER BELOW DOES TWO JOBS, AND ONLY ONE OF THEM APPLIES ON BOTH PATHS.
  //
  // This function is also how a SANDBOXED plugin reaches a session server: the supervisor turns the
  // child's advertisement into the same CapturedRegistrations shape, with a proxy closure where the
  // plugin's own handler would be, and hands it here unchanged (docs/PLUGIN_SANDBOX_DESIGN.md §5).
  // So `classifyRuntimeRefusals` wraps proxied handlers too, and §3.4 says the host must not
  // classify a second time. It does not: a refusal from a sandboxed plugin was already converted to
  // a structured `denied` RESULT inside the child, while err.code was still a live property, so
  // nothing throws here and the classification branch never fires. The wrapper's other half — the
  // logging — does fire, and must: the child cannot write to the host's log, and a result that
  // arrives already classified is still a failure nobody has been told about.
  //
  // The two paths are therefore not symmetric. In-process plugins are classified AND logged here;
  // sandboxed ones are classified in the child and logged here.

  for (const tool of captured.tools) {
    // Both derived once per tool, because the arity rule and the schema extension have to agree:
    // flags are only advertised on a tool that declared a schema, and only read back from one whose
    // schema actually took them.
    const declaresInputSchema = toolDeclaresInputSchema(tool.config);
    const extended =
      sink && declaresInputSchema ? withClaimFlags(tool.config, sink) : { config: tool.config, flagged: false };
    if (sink && declaresInputSchema && !extended.flagged) {
      reportUnflaggedTool(tool.name);
    }
    const config = extended.config;
    const observed = sink
      ? observeDiscoveryClaims(
          tool.name,
          classifyRuntimeRefusals(tool.name, tool.handler),
          sink,
          extended.flagged,
          declaresInputSchema,
        )
      : classifyRuntimeRefusals(tool.name, tool.handler);
    const handler = guard ? guard(tool.name, observed, declaresInputSchema) : observed;
    if (typeof server.registerTool === 'function') {
      // The plugin tool-definition shapes are structurally compatible with the SDK's
      // registerTool at runtime but don't line up with its generic overloads. Use the
      // sanctioned unknown-bridge cast (narrower and more honest than `as never`) so a future
      // SDK signature change surfaces here instead of being silently swallowed.
      type RegisterToolConfig = Parameters<McpServer['registerTool']>[1];
      type RegisterToolHandler = Parameters<McpServer['registerTool']>[2];
      const handle = server.registerTool(
        tool.name,
        config as unknown as RegisterToolConfig,
        handler as unknown as RegisterToolHandler,
      );
      recordHandle(into.tools, tool.name, handle);
    } else if (typeof extendedServer.tool === 'function') {
      recordHandle(into.tools, tool.name, extendedServer.tool(tool.name, config, handler));
    }
  }

  for (const resource of captured.resources) {
    if (typeof extendedServer.registerResource === 'function') {
      const handle = extendedServer.registerResource(
        resource.name,
        resource.uriOrTemplate,
        resource.metadata,
        resource.reader,
      );
      recordHandle(into.resources, resource.name, handle);
    } else if (typeof extendedServer.resource === 'function') {
      const handle = extendedServer.resource(resource.name, resource.uriOrTemplate, resource.reader);
      recordHandle(into.resources, resource.name, handle);
    }
  }

  for (const prompt of captured.prompts) {
    if (typeof extendedServer.registerPrompt === 'function') {
      recordHandle(
        into.prompts,
        prompt.name,
        extendedServer.registerPrompt(prompt.name, prompt.config, prompt.handler),
      );
    } else if (typeof extendedServer.prompt === 'function') {
      const promptConfig = prompt.config as { description?: unknown; argsSchema?: unknown } | undefined;
      const handle =
        promptConfig &&
        typeof promptConfig === 'object' &&
        ('description' in promptConfig || 'argsSchema' in promptConfig)
          ? extendedServer.prompt(prompt.name, promptConfig.description, promptConfig.argsSchema, prompt.handler)
          : extendedServer.prompt(prompt.name, prompt.config, prompt.handler);
      recordHandle(into.prompts, prompt.name, handle);
    }
  }

  return into;
}

// Append, never replace: two registrations may share a name (see
// AppliedRegistrations), and a registration with no removal handle is still a
// registration that has to be accounted for.
function recordHandle(target: TrackedRegistration[], name: string, returned: unknown): void {
  target.push({ name, handle: asRegistrationHandle(returned) });
}

export async function loadAndRegisterPlugin(
  server: McpServer,
  rootDir: string,
  manifest: PluginManifestV2,
  options: { isBuiltin?: boolean; applied?: AppliedRegistrations } = {},
): Promise<PluginLoadResult> {
  // Accepting the handle table lets the caller own it BEFORE anything is
  // registered, so registrations made before a mid-apply throw are still
  // reversible by the caller that has to clean them up.
  const applied = options.applied ?? createAppliedRegistrations();
  // The same functions verifyPluginBundle runs for the sandbox path, so the two cannot drift apart.
  const entryPath = await verifyPluginBundleOffThread(rootDir, manifest, { isBuiltin: options.isBuiltin });
  // After verification, before the entry is required: the entry's own top level is where a plugin
  // requires its host dependencies (memory-cmdb's store.ts does), and that runs inside the import.
  bindHostDependencies(rootDir, manifest);
  const moduleExports = await importPluginModule(entryPath);
  const createPlugin = extractCreatePlugin(moduleExports);
  const deactivationHook = extractDeactivationHook(moduleExports);
  const captured = await runCreatePluginWithRuntimeGuards(server, rootDir, manifest, createPlugin);
  try {
    await applyCapturedRegistrations(server, captured, applied);
  } catch (error) {
    // createPlugin ran, so there may be something to clean up, and nobody else will hear of the hook.
    const failure = deactivationHook && (await runDeactivationHook(deactivationHook));
    if (failure) {
      console.warn(`[Plugin Loader] The deactivation hook of '${manifest.name}' failed: ${logText(failure)}`);
    }
    throw error;
  }

  return { captured, applied, deactivationHook };
}
