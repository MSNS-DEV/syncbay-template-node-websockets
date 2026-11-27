import { describe, expect, it } from "vitest";
import { type CounterStore, fixedWindowHit, SlidingWindowLimiter } from "../../src/server/rate-limit.ts";

describe("SlidingWindowLimiter", () => {
  it("allows `limit` events per window and reports the wait", () => {
    let now = 1_000;
    const l = new SlidingWindowLimiter(10, 10_000, () => now);
    for (let i = 0; i < 10; i++) {
      expect(l.take()).toBe(0);
      now += 100;
    }
    // 11th event at t=2000: the first slot frees at 1000 + 10000.
    expect(l.take()).toBe(9_000);
    now = 11_000;
    expect(l.take()).toBe(0); // first hit expired
    expect(l.take()).toBeGreaterThan(0); // second hit (t=1100) still in window
    now = 11_100;
    expect(l.take()).toBe(0);
  });

  it("refused events do not consume slots", () => {
    let now = 0;
    const l = new SlidingWindowLimiter(2, 1_000, () => now);
    l.take();
    l.take();
    for (let i = 0; i < 50; i++) expect(l.take()).toBeGreaterThan(0);
    now = 1_000;
    expect(l.take()).toBe(0);
    expect(l.take()).toBe(0);
    expect(l.take()).toBeGreaterThan(0);
  });
});

class MemoryCounter implements CounterStore {
  values = new Map<string, number>();
  ttls = new Map<string, number>();
  async incr(key: string) {
    const v = (this.values.get(key) ?? 0) + 1;
    this.values.set(key, v);
    return v;
  }
  async pexpire(key: string, ms: number) {
    this.ttls.set(key, ms);
    return 1;
  }
}

describe("fixedWindowHit", () => {
  it("counts per window and sets the TTL once", async () => {
    const store = new MemoryCounter();
    const t = 120_000; // start of a window
    for (let i = 0; i < 5; i++) expect(await fixedWindowHit(store, "rl:x", 5, 60_000, t + i)).toBe(0);
    expect(await fixedWindowHit(store, "rl:x", 5, 60_000, t + 10_000)).toBe(50_000);
    expect(store.ttls.get("rl:x:2")).toBe(60_000);
    expect(store.ttls.size).toBe(1);
    expect(await fixedWindowHit(store, "rl:x", 5, 60_000, t + 60_000)).toBe(0); // next window
  });
});
