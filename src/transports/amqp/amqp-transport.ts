import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { NativeAmqpRuntimeAdapter } from '@vibeforge-systems/amqp-mcp-transport';

import type { AmqpStatus, AmqpTransportConfig, TransportStartResult, McpServerFactory } from '../../types';
import type { JsonRpcNotification } from '../../runtime/notifications';
import { createLogger } from '../../utils';

// The AMQP transport itself lives in the @vibeforge-systems/amqp-mcp-transport package
// (github.com/VibeForge-Systems/amqp-mcp-transport), installed by `npm ci` like any other dependency.
// Its wire behaviour is the extension contract in docs/AMQP_SESSION_MODEL.md §6; this file only
// adapts it to this server's config and logger.

export interface AmqpTransportRuntime {
  start(serverFactory: McpServerFactory, config: AmqpTransportConfig): Promise<TransportStartResult>;
  stop?(): Promise<void>;
  getStatus?(): AmqpStatus;
  send?(message: JsonRpcNotification, options?: { relatedRequestId?: string | number | null }): Promise<void>;
}

/** The runtime this server uses: the package's recovery adapter, logging through this server's logger. */
export function createAmqpRuntime(): NativeAmqpRuntimeAdapter<McpServer> {
  return new NativeAmqpRuntimeAdapter<McpServer>({ logger: createLogger('AMQP_TRANSPORT') });
}

export async function startAmqpTransport(
  serverFactory: McpServerFactory,
  config: AmqpTransportConfig,
  runtime: AmqpTransportRuntime = createAmqpRuntime(),
): Promise<TransportStartResult> {
  if (!config.enabled) {
    return { mode: 'amqp', started: false, details: 'AMQP transport disabled' };
  }
  return runtime.start(serverFactory, config);
}

export function getAmqpTransportStatus(runtime: AmqpTransportRuntime = createAmqpRuntime()): AmqpStatus {
  return runtime.getStatus?.() ?? { enabled: false, connected: false };
}
