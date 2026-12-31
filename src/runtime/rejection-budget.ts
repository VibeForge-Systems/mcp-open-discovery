/** More unhandled rejections than `limit` within `windowMs` stop the process. */
export const REJECTION_BUDGET = Object.freeze({ limit: 10, windowMs: 60_000 });

/**
 * Decides when unhandled promise rejections are too many to carry on.
 *
 * One rejection nobody awaited says that one operation failed somewhere in the host or in an
 * in-process plugin. Stopping for it would end every client's session over one client's request.
 * Many in a short time say that something is broken for good, and a restart is the better answer.
 */
export class RejectionBudget {
  private recent: number[] = [];
  private seen = 0;

  constructor(
    private readonly options: { limit: number; windowMs: number } = REJECTION_BUDGET,
    private readonly now: () => number = Date.now,
  ) {}

  record(): { total: number; inWindow: number; exhausted: boolean } {
    const at = this.now();
    this.seen += 1;
    this.recent = this.recent.filter((time) => at - time < this.options.windowMs);
    this.recent.push(at);
    return { total: this.seen, inWindow: this.recent.length, exhausted: this.recent.length > this.options.limit };
  }
}
