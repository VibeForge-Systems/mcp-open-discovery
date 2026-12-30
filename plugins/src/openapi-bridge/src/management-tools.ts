// management-tools — the two static introspection tools declared in
// mcp-plugin.json (openapi_bridge_status, openapi_bridge_list_specs). Both read
// live BridgeState via the `getState` accessor so their output reflects whatever
// specs actually loaded at activation time.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import type { BridgeState } from './types';
import { tableCell } from './markdown-text';
import { buildTextResponse, ResponseFormatSchema, type ResponseFormat } from './shared';
import { MANAGEMENT_TOOL_NAMES, computeRegisteredTools, reconcileCapabilities } from './capabilities';

/** How many operations without a tool the status text lists for each spec. The json format has all. */
const MAX_LISTED = 20;
/** The longest reason for a spec that was not loaded, which can quote the document. */
const MAX_REASON = 1000;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/**
 * Register the bridge's management tools. `getState` is called at handler time,
 * so status always reflects the current, post-load BridgeState.
 */
export function registerManagementTools(server: McpServer, getState: () => BridgeState): void {
  server.registerTool(
    'openapi_bridge_status',
    {
      description:
        'Report openapi-bridge status: loaded specs, registered tool counts, and the manifest capability reconciliation (registered vs declared).',
      inputSchema: { response_format: ResponseFormatSchema },
      annotations: READ_ONLY,
    },
    (async (args: { response_format: ResponseFormat }) => {
      const state = getState();
      const registered = computeRegisteredTools(state);
      const dynamicCount = registered.length - MANAGEMENT_TOOL_NAMES.length;
      // The shipped mcp-plugin.json declares only the static management tools; the host
      // validate harness compares that count against what actually registers. Surface the delta.
      const reconciliation = reconcileCapabilities(registered, [...MANAGEMENT_TOOL_NAMES]);

      const lines = [
        `# openapi-bridge status`,
        ``,
        `- Specs loaded: **${state.specs.length}**`,
        `- Tools registered: **${registered.length}** (${MANAGEMENT_TOOL_NAMES.length} management + ${dynamicCount} API)`,
        `- Static manifest declares: **${MANAGEMENT_TOOL_NAMES.length}** tool(s)`,
      ];
      if (reconciliation.matches) {
        lines.push(`- Reconciliation: manifest matches the registered tool set.`);
      } else {
        lines.push(
          `- Reconciliation: **${reconciliation.missingFromManifest.length}** API tool(s) are not in the static manifest — a validating/production manifest must declare all ${registered.length}.`,
        );
      }
      for (const s of state.specs) {
        lines.push(
          `  - \`${s.apiId}\` — ${s.toolCount} tools (source: ${tableCell(s.source)}, calls go to ${tableCell(s.baseUrl)}, loaded ${s.loadedAt})`,
        );
        for (const { operation, reason } of s.skippedOperations.slice(0, MAX_LISTED)) {
          lines.push(`    - no tool for ${tableCell(operation)}: ${tableCell(reason)}`);
        }
        if (s.skippedOperations.length > MAX_LISTED) {
          lines.push(`    - and ${s.skippedOperations.length - MAX_LISTED} more operations without a tool`);
        }
      }
      for (const f of state.failedSpecs) {
        lines.push(
          `  - \`${f.apiId}\` — **not loaded** (source: ${tableCell(f.source)}): ${tableCell(f.reason, MAX_REASON)}`,
        );
      }
      if (state.specs.length === 0 && state.failedSpecs.length === 0) {
        lines.push(``, `_No specs configured. Set OPENAPI_BRIDGE_CONFIG to load one._`);
      }

      return buildTextResponse(
        {
          specs: state.specs,
          failedSpecs: state.failedSpecs,
          managementTools: [...MANAGEMENT_TOOL_NAMES],
          registeredTools: registered,
          dynamicToolCount: dynamicCount,
          // The full capabilities.tools a manifest must declare for the host validate harness to pass.
          manifestCapabilitiesForValidation: registered,
          reconciliation,
        },
        lines.join('\n'),
        args.response_format,
      );
    }) as never,
  );

  server.registerTool(
    'openapi_bridge_list_specs',
    {
      description: 'List the OpenAPI specs currently loaded by openapi-bridge.',
      inputSchema: { response_format: ResponseFormatSchema },
      annotations: READ_ONLY,
    },
    (async (args: { response_format: ResponseFormat }) => {
      const state = getState();
      const lines = [
        ...state.specs.map((s) => `- ${s.apiId} (${s.toolCount} tools, ${tableCell(s.source)})`),
        ...state.failedSpecs.map(
          (f) => `- ${f.apiId} (not loaded, ${tableCell(f.source)}): ${tableCell(f.reason, MAX_REASON)}`,
        ),
      ];
      const text = lines.length === 0 ? 'openapi-bridge: no specs loaded.' : lines.join('\n');
      return buildTextResponse({ specs: state.specs, failedSpecs: state.failedSpecs }, text, args.response_format);
    }) as never,
  );
}
