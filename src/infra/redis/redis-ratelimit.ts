import { Redis } from 'ioredis';
import type { IRateLimiter, RateLimitResult } from '../interfaces.js';

export class RedisRateLimiter implements IRateLimiter {
  private readonly redis: Redis;

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
    this.redis.on('error', (err) => {
      if (process.env.NODE_ENV !== 'test') {
        console.error('[RedisRateLimiter] Redis error:', err.message);
      }
    });
  }

  async check(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const windowBucket = Math.floor(Date.now() / (windowSeconds * 1000));
    const redisKey = `tomato:rl:${key}:${windowBucket}`;
    const count = await this.redis.incr(redisKey);
    if (count === 1) {
      await this.redis.expire(redisKey, windowSeconds + 1);
    }
    const ttl = await this.redis.ttl(redisKey);
    return {
      allowed: count <= limit,
      limit,
      remaining: Math.max(0, limit - count),
      resetSeconds: ttl > 0 ? ttl : windowSeconds,
    };
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
