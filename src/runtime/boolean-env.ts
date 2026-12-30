import { EnvFlagError, ENV_FLAG_ACCEPTED, parseEnvFlag } from './env-flag';

/**
 * EVERY BOOLEAN ENVIRONMENT VARIABLE THE SERVER AND ITS BUILT-IN PLUGINS READ, IN ONE TABLE.
 *
 * The table is where each variable is read, what it defaults to, and which way it moves the
 * server's security posture. Host code reads a flag with `booleanEnv(NAME)` and nothing else, so
 * the host has exactly one read per variable and one default per variable. Built-in plugins are
 * separate bundles that cannot import this file; they call the vendored `parseEnvFlag` with the
 * same name and default, and testing/test_env_flag_parsing.js fails if a plugin's default
 * disagrees with the one written here.
 *
 * EVERY ENTRY IS CHECKED AT BOOT, plugin-owned ones included. `createAppConfig()` calls
 * `assertBooleanEnvFlags()` first, so an unreadable value stops the server before it binds a port,
 * spawns the sandbox child or loads a plugin. Without that, `PLUGIN_ALLOW_NATIVE=ture` would boot
 * cleanly and surface at the first activation that consulted it, and
 * `MCP_ALLOW_RUNTIME_TRUST_ANCHOR=ture` at the first trust-store call, perhaps weeks later.
 *
 * WHAT AN UNRECOGNISED VALUE DOES is the same for every row: the server refuses to start. `effect`
 * does not change that. It is recorded so the refusal can say what was at stake, and so a
 * reviewer adding a row has to decide which way the flag cuts:
 *
 *   enables-protection  on is the safer side. Guessing off would silently drop the protection.
 *   relaxes-protection  off is the safer side. Guessing on would silently open something; guessing
 *                       off would ignore an operator who meant on and wrote it badly.
 *   operational         no security posture either way. Refused anyway: a rule with exceptions is
 *                       a dialect, and per-flag dialects are what this file replaces.
 *
 * Each `read` spells `process.env.NAME` literally so a search for the name finds it, and so
 * test_env_docs_parity's scan sees it. Do not replace the closures with `process.env[name]`.
 */

export type BooleanEnvEffect = 'enables-protection' | 'relaxes-protection' | 'operational';

interface BooleanEnvSpec {
  readonly read: () => string | undefined;
  readonly fallback: boolean;
  readonly effect: BooleanEnvEffect;
}

export const BOOLEAN_ENV_FLAGS = {
  // --- OAuth (src/server.ts, src/runtime/oauth.ts) ---
  OAUTH_ENABLED: { read: () => process.env.OAUTH_ENABLED, fallback: false, effect: 'enables-protection' },
  OAUTH_VALIDATE_ISSUER: {
    read: () => process.env.OAUTH_VALIDATE_ISSUER,
    fallback: true,
    effect: 'enables-protection',
  },
  OAUTH_ALLOW_DEV_TOKENS: {
    read: () => process.env.OAUTH_ALLOW_DEV_TOKENS,
    fallback: false,
    effect: 'relaxes-protection',
  },
  // Start with OAuth on and OAUTH_AUDIENCE unset, accepting a token issued for any resource.
  OAUTH_ALLOW_ANY_AUDIENCE: {
    read: () => process.env.OAUTH_ALLOW_ANY_AUDIENCE,
    fallback: false,
    effect: 'relaxes-protection',
  },
  // Accept a token whose introspection response has no `iss`, which RFC 7662 makes optional.
  OAUTH_ALLOW_MISSING_ISSUER: {
    read: () => process.env.OAUTH_ALLOW_MISSING_ISSUER,
    fallback: false,
    effect: 'relaxes-protection',
  },
  // Read with optionalBooleanEnv: unset, the bind address decides (httpsIsRequired in
  // src/runtime/oauth.ts). The fallback here is what an unset value means on a wide bind.
  OAUTH_REQUIRE_HTTPS: {
    read: () => process.env.OAUTH_REQUIRE_HTTPS,
    fallback: true,
    effect: 'enables-protection',
  },

  // --- Who may reach a transport without signing in (src/server.ts) ---
  HTTP_ALLOW_UNAUTHENTICATED: {
    read: () => process.env.HTTP_ALLOW_UNAUTHENTICATED,
    fallback: false,
    effect: 'relaxes-protection',
  },
  AMQP_ALLOW_GUEST_LOGIN: {
    read: () => process.env.AMQP_ALLOW_GUEST_LOGIN,
    fallback: false,
    effect: 'relaxes-protection',
  },

  // Off, every accepted caller may call every tool (src/tool-levels/).
  MCP_TOOL_LEVELS: { read: () => process.env.MCP_TOOL_LEVELS, fallback: true, effect: 'enables-protection' },

  // --- Plugin trust and loading (src/plugins/plugin-manager.ts, src/plugins/plugin-loader.ts) ---
  REQUIRE_SIGNATURES: { read: () => process.env.REQUIRE_SIGNATURES, fallback: false, effect: 'enables-protection' },
  PLUGIN_REQUIRE_SIGNED: {
    read: () => process.env.PLUGIN_REQUIRE_SIGNED,
    fallback: false,
    effect: 'enables-protection',
  },
  STRICT_CAPABILITIES: { read: () => process.env.STRICT_CAPABILITIES, fallback: false, effect: 'enables-protection' },
  PLUGIN_STRICT_CAPABILITIES: {
    read: () => process.env.PLUGIN_STRICT_CAPABILITIES,
    fallback: false,
    effect: 'enables-protection',
  },
  STRICT_INTEGRITY: { read: () => process.env.STRICT_INTEGRITY, fallback: false, effect: 'enables-protection' },
  // Check a plugin's signature again at each activation, so revoking a key stops what it signed.
  PLUGIN_REVERIFY_AT_ACTIVATION: {
    read: () => process.env.PLUGIN_REVERIFY_AT_ACTIVATION,
    fallback: false,
    effect: 'enables-protection',
  },
  PLUGIN_ALLOW_UNSIGNED_NETWORK: {
    read: () => process.env.PLUGIN_ALLOW_UNSIGNED_NETWORK,
    fallback: false,
    effect: 'relaxes-protection',
  },
  PLUGIN_ALLOW_NETWORK_AUTOACTIVATE: {
    read: () => process.env.PLUGIN_ALLOW_NETWORK_AUTOACTIVATE,
    fallback: false,
    effect: 'relaxes-protection',
  },
  // A plugin download over plain http, which nothing protects on the way.
  PLUGIN_ALLOW_INSECURE_DOWNLOAD: {
    read: () => process.env.PLUGIN_ALLOW_INSECURE_DOWNLOAD,
    fallback: false,
    effect: 'relaxes-protection',
  },
  // A plugin download through the proxy HTTPS_PROXY names. The proxy then resolves the host name, so
  // the address that is connected to is no longer one this server checked.
  PLUGIN_DOWNLOAD_USE_PROXY: {
    read: () => process.env.PLUGIN_DOWNLOAD_USE_PROXY,
    fallback: false,
    effect: 'relaxes-protection',
  },
  PLUGIN_ALLOW_RUNTIME_DEPS: {
    read: () => process.env.PLUGIN_ALLOW_RUNTIME_DEPS,
    fallback: false,
    effect: 'relaxes-protection',
  },
  PLUGIN_ALLOW_NATIVE: { read: () => process.env.PLUGIN_ALLOW_NATIVE, fallback: false, effect: 'relaxes-protection' },
  // Trust the keys this build ships with (src/plugins/integrity/shipped-signing-keys.ts). On, a plugin
  // they signed installs with no key added first; off, the server trusts only what the operator added.
  PLUGIN_TRUST_SHIPPED_KEYS: {
    read: () => process.env.PLUGIN_TRUST_SHIPPED_KEYS,
    fallback: true,
    effect: 'relaxes-protection',
  },
  // An operator assertion that lets a `sandbox-required` plugin load. It creates no sandbox, so
  // turning it on can only widen what loads.
  SANDBOX_AVAILABLE: { read: () => process.env.SANDBOX_AVAILABLE, fallback: false, effect: 'relaxes-protection' },

  // --- Built-in plugins (read inside the plugin bundle; listed here so boot checks them) ---
  // registry-tools: lets MCP callers add and revoke trusted signing keys.
  MCP_ALLOW_RUNTIME_TRUST_ANCHOR: {
    read: () => process.env.MCP_ALLOW_RUNTIME_TRUST_ANCHOR,
    fallback: false,
    effect: 'relaxes-protection',
  },
  // credentials: registers mcp_od_credentials_reveal, which returns stored secrets in plaintext.
  MCP_CREDS_ALLOW_REVEAL: {
    read: () => process.env.MCP_CREDS_ALLOW_REVEAL,
    fallback: false,
    effect: 'relaxes-protection',
  },
  // net-utils: mcp_od_net_wget refuses loopback, link-local and private addresses.
  MCP_OD_FETCH_PUBLIC_ONLY: {
    read: () => process.env.MCP_OD_FETCH_PUBLIC_ONLY,
    fallback: false,
    effect: 'enables-protection',
  },
  // nmap: accepts timing template 5, which can flood a network.
  MCP_OD_NMAP_ALLOW_T5: {
    read: () => process.env.MCP_OD_NMAP_ALLOW_T5,
    fallback: false,
    effect: 'relaxes-protection',
  },
  // memory-cmdb: periodic persistence of the CMDB store.
  MEMORY_AUTO_SAVE: { read: () => process.env.MEMORY_AUTO_SAVE, fallback: true, effect: 'operational' },

  // --- Discovery-claim export (src/server.ts). On ships inventory off this host. ---
  CLAIMS_ENABLED: { read: () => process.env.CLAIMS_ENABLED, fallback: false, effect: 'relaxes-protection' },
  // Export to a collector over plain http on a host other than loopback.
  CLAIMS_ALLOW_INSECURE_HTTP: {
    read: () => process.env.CLAIMS_ALLOW_INSECURE_HTTP,
    fallback: false,
    effect: 'relaxes-protection',
  },
  // Also read by the zabbix plugin: make claims from a server the caller named, marked as such.
  CLAIMS_ALLOW_CALLER_SOURCES: {
    read: () => process.env.CLAIMS_ALLOW_CALLER_SOURCES,
    fallback: false,
    effect: 'relaxes-protection',
  },

  // --- AMQP transport (src/server.ts) ---
  AMQP_ENABLED: { read: () => process.env.AMQP_ENABLED, fallback: true, effect: 'operational' },
  AMQP_AUTO_RECOVERY: { read: () => process.env.AMQP_AUTO_RECOVERY, fallback: true, effect: 'operational' },
  AMQP_EXPONENTIAL_BACKOFF: { read: () => process.env.AMQP_EXPONENTIAL_BACKOFF, fallback: true, effect: 'operational' },
} as const satisfies Record<string, BooleanEnvSpec>;

export type BooleanEnvName = keyof typeof BOOLEAN_ENV_FLAGS;

/**
 * The value of one boolean flag, read now. Throws EnvFlagError on an unrecognised value.
 *
 * Read at the point of use rather than snapshotted at boot, as every one of these flags was
 * before: plugin-manager and plugin-loader consult theirs per install and per activation. Boot has
 * already refused an unrecognised value, so a throw here means the environment changed after
 * boot, and the operation fails rather than guessing.
 */
export function booleanEnv(name: BooleanEnvName): boolean {
  const spec: BooleanEnvSpec = BOOLEAN_ENV_FLAGS[name];
  return parseEnvFlag(name, spec.read(), spec.fallback);
}

/**
 * The same, for a flag whose default is decided elsewhere: null when it is unset or empty, so the
 * caller can tell an operator's choice from none.
 */
export function optionalBooleanEnv(name: BooleanEnvName): boolean | null {
  return BOOLEAN_ENV_FLAGS[name].read()?.trim() ? booleanEnv(name) : null;
}

const EFFECT_PHRASE: Record<BooleanEnvEffect, string> = {
  'enables-protection': 'turns a protection on',
  'relaxes-protection': 'relaxes a protection',
  operational: 'operational',
};

/**
 * The boot gate. Checks every row and throws once, naming every variable that is wrong, so an
 * operator fixes them in one pass rather than one restart per typo.
 */
export function assertBooleanEnvFlags(): void {
  const problems: string[] = [];
  for (const name of Object.keys(BOOLEAN_ENV_FLAGS) as BooleanEnvName[]) {
    try {
      booleanEnv(name);
    } catch (error) {
      if (!(error instanceof EnvFlagError)) {
        throw error;
      }
      problems.push(`  ${error.variable}=${error.quotedValue} (${EFFECT_PHRASE[BOOLEAN_ENV_FLAGS[name].effect]})`);
    }
  }
  if (problems.length === 0) {
    return;
  }
  throw new Error(
    `Refusing to start: ${problems.length === 1 ? 'a boolean environment variable holds' : `${problems.length} boolean environment variables hold`} ` +
      `a value that is neither on nor off.\n${problems.join('\n')}\n` +
      `Accepted: ${ENV_FLAG_ACCEPTED}. Unset or empty means the flag's default. ` +
      'An unrecognised value is refused rather than defaulted, because a default silently picks one side.',
  );
}
