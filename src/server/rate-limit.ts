/**
 * Sliding-window limiter for one actor (a socket): at most `limit` events in any `windowMs`.
 * Memory is bounded by `limit` timestamps.
 */
export class SlidingWindowLimiter {
  private hits: number[] = [];

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records an event if allowed. Returns 0 when allowed, else the milliseconds until the next slot. */
  take(): number {
    const t = this.now();
    const cutoff = t - this.windowMs;
    while (this.hits.length > 0 && (this.hits[0] as number) <= cutoff) this.hits.shift();
    if (this.hits.length >= this.limit) return Math.max(1, (this.hits[0] as number) + this.windowMs - t);
    this.hits.push(t);
    return 0;
  }
}

export interface CounterStore {
  incr(key: string): Promise<number>;
  pexpire(key: string, ms: number): Promise<unknown>;
}

/**
 * Fixed-window counter shared by every instance (Redis `INCR` + `PEXPIRE`).
 * Returns 0 when allowed, else the milliseconds until the window resets.
 */
export async function fixedWindowHit(
  store: CounterStore,
  key: string,
  limit: number,
  windowMs: number,
  now: number = Date.now(),
): Promise<number> {
  const window = Math.floor(now / windowMs);
  const k = `${key}:${window}`;
  const count = await store.incr(k);
  if (count === 1) await store.pexpire(k, windowMs);
  if (count > limit) return (window + 1) * windowMs - now;
  return 0;
}
