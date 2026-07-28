
import type { AmqpStatus, AmqpTransportConfig, TransportStartResult, McpServerFactory } from '../../types';
import type { JsonRpcNotification } from '../../runtime/notifications';
import { NativeAmqpRuntimeAdapter } from './amqp-server-transport';

export interface AmqpTransportRuntime {
  start(serverFactory: McpServerFactory, config: AmqpTransportConfig): Promise<TransportStartResult>;
  stop?(): Promise<void>;
  getStatus?(): AmqpStatus;
  send?(message: JsonRpcNotification, options?: { relatedRequestId?: string | number | null }): Promise<void>;
}

export async function startAmqpTransport(
  serverFactory: McpServerFactory,
  config: AmqpTransportConfig,
  runtime: AmqpTransportRuntime = new NativeAmqpRuntimeAdapter(),
): Promise<TransportStartResult> {
  if (!config.enabled) {
    return { mode: 'amqp', started: false, details: 'AMQP transport disabled' };
  }
  return runtime.start(serverFactory, config);
}

export function getAmqpTransportStatus(runtime: AmqpTransportRuntime = new NativeAmqpRuntimeAdapter()): AmqpStatus {
  return runtime.getStatus?.() ?? { enabled: false, connected: false };
}