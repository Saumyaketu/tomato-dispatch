import { Redis } from 'ioredis';
import type { IRateLimiter, RateLimitResult } from '../interfaces.js';

// Atomic sliding-window rate limiter matching MemoryRateLimiter semantics.
const SLIDING_WINDOW_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
local cutoff = now - window_ms

redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)

if count >= limit then
  local oldest_arr = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldest = tonumber(oldest_arr[2]) or now
  local reset_sec = math.max(1, math.ceil((oldest + window_ms - now) / 1000))
  return {0, 0, reset_sec}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window_ms + 1000)
local new_count = count + 1
local oldest_arr = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local oldest = tonumber(oldest_arr[2]) or now
local reset_sec = math.max(1, math.ceil((oldest + window_ms - now) / 1000))
return {1, math.max(0, limit - new_count), reset_sec}
`;

export class RedisRateLimiter implements IRateLimiter {
  private readonly redis: Redis;
  private seq = 0;

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
    this.redis.on('error', (err) => {
      if (process.env.NODE_ENV !== 'test') {
        console.error('[RedisRateLimiter] Redis error:', err.message);
      }
    });
  }

  async check(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
    const now = Date.now();
    const windowMs = windowSeconds * 1000;
    this.seq = (this.seq + 1) % 1_000_000;
    const member = `${now}:${this.seq}:${Math.random().toString(36).slice(2, 8)}`;
    const redisKey = `tomato:rl:${key}`;

    const res = (await this.redis.eval(
      SLIDING_WINDOW_LUA,
      1,
      redisKey,
      String(now),
      String(windowMs),
      String(limit),
      member
    )) as [number | string, number | string, number | string];

    return {
      allowed: Number(res[0]) === 1,
      limit,
      remaining: Number(res[1]),
      resetSeconds: Number(res[2]),
    };
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
