import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { BridgeState } from './types';
import { loadBridgeConfig } from './config';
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
 */
export async function createPlugin(server: McpServer): Promise<void> {
  const cfg = loadBridgeConfig();
  const state: BridgeState = { specs: [] };

  for (const spec of cfg.specs) {
    try {
      const loaded = await loadSpec(spec);
      const names = registerSpecTools(server, loaded, spec);
      state.specs.push({
        apiId: spec.apiId,
        toolCount: names.length,
        toolNames: names,
        loadedAt: new Date().toISOString(),
        source: spec.url ?? spec.file ?? 'inline',
      });
    } catch (e) {
      console.error('[openapi-bridge] failed to load spec ' + spec.apiId + ':', e);
    }
  }

  registerManagementTools(server, () => state);
}
