import type { ServerResponse } from 'node:http';

import type { HttpSessionLimits } from '../../types';

export const DEFAULT_HTTP_SESSION_LIMITS: Readonly<HttpSessionLimits> = {
  idleTimeoutMs: 60 * 60 * 1000,
  maxSessions: 1000,
};

const MAX_SWEEP_INTERVAL_MS = 60 * 1000;
const MIN_SWEEP_INTERVAL_MS = 10;

/**
 * Parse one of the two limits. Unset or empty gives the default.
 *
 * ANYTHING BUT A WHOLE NUMBER IS REFUSED, unlike the lenient parse the older numeric settings use:
 * parseInt reads `1h` as 1, so an operator asking for an hour would get a one-millisecond timeout.
 */
export function parseSessionLimit(raw: string | undefined, variable: string, fallback: number): number {
  const value = raw?.trim() ?? '';
  if (value === '') {
    return fallback;
  }
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) {
    // The value is not repeated: this message is printed, and an environment value should not be.
    throw new Error(`${variable} must be a whole number, 0 or greater (0 turns the limit off)`);
  }
  return parsed;
}

interface SessionActivity {
  openResponses: number;
  /** When the session last stopped being used. Read only while openResponses is 0. */
  idleSince: number;
}

export interface SessionLimiterOptions extends HttpSessionLimits {
  /** End one session. The caller's close path must lead to `closed(sessionId)`. */
  close: (sessionId: string) => Promise<unknown>;
  onIdleClosed?: (closed: number, open: number) => void;
  now?: () => number;
}

/**
 * Tracks which HTTP sessions are in use, and ends the ones that are not.
 *
 * IN USE MEANS A RESPONSE IS OPEN, whatever kind. A tool call that runs for longer than the timeout
 * holds its POST response open, and a client waiting for notifications holds its GET stream open,
 * so neither is ever idle. The clock starts when the last open response ends. A client that vanished
 * ends its responses too: its socket closes, or TCP keepalive finds it dead.
 */
export class SessionLimiter {
  private readonly activity = new Map<string, SessionActivity>();
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  /** Sessions being initialized: admitted, and not in `activity` until the SDK assigns an id. */
  private opening = 0;

  constructor(private readonly options: SessionLimiterOptions) {
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.activity.size;
  }

  start(): void {
    const { idleTimeoutMs } = this.options;
    if (idleTimeoutMs === 0 || this.timer) {
      return;
    }
    const interval = Math.max(MIN_SWEEP_INTERVAL_MS, Math.min(MAX_SWEEP_INTERVAL_MS, Math.ceil(idleTimeoutMs / 4)));
    this.timer = setInterval(() => void this.sweep(), interval);
    // The sweep must not be what keeps a stopping process alive.
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** A session now exists under this id. */
  opened(sessionId: string): void {
    this.activity.set(sessionId, { openResponses: 0, idleSince: this.now() });
  }

  /** The session is gone, however it ended. */
  closed(sessionId: string): void {
    this.activity.delete(sessionId);
  }

  /** Count the session as in use until this response has ended, by finishing or by disconnecting. */
  hold(sessionId: string, response: Pick<ServerResponse, 'once' | 'destroyed' | 'closed'>): void {
    const entry = this.activity.get(sessionId);
    if (!entry) {
      return;
    }
    if (response.destroyed || response.closed) {
      // The client left before we got here. 'close' has already fired, so counting this response
      // would hold the session for good.
      entry.idleSince = this.now();
      return;
    }
    entry.openResponses += 1;
    response.once('close', () => {
      entry.openResponses -= 1;
      entry.idleSince = this.now();
    });
  }

  /**
   * Ask to open one more session. Returns the function that ends the opening phase, or null when
   * the cap is reached and every session is in use.
   *
   * AT THE CAP THE SESSION UNUSED FOR LONGEST GIVES WAY, rather than the new client being refused.
   * Losing an unused session costs its client almost nothing, because the server answers a request
   * that carries an unknown session id on its own. Refusing would let abandoned sessions lock
   * everyone out until they age.
   */
  async admit(): Promise<(() => void) | null> {
    const { maxSessions } = this.options;
    if (maxSessions > 0 && this.activity.size + this.opening >= maxSessions) {
      const victim = this.longestIdle();
      if (victim === undefined) {
        return null;
      }
      // Forgotten before the close is awaited, so two clients admitted at once cannot both count
      // on the same session making room.
      this.closed(victim);
      this.opening += 1;
      await this.end(victim);
    } else {
      this.opening += 1;
    }
    let settled = false;
    return () => {
      if (!settled) {
        settled = true;
        this.opening -= 1;
      }
    };
  }

  /** End every session unused for at least the timeout. Returns how many. */
  async sweep(): Promise<number> {
    const cutoff = this.now() - this.options.idleTimeoutMs;
    const expired = [...this.activity]
      .filter(([, entry]) => entry.openResponses === 0 && entry.idleSince <= cutoff)
      .map(([sessionId]) => sessionId);
    for (const sessionId of expired) {
      this.closed(sessionId);
    }
    await Promise.all(expired.map((sessionId) => this.end(sessionId)));
    if (expired.length > 0) {
      this.options.onIdleClosed?.(expired.length, this.activity.size);
    }
    return expired.length;
  }

  private longestIdle(): string | undefined {
    let found: string | undefined;
    let since = Number.POSITIVE_INFINITY;
    for (const [sessionId, entry] of this.activity) {
      if (entry.openResponses === 0 && entry.idleSince < since) {
        found = sessionId;
        since = entry.idleSince;
      }
    }
    return found;
  }

  private async end(sessionId: string): Promise<void> {
    try {
      await this.options.close(sessionId);
    } catch {
      // One transport that fails to close must not stop the rest, and it is already forgotten here.
    }
  }
}
