/**
 * THE CHILD'S STDERR, ON ITS WAY TO THE HOST'S LOG.
 *
 * Plugin output arrives here, so the child decides how much of it there is and what is in it. What this
 * holds is bounded (one partial line and a short tail), each byte is looked at once, and what it
 * forwards is bounded too: a line is cut and stripped of control characters, and lines past the rate are
 * counted instead of written. It never throws, because it runs inside a stream listener, where a throw
 * ends the server.
 */

import { logText } from '../utils/log-text';

/** Longest line forwarded. The rest of a longer one is discarded up to its newline. */
export const STDERR_MAX_LINE_BYTES = 8 * 1024;
/** Lines forwarded per window. The next ones are counted, and the count is logged when it ends. */
export const STDERR_MAX_LINES_PER_WINDOW = 500;
export const STDERR_WINDOW_MS = 10_000;
/** How many trailing lines are kept for the message of a failed start. */
export const STDERR_TAIL_LINES = 40;

const NEWLINE = 10;

export class StderrRelay {
  private partial: Buffer[] = [];
  private partialBytes = 0;
  /** The current line is already over the limit and was forwarded; skip to its newline. */
  private discarding = false;
  private windowStart = 0;
  private forwarded = 0;
  private dropped = 0;
  private summaryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Kept raw and decoded when read, so a dropped line costs no decoding. */
  private readonly tailLines: Buffer[] = [];

  /** `write` gets one finished line at a time. */
  constructor(private readonly write: (line: string) => void) {}

  /** The last lines the child wrote, oldest first, forwarded or not. */
  get tail(): string[] {
    return this.tailLines.map((line) => logText(line.toString('utf8'), STDERR_MAX_LINE_BYTES)).filter(Boolean);
  }

  push(chunk: unknown): void {
    try {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      let start = 0;
      while (start < data.length) {
        const newline = data.indexOf(NEWLINE, start);
        const end = newline === -1 ? data.length : newline;
        this.take(data.subarray(start, end));
        if (newline === -1) {
          return;
        }
        this.endLine();
        start = newline + 1;
      }
    } catch {
      // Diagnostics only. What was held is let go, so a failure cannot repeat on the next chunk.
      this.reset();
    }
  }

  /** The stream ended: forward a last line that has no newline, and any count still owed. */
  end(): void {
    try {
      this.endLine();
      this.summarize();
    } catch {
      this.reset();
    }
  }

  private reset(): void {
    this.partial = [];
    this.partialBytes = 0;
    this.discarding = false;
  }

  private take(piece: Buffer): void {
    if (this.discarding || piece.length === 0) {
      return;
    }
    const room = STDERR_MAX_LINE_BYTES - this.partialBytes;
    // Copied, not referenced: a slice would keep the whole chunk it came from alive.
    const kept = Buffer.from(piece.subarray(0, room));
    this.partial.push(kept);
    this.partialBytes += kept.length;
    if (piece.length > room) {
      const line = Buffer.concat([...this.partial, Buffer.from('…')]);
      this.reset();
      this.discarding = true;
      this.forward(line);
    }
  }

  private endLine(): void {
    const line = this.partial.length === 1 ? this.partial[0]! : Buffer.concat(this.partial);
    this.reset();
    if (line.length > 0) {
      this.forward(line);
    }
  }

  private forward(line: Buffer): void {
    this.tailLines.push(line);
    if (this.tailLines.length > STDERR_TAIL_LINES) {
      this.tailLines.shift();
    }
    const now = Date.now();
    if (now - this.windowStart >= STDERR_WINDOW_MS || now < this.windowStart) {
      this.summarize();
      this.windowStart = now;
      this.forwarded = 0;
    }
    if (this.forwarded >= STDERR_MAX_LINES_PER_WINDOW) {
      this.dropped += 1;
      if (!this.summaryTimer) {
        // The flood may stop inside the window, and then no later line would report the count.
        this.summaryTimer = setTimeout(() => this.summarize(), STDERR_WINDOW_MS);
        this.summaryTimer.unref();
      }
      return;
    }
    const text = logText(line.toString('utf8'), STDERR_MAX_LINE_BYTES);
    if (text !== '') {
      this.forwarded += 1;
      this.emit(text);
    }
  }

  private summarize(): void {
    if (this.summaryTimer) {
      clearTimeout(this.summaryTimer);
      this.summaryTimer = null;
    }
    const count = this.dropped;
    this.dropped = 0;
    if (count > 0) {
      this.emit(
        `(${count} more lines were not logged: over ${STDERR_MAX_LINES_PER_WINDOW} in ${STDERR_WINDOW_MS / 1000} seconds)`,
      );
    }
  }

  private emit(text: string): void {
    try {
      this.write(text);
    } catch {
      // A log that cannot be written must not become an exception in a stream listener or a timer.
    }
  }
}
