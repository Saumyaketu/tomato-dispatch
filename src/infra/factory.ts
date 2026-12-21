import type { AppConfig } from '../config.js';
import type { Infrastructure } from './interfaces.js';
import { MemoryLocationStore } from './memory/memory-location.js';
import { MemoryPubSub } from './memory/memory-pubsub.js';
import { MemoryDispatchQueue } from './memory/memory-queue.js';
import { MemoryRateLimiter } from './memory/memory-ratelimit.js';
import { MemoryDataStore } from './memory/memory-store.js';
import { PostgresDataStore } from './pg/pg-store.js';
import { RedisLocationStore } from './redis/redis-location.js';
import { RedisPubSub } from './redis/redis-pubsub.js';
import { RedisDispatchQueue } from './redis/redis-queue.js';
import { RedisRateLimiter } from './redis/redis-ratelimit.js';

export async function createInfrastructure(config: AppConfig): Promise<Infrastructure> {
  if (config.storageMode === 'postgres-redis') {
    if (!config.databaseUrl || !config.redisUrl) {
      throw new Error('DATABASE_URL and REDIS_URL are required when STORAGE_MODE=postgres-redis');
    }
    const store = new PostgresDataStore(config.databaseUrl);
    const locations = new RedisLocationStore(config.redisUrl);
    const queue = new RedisDispatchQueue(config.redisUrl);
    const pubsub = new RedisPubSub(config.redisUrl);
    const rateLimiter = new RedisRateLimiter(config.redisUrl);

    await Promise.all([store.init(), locations.init(), queue.init(), pubsub.init()]);

    return {
      mode: 'postgres-redis',
      store,
      locations,
      queue,
      pubsub,
      rateLimiter,
      async close() {
        await Promise.allSettled([
          queue.close(),
          pubsub.close(),
          locations.close(),
          rateLimiter.close(),
          store.close(),
        ]);
      },
    };
  }

  const store = new MemoryDataStore();
  const locations = new MemoryLocationStore();
  const queue = new MemoryDispatchQueue();
  const pubsub = new MemoryPubSub();
  const rateLimiter = new MemoryRateLimiter();

  await Promise.all([store.init(), locations.init(), queue.init(), pubsub.init()]);

  return {
    mode: 'memory',
    store,
    locations,
    queue,
    pubsub,
    rateLimiter,
    async close() {
      await Promise.allSettled([
        queue.close(),
        pubsub.close(),
        locations.close(),
        rateLimiter.close(),
        store.close(),
      ]);
    },
  };
}
