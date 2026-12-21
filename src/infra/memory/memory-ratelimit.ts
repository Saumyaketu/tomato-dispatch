import type { IRateLimiter, RateLimitResult } from '../interfaces.js';

interface Bucket {
  timestamps: number[];
}

export class MemoryRateLimiter implements IRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private cleanupTimer: NodeJS.Timeout;

  constructor() {
    this.cleanupTimer = setInterval(() => this.gc(), 60_000);
    this.cleanupTimer.unref();
  }

  private gc(): void {
    const now = Date.now();
    for (const [k, b] of this.buckets.entries()) {
      if (b.timestamps.length === 0 || now - b.timestamps[b.timestamps.length - 1]! > 120_000) {
        this.buckets.delete(k);
      }
    }
  }

  async check(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const now = Date.now();
    const windowMs = windowSeconds * 1000;
    const cutoff = now - windowMs;

    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { timestamps: [] };
      this.buckets.set(key, bucket);
    }

    while (bucket.timestamps.length > 0 && bucket.timestamps[0]! <= cutoff) {
      bucket.timestamps.shift();
    }

    if (bucket.timestamps.length >= limit) {
      const oldest = bucket.timestamps[0] ?? now;
      const resetSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
      return {
        allowed: false,
        limit,
        remaining: 0,
        resetSeconds,
      };
    }

    bucket.timestamps.push(now);
    const oldest = bucket.timestamps[0] ?? now;
    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - bucket.timestamps.length),
      resetSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
    };
  }

  async close(): Promise<void> {
    clearInterval(this.cleanupTimer);
    this.buckets.clear();
  }
}
