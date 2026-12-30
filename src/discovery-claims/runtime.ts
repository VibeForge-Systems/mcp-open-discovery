import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { DiscoveryClaimsConfig } from '../config';
import { createDiscoveryClaimSink, createDiscoveryClaimStore, type DiscoveryClaimStore } from './sink';
import { registerDiscoveryClaimTools, type ClaimServiceIdentity } from './tools';

/**
 * THE ONE PIECE OF PROCESS STATE THE CLAIMS LANE OWNS, and the only module that knows both halves.
 *
 * Kept here rather than in plugin-manager so that the dependency runs one way: plugin-manager
 * imports this, this imports the store, the tools and the encoder, and nothing in the claims lane
 * imports plugin-manager back.
 *
 * SAFE TO REACH FROM plugin-manager, DELIBERATELY NOT FROM plugin-loader. plugin-loader is
 * imported by the sandbox child host, so everything reachable from it is reachable inside the
 * `node --permission` child, whose package grant is a measured list. plugin-manager is not loaded
 * by the child — the sandbox suite records it as the never-loaded home of this repo's HTTP client
 * for exactly this kind of reason — so the claims lane can live behind it without touching the
 * child's import graph or its grant fingerprint.
 *
 * UNCONFIGURED IS A REAL STATE, not an error. Until configureDiscoveryClaims runs there is no
 * sink, so applyCapturedRegistrations advertises no flags and observes nothing, and the claims
 * tools are not registered. That is what a stdio one-shot, a unit test, and the sandbox child all
 * see, and none of them should pay for a feature they are not using.
 */

interface ConfiguredClaimsRuntime {
  store: DiscoveryClaimStore;
  sink: ReturnType<typeof createDiscoveryClaimSink>;
  config: DiscoveryClaimsConfig;
  identity: ClaimServiceIdentity;
}

let runtime: ConfiguredClaimsRuntime | null = null;

/**
 * Called once at startup, from the place that already owns the resolved configuration.
 *
 * `onProblem` is wired to a caller-supplied reporter rather than to console here, because a
 * successful tool call is asserted to write nothing to stderr and this module is not the right
 * place to decide what counts as loud.
 */
export function configureDiscoveryClaims(options: {
  config: DiscoveryClaimsConfig;
  identity: ClaimServiceIdentity;
  onProblem?: (message: string) => void;
}): void {
  const store = createDiscoveryClaimStore();
  runtime = {
    store,
    sink: createDiscoveryClaimSink({
      store,
      allowCallerSources: options.config.allowCallerSources,
      ...(options.onProblem ? { onProblem: options.onProblem } : {}),
    }),
    config: options.config,
    identity: options.identity,
  };
}

/** Test seam: forget the configuration, so a suite can assert the unconfigured path. */
export function resetDiscoveryClaims(): void {
  runtime = null;
}

/**
 * The sink to hand to applyCapturedRegistrations, or undefined when claims are not configured.
 *
 * Undefined is what the sandbox child effectively passes, which is why double emission cannot
 * happen: the child never calls this function at all.
 *
 * `producer` is the plugin whose tools the sink will watch. The host knows it and the plugin does
 * not supply it, so a stored claim's producer is a fact rather than a statement by the producer.
 */
export function getDiscoveryClaimSink(producer?: string): ReturnType<typeof createDiscoveryClaimSink> | undefined {
  const sink = runtime?.sink;
  if (!sink || producer === undefined) {
    return sink;
  }
  return { ...sink, observe: (event) => sink.observe({ ...event, producer }) };
}

/** The staging store, for the health surface and for suites. Null when unconfigured. */
export function getDiscoveryClaimStore(): DiscoveryClaimStore | null {
  return runtime?.store ?? null;
}

/**
 * Register the claims verbs onto one session server.
 *
 * A no-op when unconfigured, and called per session rather than once on the template because the
 * template is never connected to a transport — a tool registered only there is advertised to
 * nobody. Failures are reported and swallowed: a claims tool that will not register must not stop
 * a session from serving the probes, which are the reason the server exists.
 */
export function registerDiscoveryClaimToolsOn(
  server: McpServer,
  onProblem?: (message: string) => void,
): 'registered' | 'unconfigured' | 'failed' {
  if (!runtime) {
    return 'unconfigured';
  }
  try {
    registerDiscoveryClaimTools(server, {
      store: runtime.store,
      config: runtime.config,
      identity: runtime.identity,
    });
    return 'registered';
  } catch (error) {
    if (onProblem) {
      onProblem(error instanceof Error ? error.message : String(error));
    }
    return 'failed';
  }
}
