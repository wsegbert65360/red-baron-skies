/**
 * Backoff for the USGS services. A blocked or throttled request is retried
 * after 8 s, then 16, 32 … capped at five minutes, so a failing service costs
 * a handful of console errors instead of a constant flood.
 */
export class Backoff {
  private failures = 0;
  private readyAt = 0;

  get ready(): boolean {
    return Date.now() >= this.readyAt;
  }

  reset(): void {
    this.failures = 0;
    this.readyAt = 0;
  }

  /** Record a failure and return how long to wait before the next attempt. */
  fail(): number {
    this.failures += 1;
    const wait = Math.min(5 * 60_000, 8000 * 2 ** (this.failures - 1));
    this.readyAt = Date.now() + wait;
    return wait;
  }
}
