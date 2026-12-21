import { Redis } from 'ioredis';
import type { DispatchJob } from '../../types/domain.js';
import type { IDispatchQueue } from '../interfaces.js';

const READY_KEY = 'tomato:dispatch:queue';
const DELAYED_KEY = 'tomato:dispatch:delayed';

export class RedisDispatchQueue implements IDispatchQueue {
  private readonly producer: Redis;
  private readonly consumer: Redis;

  constructor(redisUrl: string) {
    this.producer = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    this.consumer = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
  }

  async init(): Promise<void> {
    await this.producer.ping();
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.producer.quit(), this.consumer.quit()]);
  }

  private async promoteDelayed(nowMs: number): Promise<void> {
    const due = await this.producer.zrangebyscore(DELAYED_KEY, '-inf', String(nowMs));
    if (due.length === 0) return;
    const pipeline = this.producer.pipeline();
    for (const raw of due) {
      pipeline.zrem(DELAYED_KEY, raw);
      pipeline.lpush(READY_KEY, raw);
    }
    await pipeline.exec();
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
    await this.promoteDelayed(Date.now());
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
