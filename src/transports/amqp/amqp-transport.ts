import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { NativeAmqpRuntimeAdapter } from '@vibeforge-systems/amqp-mcp-transport';

import type { AmqpStatus, AmqpTransportConfig, TransportStartResult, McpServerFactory } from '../../types';
import type { JsonRpcNotification } from '../../runtime/notifications';
import { createLogger, type Logger } from '../../utils';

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
  logger: Logger = createLogger('AMQP_TRANSPORT'),
): Promise<TransportStartResult> {
  if (!config.enabled) {
    return { mode: 'amqp', started: false, details: 'AMQP transport disabled' };
  }
  return runtime.start(withTransportErrorLog(serverFactory, createTransportErrorLog(logger)), config);
}

// ── Transport errors ─────────────────────────────────────────────────────────
//
// The transport reports a message it refuses (not JSON, not JSON-RPC, over maxMessageSize) through
// Transport.onerror, and nacks it without requeue. The SDK passes that on to the server's onerror,
// which nothing set, so a client whose every request was refused left no trace on the server.
//
// Each error is logged at warn, without the message body. The transport's and the SDK's error
// texts can quote it: JSON.parse's message carries a slice of the body, and "Invalid or missing
// jsonrpc field" and "Unknown message type" quote what they found. Only the text before the first
// quote, colon or brace is kept. The lines are rate-limited, so a client that sends nothing but
// garbage cannot flood the journal.

/** Up to `burst` lines per `windowMs`; the first line after a full window counts what it held back. */
export const TRANSPORT_ERROR_LOG_LIMIT = Object.freeze({ burst: 5, windowMs: 60_000 });

/** What may be logged of a transport error: its class, and its text up to anything that can quote the body. */
export function describeTransportError(error: unknown): { name: string; reason: string } {
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name) ? error.name : 'Error';
  if (error instanceof SyntaxError) {
    return { name, reason: 'the message body is not valid JSON' };
  }
  const message = error instanceof Error ? error.message : '';
  const reason = message
    .split(/[:"'`{[\n]/, 1)[0]!
    .trim()
    .slice(0, 120);
  return { name, reason: reason || 'unspecified' };
}

export function createTransportErrorLog(
  logger: Pick<Logger, 'warn'>,
  { burst, windowMs } = TRANSPORT_ERROR_LOG_LIMIT,
  now: () => number = Date.now,
): (error: unknown) => void {
  let windowStart = Number.NEGATIVE_INFINITY;
  let logged = 0;
  let suppressed = 0;
  return (error: unknown) => {
    const at = now();
    if (at - windowStart >= windowMs) {
      windowStart = at;
      logged = 0;
    }
    if (logged >= burst) {
      suppressed += 1;
      return;
    }
    logged += 1;
    const context: Record<string, unknown> = { ...describeTransportError(error) };
    if (suppressed > 0) {
      context.suppressedSinceLastLine = suppressed;
      suppressed = 0;
    }
    logger.warn('AMQP transport refused or failed to handle a message', context);
  };
}

/** The factory, with each server it creates reporting its transport's errors to `log`. */
export function withTransportErrorLog(
  serverFactory: McpServerFactory,
  log: (error: unknown) => void,
): McpServerFactory {
  return {
    async create() {
      const server = await serverFactory.create('amqp');
      server.server.onerror = log;
      return server;
    },
    ...(serverFactory.release ? { release: (server) => serverFactory.release!(server) } : {}),
  };
}

export function getAmqpTransportStatus(runtime: AmqpTransportRuntime = createAmqpRuntime()): AmqpStatus {
  return runtime.getStatus?.() ?? { enabled: false, connected: false };
}
