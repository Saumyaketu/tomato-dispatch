import { Redis } from 'ioredis';
import type { DispatchJob } from '../../types/domain.js';
import type { IDispatchQueue } from '../interfaces.js';

const READY_KEY = 'tomato:dispatch:queue';
const DELAYED_KEY = 'tomato:dispatch:delayed';
const PROMOTE_BATCH_LIMIT = 100;

const PROMOTE_DELAYED_LUA = `
local items = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
if #items == 0 then
  return 0
end
local moved = 0
for _, item in ipairs(items) do
  if redis.call('ZREM', KEYS[1], item) == 1 then
    redis.call('LPUSH', KEYS[2], item)
    moved = moved + 1
  end
end
return moved
`;

export class RedisDispatchQueue implements IDispatchQueue {
  private readonly producer: Redis;
  private readonly consumer: Redis;
  private promoteTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(redisUrl: string) {
    this.producer = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    this.consumer = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    const onError = (role: string) => (err: Error) => {
      if (process.env.NODE_ENV !== 'test') {
        console.error(`[RedisDispatchQueue:${role}] Redis error:`, err.message);
      }
    };
    this.producer.on('error', onError('producer'));
    this.consumer.on('error', onError('consumer'));
  }

  async init(): Promise<void> {
    await this.producer.ping();
    if (!this.promoteTimer) {
      this.promoteTimer = setInterval(() => {
        if (this.closed) return;
        void this.promoteDelayed(Date.now()).catch(() => {});
      }, 100);
      this.promoteTimer.unref();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.promoteTimer) {
      clearInterval(this.promoteTimer);
      this.promoteTimer = null;
    }
    await Promise.allSettled([this.producer.quit(), this.consumer.quit()]);
  }

  private async promoteDelayed(nowMs: number): Promise<number> {
    if (this.closed) return 0;
    const moved = await this.producer.eval(
      PROMOTE_DELAYED_LUA,
      2,
      DELAYED_KEY,
      READY_KEY,
      String(nowMs),
      String(PROMOTE_BATCH_LIMIT)
    );
    return Number(moved) || 0;
  }

  async enqueue(job: DispatchJob): Promise<void> {
    const payload = JSON.stringify(job);
    if (job.available_at_ms > Date.now()) {
      await this.producer.zadd(DELAYED_KEY, job.available_at_ms, payload);
      return;
    }
    await this.producer.lpush(READY_KEY, payload);
  }

  async dequeue(timeoutMs: number): Promise<DispatchJob | null> {
    const immediate = await this.consumer.rpop(READY_KEY);
    if (immediate) {
      try {
        return JSON.parse(immediate) as DispatchJob;
      } catch {
        return null;
      }
    }

    await this.promoteDelayed(Date.now());
    const afterPromote = await this.consumer.rpop(READY_KEY);
    if (afterPromote) {
      try {
        return JSON.parse(afterPromote) as DispatchJob;
      } catch {
        return null;
      }
    }

    const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    const res = await this.consumer.brpop(READY_KEY, timeoutSec);
    if (!res) return null;
    try {
      return JSON.parse(res[1]) as DispatchJob;
    } catch {
      return null;
    }
  }

  async size(): Promise<number> {
    const [r, d] = await Promise.all([
      this.producer.llen(READY_KEY),
      this.producer.zcard(DELAYED_KEY),
    ]);
    return r + d;
  }
}
