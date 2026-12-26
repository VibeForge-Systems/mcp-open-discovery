import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { BridgeState } from './types';
import { MANAGEMENT_TOOL_NAMES } from './capabilities';
import { loadBridgeConfig } from './config';
import { describeSource, oneLine, publicAddress } from './spec-config';
import { loadSpec } from './spec-loader';
import { registerSpecTools } from './tool-factory';
import { registerManagementTools } from './management-tools';

/**
 * openapi-bridge Phase 1 entry point.
 *
 * ALL registrations happen INSIDE createPlugin so the host capture proxy replays
 * them at activation (post-activation registration is a no-op). We load the
 * configured specs, register one MCP tool per operation, and expose live status
 * through the two management tools — all before returning.
 *
 * Specs load side by side, so several slow ones cost one deadline, and register in the order they are
 * configured, so names do not depend on which answered first.
 */
export async function createPlugin(server: McpServer): Promise<void> {
  const cfg = loadBridgeConfig();
  const state: BridgeState = { specs: [], failedSpecs: [] };
  const usedNames = new Set<string>(MANAGEMENT_TOOL_NAMES);

  const results = await Promise.allSettled(cfg.specs.map((spec) => loadSpec(spec)));
  for (const [index, spec] of cfg.specs.entries()) {
    const source = oneLine(describeSource(spec));
    const result = results[index]!;
    if (result.status === 'rejected') {
      // The message only: an error object from the URL parser or fetch carries the whole address.
      const reason = oneLine(result.reason instanceof Error ? result.reason.message : String(result.reason));
      console.error(`[openapi-bridge] failed to load spec ${oneLine(spec.apiId)} from ${source}: ${reason}`);
      state.failedSpecs.push({ apiId: spec.apiId, source, reason });
      continue;
    }
    const loaded = result.value;
    const names = registerSpecTools(server, loaded, spec, usedNames);
    for (const { operation, reason } of loaded.skipped) {
      console.error(
        `[openapi-bridge] spec ${oneLine(spec.apiId)}: no tool for ${oneLine(operation)}: ${oneLine(reason)}`,
      );
    }
    state.specs.push({
      apiId: spec.apiId,
      toolCount: names.length,
      toolNames: names,
      loadedAt: new Date().toISOString(),
      source,
      baseUrl: publicAddress(loaded.baseUrl),
      skippedOperations: loaded.skipped.map(({ operation, reason }) => ({
        operation: oneLine(operation),
        reason: oneLine(reason),
      })),
    });
  }

  registerManagementTools(server, () => state);
}
