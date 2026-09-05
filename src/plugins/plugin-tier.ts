/**
 * WHICH TIER A PLUGIN RUNS IN. The decision only — nothing is spawned, loaded or activated here.
 *
 * This module is deliberately free of the supervisor, of `plugin-manager`, and of anything that
 * allocates: it answers one question (`host` or `shared-sandbox`) from a manifest, a resolved root
 * and the environment, and returns a REASON with the answer. Separating the decision from the two
 * producers that act on it is what makes the routing testable without a child process, and what
 * makes an operator able to ask "why is this plugin not sandboxed?" and get a sentence back.
 *
 * THE ROLLOUT POSTURE THIS ENCODES, and the measurements behind it:
 *
 *   prompts, openapi-bridge   ROUTED BY DEFAULT. Measured: zero `fs` imports and zero
 *                             readFileSync/writeFileSync in their `src/`. openapi-bridge's only
 *                             reads are spec files, which is exactly what grants.ts's `derivedPaths`
 *                             component and `ensureGrantsCurrent` were built for — routing it is the
 *                             strongest available exercise of the grant machinery, and its failure
 *                             mode (a spec unreadable) surfaces at activation, not at 3am.
 *
 *   zabbix                    OPT-IN. Its filesystem is clean, but it is the one tier plugin that
 *                             makes outbound TLS to internal infrastructure, and the child does NOT
 *                             inherit the host's `execArgv` (docker/Dockerfile runs the host as
 *                             `node --use-system-ca`; no CA bundle path is in `readPaths`). An
 *                             internal CA the host trusts may be refused in the child, and that
 *                             lands at first tool call. It is one env var away for an operator who
 *                             wants it. Passing `--use-system-ca` through the supervisor's
 *                             `extraNodeArgs` was considered and REJECTED: that option's own doc
 *                             says it is "for tests that need the child to be able to do something
 *                             production never grants it", and routing production TLS config through
 *                             a test hook is how a written contract quietly stops meaning anything.
 *
 *   credentials, proxmox      REFUSED BY CODE, not merely defaulted off. See DATA_DIR_BLOCKED.
 *
 * PROMOTION CRITERION, and one half of it has already been met without unblocking anything.
 *
 *   zabbix                  joins the default set when it has been run under the sandbox against a
 *                           real endpoint with its TLS behaviour recorded as a measurement. Its
 *                           environment is no longer part of the problem: `ZABBIX_USERNAME`,
 *                           `ZABBIX_PASSWORD` and `ZABBIX_BASE_URL` are in the shared-tier grant's
 *                           env allowlist whenever this deployment routes it (grants.ts,
 *                           `SHARED_TIER_PLUGIN_ENV_READS`), so opting it in no longer fails at
 *                           first tool call for want of a credential.
 *
 *   credentials, proxmox    THE CRITERION THIS COMMENT USED TO STATE — "when a write-grant
 *                           component lands in `buildNodeArgs` and is measured" — IS NOW
 *                           SATISFIED, and it did not unblock them. `buildNodeArgs` emits
 *                           `--allow-fs-write=` per write path and `ComputeGrantsOptions.writePaths`
 *                           is where a $DATA_DIR grant would go. DATA_DIR_BLOCKED still refuses
 *                           both, because the write grant was never the only blocker and is no
 *                           longer the binding one: the shared tier is ONE process with no
 *                           co-tenant isolation (PLUGIN_SANDBOX_DESIGN.md §9). Routing
 *                           `credentials` would put the decrypted credential store in the same heap
 *                           as openapi-bridge, whose job is parsing specifications somebody else
 *                           wrote, and would mean handing that heap `MCP_CREDS_KEY` — which
 *                           grants.ts withholds from every routed cell for exactly that reason.
 *                           The remaining criterion is per-tenant isolation, the step-4 container
 *                           work, and no flag or grant in this file can stand in for it.
 */

import path from 'path';

import { SHARED_TIER_PLUGINS } from '../sandbox/grants';
import type { PluginManifestV2 } from '../types';
import { createLogger } from '../utils';

const logger = createLogger('PLUGIN_TIER');

export type PluginTierName = 'host' | 'shared-sandbox';

export interface PluginTierDecision {
  tier: PluginTierName;
  /**
   * Why. Every `host` arm carries a DISTINCT string.
   *
   * Not decoration: "this plugin is not sandboxed" has six different causes here, and four of them
   * are an operator's configuration while two are a property of the deployment. A single shared
   * reason would send someone to edit an env var when the real answer is that the bundle root moved.
   */
  reason: string;
}

/**
 * A plugin was NAMED for the shared tier and cannot be served there.
 *
 * A distinct type because the answer is never "fall back to in-process". §6 spends its whole
 * argument removing the property that containment is advisory; a plugin an operator explicitly
 * configured to be sandboxed, that cannot be sandboxed, must be visibly refused — never quietly
 * uncontained.
 */
export class SandboxTierUnsupportedError extends Error {
  constructor(
    readonly pluginName: string,
    message: string,
  ) {
    super(message);
    this.name = 'SandboxTierUnsupportedError';
  }
}

/**
 * Shared-tier plugins that a routed deployment would BREAK, measured.
 *
 * `buildNodeArgs` (grants.ts) emits `--allow-fs-read=` per read path and `--allow-fs-write=` per
 * write path. THE GRANT MODEL HAS A WRITE COMPONENT; the shipped configuration issues no write
 * path, so the argv still carries no `--allow-fs-write` at all and the measurement below is
 * unchanged. A child spawned under the real computed grant set returns ERR_ACCESS_DENIED for
 * `mkdirSync`, for `writeFileSync`, for reading `mcp_creds_store.json`, and even for
 * `existsSync($DATA_DIR)` — measured on node v22.22.1, where all four throw rather than returning
 * a falsy answer, `existsSync` included.
 *
 * Both of these plugins touch that directory on the CALL path, not at import: `credentials` through
 * creds-crypto/store, and `proxmox` because its client reads the credential store on every call.
 * Routing either one is not a risk to be weighed — it is a measured outage of credential storage
 * and of every proxmox tool, on a server that is live, and it surfaces at first tool call rather
 * than at a healthy-looking boot.
 *
 * So this is a refusal with a named error rather than a default-off flag, because a default-off
 * flag still lets one env-var typo cause that outage.
 */
const DATA_DIR_BLOCKED: readonly string[] = Object.freeze(['credentials', 'proxmox']);

/** The tier's tenants when the operator has said nothing. See the header for why these two. */
const DEFAULT_ROUTED: readonly string[] = Object.freeze(['prompts', 'openapi-bridge']);

const TIER_ENV_VAR = 'MCPOD_SANDBOX_TIER';

interface RoutedMemo {
  raw: string | undefined;
  names: readonly string[];
}

let routedMemo: RoutedMemo | null = null;

/**
 * Drop the memo.
 *
 * Exists for two callers: a suite that exercises several `MCPOD_SANDBOX_TIER` values in one
 * process, and a future configuration-reload hook. NOT called on the activation path — see
 * routedPluginNames() for why the answer is frozen while a child is running.
 */
export function resetRoutedPluginNamesCache(): void {
  routedMemo = null;
}

function parseRouted(raw: string | undefined): readonly string[] {
  const value = (raw ?? '').trim();

  if (value === '' || value.toLowerCase() === 'default') {
    // THE DEFAULT IS NOW THE TIER, and this line is where the sandbox got real tenants. It landed
    // only once `stopPluginSandbox()` was wired into `stopServer` and into `startServer`'s failure
    // path — before that, routing by default meant a startup failure could leave a live child, and
    // main.ts sets `process.exitCode` rather than calling `process.exit`, so a clean `exit 1` would
    // have become a permanent hang. `off` remains one env var away for an operator who wants the
    // previous behaviour back.
    return DEFAULT_ROUTED;
  }
  if (value.toLowerCase() === 'off') {
    return Object.freeze([]);
  }
  if (value.toLowerCase() === 'all') {
    const withheld = SHARED_TIER_PLUGINS.filter((name) => DATA_DIR_BLOCKED.includes(name));
    if (withheld.length > 0) {
      // 'all' is a shorthand, not an explicit naming, so it is honoured minus what is measured to
      // break — but never silently. An operator who asked for everything is entitled to be told
      // exactly what they did not get and why.
      logger.warn('MCPOD_SANDBOX_TIER=all withheld plugins that the shared-tier grant cannot serve', {
        withheld,
        reason:
          'the shared tier is ONE process with no co-tenant isolation, so the decrypted ' +
          'credential store under $DATA_DIR that they read would sit in the same heap as ' +
          'openapi-bridge, and MCP_CREDS_KEY is withheld from every routed cell, so they could ' +
          'not decrypt that store there in any case. Issuing a $DATA_DIR write path would not ' +
          'change either answer',
      });
    }
    return Object.freeze(SHARED_TIER_PLUGINS.filter((name) => !DATA_DIR_BLOCKED.includes(name)));
  }

  const named = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  for (const name of named) {
    if (DATA_DIR_BLOCKED.includes(name)) {
      throw new SandboxTierUnsupportedError(
        name,
        `${name} cannot be served by the shared tier, and a missing write grant is not the ` +
          'reason. The tier is ONE process with no co-tenant isolation, so the decrypted ' +
          `credential store under $DATA_DIR that ${name} reads would sit in the same heap as ` +
          'openapi-bridge, whose job is parsing specifications somebody else wrote; and ' +
          'MCP_CREDS_KEY is withheld from every routed cell (SANDBOX_ENV_WITHHELD in ' +
          'sandbox/grants.ts), so it could not decrypt that store there in any case. Issuing a ' +
          '$DATA_DIR write path would not change either answer — the remaining criterion is ' +
          'per-tenant isolation.',
      );
    }
    if (!SHARED_TIER_PLUGINS.includes(name)) {
      throw new SandboxTierUnsupportedError(
        name,
        `${name} is not a shared-tier plugin. ${TIER_ENV_VAR} selects a subset of: ` +
          `${SHARED_TIER_PLUGINS.join(', ')}.`,
      );
    }
  }

  return Object.freeze(named);
}

/**
 * Which plugins this deployment routes into the shared sandbox.
 *
 * MEMOISED ON THE RAW ENVIRONMENT VALUE. The grant set is computed from this list at spawn, and
 * Node cannot widen a running process's permissions — so an answer that drifted after the child
 * existed would route a plugin into a sandbox whose grant does not cover it, surfacing as a
 * permission refusal that reads like a sandbox bug. Keying the memo on the raw string means a
 * process whose environment never changes (every real one) gets one frozen answer, while a suite
 * that sets the variable deliberately is not lied to.
 *
 * An illegal name is NOT memoised: it throws on every call, so a misconfiguration cannot be
 * swallowed by having been asked once already.
 */
export function routedPluginNames(): readonly string[] {
  const raw = process.env[TIER_ENV_VAR];
  if (routedMemo && routedMemo.raw === raw) {
    return routedMemo.names;
  }
  const names = parseRouted(raw);
  routedMemo = { raw, names };
  return names;
}

export interface ResolvePluginTierInput {
  manifest: PluginManifestV2;
  isBuiltin: boolean;
  /** The root `plugin-manager` has already resolved and will SEND to the child. */
  rootDir: string;
  /** The manager's own builtin resolver — the same function the grant set is computed with. */
  builtinRootFor: (pluginName: string) => string | null;
}

/**
 * Decide the tier. Six ordered rules; the first that matches wins.
 *
 * RULE 5 IS THE EACCES FIX AS CODE, and is the one worth reading twice. The grant is computed with
 * `resolvePluginRoot: findBuiltinPluginRoot`, so the sandbox is granted the BUILTIN tree. The tier
 * admits `shared-sandbox` only when the root that will be SENT to the child equals the root the
 * grant was COMPUTED from. A plugin whose row resolves through an extraction record instead — the
 * same name, a different directory — is demoted to the host, which is behaviour-preserving; routing
 * it would produce an ERR_ACCESS_DENIED on `mcp-plugin.json` that reads like a sandbox bug rather
 * than like the configuration mismatch it is.
 */
export function resolvePluginTier(input: ResolvePluginTierInput): PluginTierDecision {
  const routed = routedPluginNames();

  if (routed.length === 0) {
    return { tier: 'host', reason: `sandbox routing disabled by ${TIER_ENV_VAR}` };
  }
  if (!SHARED_TIER_PLUGINS.includes(input.manifest.name)) {
    return { tier: 'host', reason: 'not in the shared tier' };
  }
  if (!routed.includes(input.manifest.name)) {
    return { tier: 'host', reason: 'in the shared tier but not routed by this deployment' };
  }
  if (!input.isBuiltin) {
    return { tier: 'host', reason: 'installed bundles resolve outside the shared tier grant' };
  }

  const grantedRoot = input.builtinRootFor(input.manifest.name);
  if (grantedRoot === null || path.resolve(input.rootDir) !== path.resolve(grantedRoot)) {
    return {
      tier: 'host',
      reason: `resolved root ${input.rootDir} is outside the granted builtin tree`,
    };
  }

  return { tier: 'shared-sandbox', reason: 'builtin bundle root is inside the shared tier grant' };
}

/** Exposed so a suite can assert the refusal set rather than restate it. */
export function dataDirBlockedPluginNames(): readonly string[] {
  return DATA_DIR_BLOCKED;
}

/** Exposed so a suite can assert the default set rather than restate it. */
export function defaultRoutedPluginNames(): readonly string[] {
  return DEFAULT_ROUTED;
}
