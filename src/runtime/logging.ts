import type { TransportMode } from '../types';
import { createLogger } from '../utils';
import { buildNotification, sendToSession, sendViaAmqp, sendViaStdio } from './notifications';
import { getManagedTransports } from './transport-state';

const logger = createLogger('RUNTIME_LOGGING');

export const LOG_LEVELS = ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency'] as const;

export type RuntimeLogLevel = (typeof LOG_LEVELS)[number];

function isLogLevel(level: string | undefined): level is RuntimeLogLevel {
  return LOG_LEVELS.includes(level as RuntimeLogLevel);
}

/** LOG_LEVEL. What every session and transport starts from. No client changes it. */
const defaultLevel: RuntimeLogLevel = isLogLevel(process.env.LOG_LEVEL) ? process.env.LOG_LEVEL : 'info';

/**
 * Each HTTP session's own notification level, keyed by the transport's session id.
 *
 * Only a live HTTP session gets an entry, because emitLog reads this map for those sessions alone.
 * The HTTP transport removes the entry when the session closes (forgetSessionLevel), so the map
 * holds at most one entry per open session.
 */
const sessionLevels = new Map<string, RuntimeLogLevel>();

/**
 * The level of each transport that has one destination for notifications. stdio has a single client.
 * AMQP publishes to one exchange, so its clients share a level.
 */
const transportLevels: Record<'stdio' | 'amqp', RuntimeLogLevel> = { stdio: defaultLevel, amqp: defaultLevel };

function isLiveHttpSession(sessionId: string): boolean {
  const sessions = getManagedTransports()?.http?.sessions;
  return sessions !== undefined && Object.prototype.hasOwnProperty.call(sessions, sessionId);
}

export function getDefaultLevel(): RuntimeLogLevel {
  return defaultLevel;
}

export function setSessionLevel(sessionId: string | undefined, level: string): boolean {
  if (!sessionId || !isLogLevel(level) || !isLiveHttpSession(sessionId)) {
    return false;
  }
  sessionLevels.set(sessionId, level);
  return true;
}

/** Drop a session's own level. The HTTP transport calls it when the session closes. */
export function forgetSessionLevel(sessionId: string | undefined): void {
  if (sessionId) {
    sessionLevels.delete(sessionId);
  }
}

/** How many sessions hold a level of their own. EXPORTED FOR TEST. */
export function sessionLevelCount(): number {
  return sessionLevels.size;
}

export function getSessionLevel(sessionId?: string): RuntimeLogLevel {
  return sessionId ? (sessionLevels.get(sessionId) ?? defaultLevel) : defaultLevel;
}

export function shouldSend(level: RuntimeLogLevel, minimumLevel: RuntimeLogLevel): boolean {
  return LOG_LEVELS.indexOf(level) >= LOG_LEVELS.indexOf(minimumLevel);
}

export async function emitLog(
  level: RuntimeLogLevel,
  data: Record<string, unknown>,
  loggerName = 'mcp-open-discovery',
): Promise<void> {
  const notification = buildNotification('notifications/message', {
    level,
    logger: loggerName,
    data,
  });

  const managed = getManagedTransports();
  if (managed?.http?.sessions) {
    for (const sessionId of Object.keys(managed.http.sessions)) {
      if (shouldSend(level, getSessionLevel(sessionId))) {
        await sendToSession(sessionId, notification);
      }
    }
  }

  if (shouldSend(level, transportLevels.stdio)) {
    await sendViaStdio(notification);
  }
  if (shouldSend(level, transportLevels.amqp)) {
    await sendViaAmqp(notification);
  }
}

export async function logAndNotify(
  level: RuntimeLogLevel,
  message: string,
  extra?: Record<string, unknown>,
): Promise<void> {
  const payload = {
    message,
    timestamp: new Date().toISOString(),
    ...(extra ?? {}),
  };
  try {
    await emitLog(level, payload);
  } catch (error) {
    logger.warn('Failed to emit log notification', {
      level,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Answers logging/setLevel for a server connected to `transport`. It changes what the caller
 * receives and nothing else: its own HTTP session, or the stdio or AMQP transport it came in on. A
 * stateless HTTP request has no session and receives no notifications, so there it changes nothing.
 */
export function createSetLevelHandler(
  transport?: TransportMode,
): (request: { params?: { level?: string } }, extra?: { sessionId?: string }) => Promise<Record<string, never>> {
  return async (request, extra) => {
    const level = request.params?.level;

    if (isLogLevel(level)) {
      if (transport === 'stdio' || transport === 'amqp') {
        transportLevels[transport] = level;
      } else {
        // The transport's own session id, which the SDK passes in `extra`. It used to be read from
        // request.params._meta, which the client writes: any string, or another session's id.
        setSessionLevel(extra?.sessionId, level);
      }
    }

    return {};
  };
}
