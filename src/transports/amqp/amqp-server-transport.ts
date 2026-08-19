import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Channel, ConsumeMessage } from 'amqplib';

import type { AmqpStatus, AmqpTransportConfig, McpServerFactory } from '../../types';
import type { JsonRpcNotification } from '../../runtime/notifications';
import { createLogger } from '../../utils';
import {
  detectMessageType,
  generateSessionId,
  getRoutingKey,
  parseMessage,
  sanitizeJsonRpcMessage,
  type JsonRpcId,
  type JsonRpcMessage,
  type RoutingKeyStrategy,
  validateAmqpConfig,
  validateJsonRpc,
} from './amqp-utils';

const logger = createLogger('AMQP_TRANSPORT');

type AmqpConnection = {
  createChannel(): Promise<Channel>;
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: 'close', listener: () => void): void;
  close(): Promise<void>;
};

type RoutingInfo = {
  correlationId: string;
  replyTo: string;
  timestamp: number;
};

export interface AmqpServerTransportOptions {
  amqpUrl: string;
  exchangeName: string;
  queuePrefix: string;
  reconnectDelay?: number | undefined;
  maxReconnectAttempts?: number | undefined;
  prefetchCount?: number | undefined;
  messageTTL?: number | undefined;
  queueTTL?: number | undefined;
  maxMessageSize?: number | undefined;
  routingKeyStrategy?: RoutingKeyStrategy | undefined;
}

export class AmqpServerTransport {
  private connection: AmqpConnection | null = null;
  private channel: Channel | null = null;
  // Routing store keyed by a globally-unique INTERNAL id (not the client-chosen JSON-RPC id,
  // which is only unique per client and collides across concurrent clients). Each entry also
  // remembers the client's originalId so the outbound response id can be rewritten back.
  private readonly routingInfoStore = new Map<JsonRpcId, RoutingInfo & { originalId: JsonRpcId }>();
  private internalIdSeq = 0;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly maxMessageSize: number;
  private closing = false;
  private closeNotified = false;
  // True while connect() is intentionally tearing down the previous connection so the OLD
  // connection's 'close'/'error' listeners do not trigger a spurious reconnect storm.
  private reconnecting = false;
  private readonly connectionState: { connected: boolean; reconnectAttempts: number; lastError?: Error | undefined } = {
    connected: false,
    reconnectAttempts: 0,
  };
  private protocolVersion?: string;

  readonly sessionId: string;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JsonRpcMessage) => void;
  ontransportclosed?: (error?: Error) => void;
  _connectFn?: (url: string) => Promise<AmqpConnection>;

  constructor(private readonly options: AmqpServerTransportOptions) {
    const errors = validateAmqpConfig(options);
    if (errors.length) {
      throw new Error(`Invalid AMQP server transport configuration: ${errors.join(', ')}`);
    }
    this.maxMessageSize = options.maxMessageSize ?? 1024 * 1024;
    this.sessionId = generateSessionId();
  }

  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  getStatus(): AmqpStatus {
    return {
      enabled: true,
      connected: this.connectionState.connected,
      exchange: this.options.exchangeName,
      queuePrefix: this.options.queuePrefix,
      error: this.connectionState.lastError?.message,
    };
  }

  async start(): Promise<void> {
    if (this.connectionState.connected) {
      return;
    }

    this.closing = false;
    this.closeNotified = false;
    try {
      await this.connect();
      this.connectionState.connected = true;
      this.connectionState.reconnectAttempts = 0;
      this.connectionState.lastError = undefined;
      this.startRoutingCleanup();
    } catch (error) {
      const resolved = error instanceof Error ? error : new Error(String(error));
      this.connectionState.lastError = resolved;
      this.onerror?.(resolved);
      throw resolved;
    }
  }

  async send(message: JsonRpcMessage, options?: { relatedRequestId?: JsonRpcId | null }): Promise<void> {
    if (!this.connectionState.connected || !this.channel) {
      throw new Error('Transport not connected');
    }

    const cleanMessage = sanitizeJsonRpcMessage(message);
    const messageType = detectMessageType(cleanMessage);

    if (messageType === 'response') {
      this.handleResponseMessage(cleanMessage, options);
      return;
    }

    const exchangeName = `${this.options.exchangeName}.mcp.routing`;
    const routingKey = getRoutingKey(cleanMessage, messageType, this.options.routingKeyStrategy);
    const content = Buffer.from(JSON.stringify(cleanMessage));

    this.channel.publish(exchangeName, routingKey, content, {
      persistent: messageType === 'request',
      timestamp: Date.now(),
      contentType: 'application/json',
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    this.connectionState.connected = false;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }

    try {
      await this.teardownConnection();
    } finally {
      this.notifyClosed();
    }
  }

  // Best-effort close of the current channel + connection, swallowing errors (a dead broker
  // rejects close()), then null both fields. Shared by close() and connect() so there is one
  // teardown code path. Does NOT call notifyClosed() or set closing — callers own that.
  private async teardownConnection(): Promise<void> {
    const channel = this.channel;
    const connection = this.connection;
    this.channel = null;
    this.connection = null;
    if (channel) {
      try {
        await channel.close();
      } catch (error) {
        logger.warn('Error closing AMQP channel during teardown', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (connection) {
      try {
        await connection.close();
      } catch (error) {
        logger.warn('Error closing AMQP connection during teardown', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async connect(): Promise<void> {
    // Close any pre-existing connection/channel before opening a new one so a reconnect does
    // not leak the old connection (and its half-open socket) and so the broker releases the
    // old exclusive queue before the new assertQueue runs. The reconnecting flag suppresses
    // the old connection's close/error handlers from scheduling a spurious reconnect.
    if (this.connection || this.channel) {
      this.reconnecting = true;
      try {
        await this.teardownConnection();
      } finally {
        this.reconnecting = false;
      }
    }

    const connectFn = this._connectFn ?? (await import('amqplib')).connect;
    this.connection = (await connectFn(this.options.amqpUrl)) as AmqpConnection;
    this.connection.on('error', (error) => this.handleConnectionError(error));
    this.connection.on('close', () => this.handleConnectionClosed());

    this.channel = await this.connection.createChannel();
    this.channel.on('error', (error) =>
      this.handleConnectionError(error instanceof Error ? error : new Error(String(error))),
    );
    if (this.options.prefetchCount) {
      await this.channel.prefetch(this.options.prefetchCount);
    }

    await this.setupInfrastructure();
  }

  private async setupInfrastructure(): Promise<void> {
    if (!this.channel) {
      throw new Error('AMQP channel not established');
    }

    const exchangeName = `${this.options.exchangeName}.mcp.routing`;
    await this.channel.assertExchange(exchangeName, 'topic', { durable: true });

    const queueName = `${this.options.queuePrefix}.requests.${this.sessionId}`;
    await this.channel.assertQueue(queueName, {
      durable: false,
      exclusive: true,
      autoDelete: true,
      arguments: {
        'x-message-ttl': this.options.messageTTL ?? 3600000,
        'x-expires': this.options.queueTTL ?? 7200000,
      },
    });

    await this.channel.bindQueue(queueName, exchangeName, 'mcp.request.#');
    // Bind to client-originated notifications only. Do NOT bind to the server's own outbound
    // notification namespace (mcp.server-notification.#), or the server would consume its own
    // notifications (self-loopback).
    await this.channel.bindQueue(queueName, exchangeName, 'mcp.client-notification.#');
    await this.channel.consume(
      queueName,
      (message) => {
        // A NULL message is not "nothing to do" — it is amqplib telling us the BROKER cancelled our
        // consumer (basic.cancel), which it sends when the queue is deleted or an operator policy
        // removes it. amqplib's own source says so: `case defs.BasicCancel: // The broker can send
        // this if e.g., the queue is deleted.` -> handleCancel -> dispatchMessage(fields, null),
        // followed by unregisterConsumer.
        //
        // This branch used to be a bare `if (message)`, and the silence was the bug. A cancel closes
        // NEITHER the channel nor the connection, so neither the 'error' nor the 'close' listener
        // fires, connectionState.connected stays true, and /health kept reporting
        // `amqp: {connected: true, recovery: {state: 'idle'}}` indefinitely while the server could no
        // longer receive a single MCP request over AMQP. A health field that says "connected" when
        // nothing can arrive is worse than no field at all.
        if (!message) {
          this.handleConsumerCancelled(queueName);
          return;
        }
        void this.handleIncomingMessage(message);
      },
      { noAck: false },
    );
  }

  /**
   * The broker took our consumer away while leaving the connection up.
   *
   * Routed into the SAME path a connection failure takes rather than a bespoke one: the transport
   * is equally unable to serve requests either way, so it must report itself equally unable and
   * attempt the same recovery. Reusing handleConnectionError also means the reconnecting/closing
   * guards and the ontransportclosed notification that drives NativeAmqpRuntimeAdapter's recovery
   * all keep working, instead of a second half-implemented state machine beside the first.
   */
  private handleConsumerCancelled(queueName: string): void {
    if (this.closing || this.reconnecting) {
      return;
    }
    this.handleConnectionError(
      new Error(
        `AMQP broker cancelled the consumer on '${queueName}'. The connection is still open, but no ` +
          `request can reach this server until the consumer is re-established. This usually means the ` +
          `queue was deleted or removed by an operator policy.`,
      ),
    );
  }

  private async handleIncomingMessage(message: ConsumeMessage): Promise<void> {
    if (!this.channel) {
      return;
    }

    try {
      if (message.content.byteLength > this.maxMessageSize) {
        this.channel.nack(message, false, false);
        return;
      }

      const parsed = parseMessage(message.content);
      if (!parsed.success) {
        this.channel.nack(message, false, false);
        return;
      }

      const validation = validateJsonRpc(parsed.message);
      if (!validation.valid) {
        this.channel.nack(message, false, false);
        return;
      }

      if (parsed.message.id !== undefined && parsed.message.id !== null) {
        const correlationId =
          typeof message.properties.correlationId === 'string' ? message.properties.correlationId : undefined;
        const replyTo = typeof message.properties.replyTo === 'string' ? message.properties.replyTo : undefined;
        if (correlationId && replyTo) {
          // Rewrite the client-chosen id to a globally-unique internal id BEFORE handing the
          // message to the server, so two clients that both use id=1 do not collide in the
          // routing store. The response path rewrites the id back to the client's original.
          const internalId = `amqp-${this.sessionId}-${++this.internalIdSeq}`;
          this.routingInfoStore.set(internalId, {
            correlationId,
            replyTo,
            timestamp: Date.now(),
            originalId: parsed.message.id,
          });
          parsed.message.id = internalId;
        }
      }

      this.onmessage?.(parsed.message);
      this.channel.ack(message);
    } catch (error) {
      const resolved = error instanceof Error ? error : new Error(String(error));
      this.connectionState.lastError = resolved;
      this.onerror?.(resolved);
      this.channel.nack(message, false, false);
    }
  }

  private handleResponseMessage(message: JsonRpcMessage, options?: { relatedRequestId?: JsonRpcId | null }): void {
    if (!this.channel) {
      throw new Error('AMQP channel not established');
    }

    // The server echoes back the (internal) id it received on onmessage, via relatedRequestId
    // or message.id. Look up routing by that internal id, then rewrite the outbound response's
    // id back to the client's original id so the client sees the id IT sent.
    const lookupId = options?.relatedRequestId ?? message.id;
    if (lookupId === undefined || lookupId === null) {
      throw new Error('No routing info available for response without request correlation');
    }

    const routingInfo = this.routingInfoStore.get(lookupId);
    if (!routingInfo) {
      throw new Error(`No routing info for related request ${String(lookupId)}`);
    }
    this.routingInfoStore.delete(lookupId);

    const outboundMessage = sanitizeJsonRpcMessage(message);
    outboundMessage.id = routingInfo.originalId;
    const content = Buffer.from(JSON.stringify(outboundMessage));
    this.channel.sendToQueue(routingInfo.replyTo, content, {
      correlationId: routingInfo.correlationId,
      contentType: 'application/json',
      persistent: false,
    });
  }

  private handleConnectionError(error: Error): void {
    // Ignore errors from the old connection while we are intentionally tearing it down.
    if (this.reconnecting) {
      return;
    }
    this.connectionState.connected = false;
    this.connectionState.lastError = error;
    this.onerror?.(error);
    if (!this.closing) {
      this.scheduleReconnect();
    }
  }

  private handleConnectionClosed(): void {
    // Ignore the close event fired by our own intentional teardown during reconnect.
    if (this.reconnecting) {
      return;
    }
    this.connectionState.connected = false;
    if (!this.closing) {
      this.scheduleReconnect();
      return;
    }
  }

  private scheduleReconnect(): void {
    const maxReconnectAttempts = this.options.maxReconnectAttempts ?? 10;
    const reconnectDelay = this.options.reconnectDelay ?? 5000;
    if (this.closing) {
      return;
    }
    if (this.reconnectTimer) {
      return;
    }
    if (this.connectionState.reconnectAttempts >= maxReconnectAttempts) {
      this.connectionState.lastError ??= new Error('Maximum reconnection attempts exceeded');
      this.notifyClosed();
      return;
    }

    this.connectionState.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closing) {
        return;
      }
      void this.connect()
        .then(() => {
          this.connectionState.connected = true;
          this.connectionState.reconnectAttempts = 0;
          this.connectionState.lastError = undefined;
        })
        .catch((error) => {
          this.connectionState.lastError = error instanceof Error ? error : new Error(String(error));
          this.scheduleReconnect();
        });
    }, reconnectDelay);
    this.reconnectTimer.unref?.();
  }

  private startRoutingCleanup(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
    const ttl = this.options.messageTTL ?? 3600000;
    this.cleanupTimer = setInterval(() => {
      const cutoff = Date.now() - ttl;
      for (const [requestId, routingInfo] of this.routingInfoStore.entries()) {
        if (routingInfo.timestamp < cutoff) {
          this.routingInfoStore.delete(requestId);
        }
      }
    }, 60000);
    this.cleanupTimer.unref?.();
  }

  private notifyClosed(): void {
    if (this.closeNotified) {
      return;
    }
    this.closeNotified = true;
    this.ontransportclosed?.(this.connectionState.lastError);
    this.onclose?.();
  }
}

export class NativeAmqpRuntimeAdapter {
  private transport: AmqpServerTransport | null = null;
  private serverFactory: McpServerFactory | null = null;
  // The server bound to the current transport. Replaced on every attach: the
  // SDK refuses to rebind one server to a second transport, so reusing it
  // across reconnects fails permanently with "Already connected to a transport".
  private server: McpServer | null = null;
  private config: AmqpTransportConfig | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryAttempt = 0;
  private recoveryDelay = 0;
  private stopping = false;
  private starting = false;
  private recoveryStatus: AmqpStatus['recovery'] = {
    enabled: false,
    state: 'disabled',
    retryCount: 0,
  };
  _transportFactory?: (options: AmqpServerTransportOptions) => AmqpServerTransport;

  private getRecoveryConfig(): {
    enabled: boolean;
    retryInterval: number;
    maxRetries: number;
    backoffMultiplier: number;
    maxRetryInterval: number;
  } {
    return {
      enabled: this.config?.autoRecoveryEnabled !== false,
      retryInterval: this.config?.recoveryRetryInterval ?? 30000,
      maxRetries: this.config?.recoveryMaxRetries ?? -1,
      backoffMultiplier: this.config?.recoveryBackoffMultiplier ?? 1.5,
      maxRetryInterval: this.config?.recoveryMaxRetryInterval ?? 300000,
    };
  }

  private clearRecoveryTimer(): void {
    if (!this.recoveryTimer) {
      return;
    }

    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
  }

  private createTransport(config: AmqpTransportConfig): AmqpServerTransport {
    const transportFactory =
      this._transportFactory ?? ((options: AmqpServerTransportOptions) => new AmqpServerTransport(options));
    const transport = transportFactory({
      amqpUrl: config.url,
      exchangeName: config.exchange,
      queuePrefix: config.queuePrefix,
      prefetchCount: config.prefetch,
      reconnectDelay: config.reconnectDelay,
      maxReconnectAttempts: config.maxReconnectAttempts,
      messageTTL: config.messageTTL,
      queueTTL: config.queueTTL,
    });

    transport.ontransportclosed = (error) => {
      if (this.transport === transport) {
        this.transport = null;
      }
      if (this.stopping) {
        return;
      }
      void this.scheduleRecovery(error);
    };

    return transport;
  }

  private updateRecoveryStatus(overrides: Partial<NonNullable<AmqpStatus['recovery']>>): void {
    const recoveryConfig = this.getRecoveryConfig();
    this.recoveryStatus = {
      ...this.recoveryStatus,
      enabled: recoveryConfig.enabled,
      state: recoveryConfig.enabled ? 'idle' : 'disabled',
      retryCount: this.recoveryAttempt,
      maxRetries: recoveryConfig.maxRetries,
      retryIntervalMs: recoveryConfig.retryInterval,
      maxRetryIntervalMs: recoveryConfig.maxRetryInterval,
      backoffMultiplier: recoveryConfig.backoffMultiplier,
      ...overrides,
    };
  }

  private resetRecoveryState(): void {
    this.recoveryAttempt = 0;
    this.recoveryDelay = this.getRecoveryConfig().retryInterval;
    this.clearRecoveryTimer();
    this.updateRecoveryStatus({
      state: this.getRecoveryConfig().enabled ? 'idle' : 'disabled',
      retryCount: 0,
      nextRetryAt: undefined,
      lastAttemptAt: undefined,
      lastError: undefined,
    });
  }

  private releaseServer(): void {
    if (this.server) {
      this.serverFactory?.release?.(this.server);
      this.server = null;
    }
  }

  private async attachTransport(config: AmqpTransportConfig): Promise<void> {
    if (!this.serverFactory) {
      throw new Error('AMQP transport has no server factory');
    }

    this.starting = true;
    try {
      const transport = this.createTransport(config);
      // Inside the try: a throw from create() would otherwise leave `starting`
      // set, and attemptRecovery early-returns on it — permanently wedging
      // recovery with no error surfaced anywhere.
      const server = await this.serverFactory.create();

      try {
        await server.connect(transport as never);

        // stop() may have run while connect() was in flight. Adopting this
        // transport now would leave a live broker channel and an unreleasable
        // server behind after shutdown, since nothing holds a handle any more.
        if (this.stopping) {
          await transport.close().catch(() => undefined);
          this.serverFactory.release?.(server);
          return;
        }

        // Only drop the previous server once the new one is connected, so a
        // failed reconnect leaves the existing session untouched.
        this.releaseServer();
        this.server = server;
        this.transport = transport;
        this.resetRecoveryState();
      } catch (error) {
        this.transport = null;
        await transport.close().catch(() => undefined);
        this.serverFactory.release?.(server);
        throw error;
      }
    } finally {
      this.starting = false;
    }
  }

  private async attemptRecovery(): Promise<void> {
    if (this.stopping || this.starting || !this.serverFactory || !this.config) {
      return;
    }

    const recoveryConfig = this.getRecoveryConfig();
    if (recoveryConfig.maxRetries >= 0 && this.recoveryAttempt >= recoveryConfig.maxRetries) {
      this.updateRecoveryStatus({
        state: 'stopped',
        nextRetryAt: undefined,
      });
      return;
    }

    this.recoveryAttempt += 1;
    this.updateRecoveryStatus({
      state: 'attempting',
      retryCount: this.recoveryAttempt,
      lastAttemptAt: new Date().toISOString(),
      nextRetryAt: undefined,
    });

    try {
      await this.attachTransport(this.config);
    } catch (error) {
      const resolved = error instanceof Error ? error : new Error(String(error));
      this.updateRecoveryStatus({ lastError: resolved.message });

      if (recoveryConfig.maxRetries >= 0 && this.recoveryAttempt >= recoveryConfig.maxRetries) {
        this.updateRecoveryStatus({
          state: 'stopped',
          nextRetryAt: undefined,
        });
        return;
      }

      this.recoveryDelay = Math.min(
        Math.max(this.recoveryDelay, recoveryConfig.retryInterval) * recoveryConfig.backoffMultiplier,
        recoveryConfig.maxRetryInterval,
      );
      await this.scheduleRecovery(resolved);
    }
  }

  private async scheduleRecovery(error?: Error): Promise<void> {
    const recoveryConfig = this.getRecoveryConfig();
    if (!recoveryConfig.enabled || this.stopping || this.recoveryTimer) {
      if (!recoveryConfig.enabled) {
        this.updateRecoveryStatus({ state: 'disabled' });
      }
      return;
    }

    const nextRetryAt = new Date(Date.now() + this.recoveryDelay).toISOString();
    this.updateRecoveryStatus({
      state: 'waiting',
      nextRetryAt,
      lastError: error?.message ?? this.recoveryStatus?.lastError,
    });

    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      void this.attemptRecovery();
    }, this.recoveryDelay);
    this.recoveryTimer.unref?.();
  }

  async start(
    serverFactory: McpServerFactory,
    config: AmqpTransportConfig,
  ): Promise<{ mode: 'amqp'; started: boolean; details?: string | undefined; error?: string | undefined }> {
    this.serverFactory = serverFactory;
    this.config = config;
    this.stopping = false;
    this.recoveryDelay = this.getRecoveryConfig().retryInterval;
    this.updateRecoveryStatus({});

    try {
      await this.attachTransport(config);

      // attachTransport resolves normally when it aborts because stop() ran
      // mid-connect. Reporting started:true then would put 'amqp' in
      // startedModes with no transport behind it — getStatus() says
      // disconnected and send() throws "AMQP transport not initialized".
      if (!this.transport) {
        return {
          mode: 'amqp',
          started: false,
          details: 'AMQP transport start aborted during shutdown',
        };
      }

      return { mode: 'amqp', started: true, details: 'AMQP transport started via typed AMQP server transport' };
    } catch (error) {
      const resolved = error instanceof Error ? error : new Error(String(error));
      await this.scheduleRecovery(resolved);
      return {
        mode: 'amqp',
        started: false,
        details: this.getRecoveryConfig().enabled
          ? 'AMQP transport start failed; background recovery scheduled'
          : undefined,
        error: resolved.message,
      };
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.clearRecoveryTimer();
    this.updateRecoveryStatus({
      state: this.getRecoveryConfig().enabled ? 'stopped' : 'disabled',
      nextRetryAt: undefined,
    });
    try {
      await this.transport?.close();
    } finally {
      // close() can reject (teardownConnection rethrows). Releasing in finally
      // keeps a failed close from silently leaking the server as well.
      this.transport = null;
      this.releaseServer();
    }
  }

  getStatus(): AmqpStatus {
    const transportStatus = this.transport?.getStatus() ?? { enabled: Boolean(this.config?.enabled), connected: false };
    return {
      ...transportStatus,
      recovery: this.recoveryStatus ?? undefined,
    };
  }

  async send(message: JsonRpcNotification, options?: { relatedRequestId?: string | number | null }): Promise<void> {
    if (!this.transport) {
      throw new Error('AMQP transport not initialized');
    }
    await this.transport.send(message as JsonRpcMessage, options);
  }
}
