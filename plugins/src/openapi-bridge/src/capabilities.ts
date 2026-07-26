// capabilities — reconcile what the plugin ACTUALLY registers against what a manifest
// DECLARES. The host validate harness (validate-typed-plugin-manager) asserts that the
// captured registration count equals mcp-plugin.json capabilities.tools — so a Mode-1
// plugin that registers dynamic API tools cannot pass a purely static manifest. This
// module is the single source of truth for that reconciliation and is reused by Mode 2
// codegen (which emits a manifest whose capabilities.tools is the full registered set).

import type { BridgeState } from './types';

/** The static introspection tools this plugin always registers (declared in mcp-plugin.json). */
export const MANAGEMENT_TOOL_NAMES = ['openapi_bridge_status', 'openapi_bridge_list_specs'] as const;

export interface CapabilityReconciliation {
  /** Every tool registered at activation: management + all spec-derived, in registration order. */
  registered: string[];
  /** What a manifest declares — the count the host validate harness compares against. */
  declared: string[];
  /** Registered tools absent from the manifest (the dynamic API tools under a static manifest). */
  missingFromManifest: string[];
  /** Declared tools that never registered (stale manifest entries). */
  extraInManifest: string[];
  /** True iff declared exactly equals registered — the harness's capability-capture check. */
  matches: boolean;
}

/**
 * The full capabilities.tools list a manifest must declare for the host validate harness
 * to pass, derived from live state: the static management tools plus every spec-derived tool.
 */
export function computeRegisteredTools(state: BridgeState): string[] {
  return [...MANAGEMENT_TOOL_NAMES, ...state.specs.flatMap((s) => s.toolNames)];
}

/** Compare a registered tool set against a declared (manifest) set. */
export function reconcileCapabilities(registered: string[], declared: string[]): CapabilityReconciliation {
  const declaredSet = new Set(declared);
  const registeredSet = new Set(registered);
  return {
    registered,
    declared,
    missingFromManifest: registered.filter((t) => !declaredSet.has(t)),
    extraInManifest: declared.filter((t) => !registeredSet.has(t)),
    matches: registered.length === declared.length && registered.every((t) => declaredSet.has(t)),
  };
}
