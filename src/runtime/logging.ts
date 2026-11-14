import { createLogger } from '../utils';
import { buildNotification, sendToSession, sendViaAmqp, sendViaStdio } from './notifications';
import { getManagedTransports } from './transport-state';

const logger = createLogger('RUNTIME_LOGGING');

export const LOG_LEVELS = ['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency'] as const;

export type RuntimeLogLevel = (typeof LOG_LEVELS)[number];

let defaultLevel: RuntimeLogLevel = LOG_LEVELS.includes((process.env.LOG_LEVEL || 'info') as RuntimeLogLevel)
  ? (process.env.LOG_LEVEL as RuntimeLogLevel)
  : 'info';

/**
 * Each HTTP session's own notification level, keyed by the transport's session id.
 *
 * Only a live HTTP session gets an entry, because emitLog reads this map for those sessions alone.
 * The HTTP transport removes the entry when the session closes (forgetSessionLevel), so the map
 * holds at most one entry per open session.
 */
const sessionLevels = new Map<string, RuntimeLogLevel>();

function isLiveHttpSession(sessionId: string): boolean {
  const sessions = getManagedTransports()?.http?.sessions;
  return sessions !== undefined && Object.prototype.hasOwnProperty.call(sessions, sessionId);
}

export function setDefaultLevel(level: string): boolean {
  if (!LOG_LEVELS.includes(level as RuntimeLogLevel)) {
    return false;
  }
  defaultLevel = level as RuntimeLogLevel;
  return true;
}

export function getDefaultLevel(): RuntimeLogLevel {
  return defaultLevel;
}

export function setSessionLevel(sessionId: string | undefined, level: string): boolean {
  if (!sessionId || !LOG_LEVELS.includes(level as RuntimeLogLevel) || !isLiveHttpSession(sessionId)) {
    return false;
  }
  sessionLevels.set(sessionId, level as RuntimeLogLevel);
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

  if (shouldSend(level, defaultLevel)) {
    await sendViaStdio(notification);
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

export function createSetLevelHandler(): (
  request: { params?: { level?: string } },
  extra?: { sessionId?: string },
) => Promise<Record<string, never>> {
  return async (request, extra) => {
    const level = request.params?.level;

    if (level) {
      setDefaultLevel(level);
      // The transport's own session id, which the SDK passes in `extra`. It used to be read from
      // request.params._meta, which the client writes: any string, or another session's id.
      setSessionLevel(extra?.sessionId, level);
    }

    return {};
  };
}
