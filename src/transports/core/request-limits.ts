import type { HttpRequestLimits } from '../../types';

export const DEFAULT_HTTP_REQUEST_LIMITS: Readonly<HttpRequestLimits> = {
  maxBodyBytes: 1024 * 1024,
  maxConcurrentRequests: 256,
  maxStatelessRequests: 64,
};

/** Counts what is in progress and refuses more than `max` at once. 0 means no limit. */
export class Slots {
  private taken = 0;

  constructor(private readonly max: number) {}

  get inUse(): number {
    return this.taken;
  }

  /** Takes a slot and returns what gives it back, once however often it is called. Null when full. */
  take(): (() => void) | null {
    if (this.max > 0 && this.taken >= this.max) {
      return null;
    }
    this.taken += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.taken -= 1;
      }
    };
  }
}
