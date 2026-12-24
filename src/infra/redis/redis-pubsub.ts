import { Redis } from 'ioredis';
import type { TrackingEvent } from '../../types/domain.js';
import type { IPubSub } from '../interfaces.js';

export class RedisPubSub implements IPubSub {
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly handlers = new Map<string, Set<(event: TrackingEvent) => void>>();
  private readonly subscribedChannels = new Set<string>();
  private readonly channelLocks = new Map<string, Promise<void>>();

  constructor(redisUrl: string) {
    this.pub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    this.sub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    const onError = (role: string) => (err: Error) => {
      if (process.env.NODE_ENV !== 'test') {
        console.error(`[RedisPubSub:${role}] Redis error:`, err.message);
      }
    };
    this.pub.on('error', onError('pub'));
    this.sub.on('error', onError('sub'));
    this.sub.on('message', (channel, message) => {
      const set = this.handlers.get(channel);
      if (!set || set.size === 0) return;
      try {
        const parsed = JSON.parse(message) as TrackingEvent;
        for (const h of set) h(parsed);
      } catch {
        // ignore malformed message
      }
    });
  }

  private withChannelLock<T>(channel: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.channelLocks.get(channel) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    this.channelLocks.set(channel, tail);
    void tail.finally(() => {
      if (this.channelLocks.get(channel) === tail) {
        this.channelLocks.delete(channel);
      }
    });
    return run;
  }

  async init(): Promise<void> {
    await this.pub.ping();
  }

  async close(): Promise<void> {
    this.handlers.clear();
    this.subscribedChannels.clear();
    await Promise.allSettled([this.pub.quit(), this.sub.quit()]);
  }

  async publish(channel: string, event: TrackingEvent): Promise<void> {
    await this.pub.publish(channel, JSON.stringify(event));
  }

  async subscribe(channel: string, handler: (event: TrackingEvent) => void): Promise<() => void> {
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    // Register handler before awaiting SUBSCRIBE so early messages are never dropped.
    set.add(handler);

    await this.withChannelLock(channel, async () => {
      const current = this.handlers.get(channel);
      if (!this.subscribedChannels.has(channel) && current && current.size > 0) {
        await this.sub.subscribe(channel);
        this.subscribedChannels.add(channel);
      }
    });

    return async () => {
      const current = this.handlers.get(channel);
      if (!current) return;
      current.delete(handler);
      if (current.size > 0) return;

      await this.withChannelLock(channel, async () => {
        const latest = this.handlers.get(channel);
        if (latest && latest.size === 0) {
          this.handlers.delete(channel);
          if (this.subscribedChannels.has(channel)) {
            await this.sub.unsubscribe(channel);
            this.subscribedChannels.delete(channel);
          }
        }
      });
    };
  }
}
