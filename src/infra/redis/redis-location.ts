import { Redis } from 'ioredis';
import type { GeoPoint, RiderLocationSnapshot } from '../../types/domain.js';
import { round3 } from '../../utils/geo.js';
import type { ILocationStore, NearestRiderCandidate } from '../interfaces.js';

const GEO_KEY = 'tomato:riders:geo';
const HEARTBEAT_KEY = 'tomato:riders:heartbeat';
const META_PREFIX = 'tomato:rider:loc:';

// Atomically evict only riders whose heartbeat is still <= cutoffMs at execution time.
const EVICT_EXPIRED_LUA = `
local expired = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if #expired == 0 then
  return {}
end
for _, id in ipairs(expired) do
  redis.call('ZREM', KEYS[1], id)
  redis.call('ZREM', KEYS[2], id)
end
return expired
`;

/**
 * Production Redis GEO location store:
 * - GEOADD/GEOSEARCH gives O(log(N) + M) spatial indexing and radius queries.
 * - ZADD/ZRANGEBYSCORE powers O(log(N) + K) 60-second silent-rider eviction.
 */
export class RedisLocationStore implements ILocationStore {
  private readonly redis: Redis;

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    this.redis.on('error', (err) => {
      if (process.env.NODE_ENV !== 'test') {
        console.error('[RedisLocationStore] Redis error:', err.message);
      }
    });
  }

  async init(): Promise<void> {
    await this.redis.ping();
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }

  async upsertRiderLocation(snapshot: RiderLocationSnapshot): Promise<void> {
    const pipeline = this.redis.pipeline();
    pipeline.geoadd(GEO_KEY, snapshot.lng, snapshot.lat, snapshot.rider_id);
    pipeline.zadd(HEARTBEAT_KEY, snapshot.updated_at_ms, snapshot.rider_id);
    pipeline.set(META_PREFIX + snapshot.rider_id, JSON.stringify(snapshot), 'EX', 3600);
    await pipeline.exec();
  }

  async getRiderLocation(riderId: string): Promise<RiderLocationSnapshot | null> {
    const raw = await this.redis.get(META_PREFIX + riderId);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as RiderLocationSnapshot;
    } catch {
      return null;
    }
  }

  async removeRiderFromDispatch(riderId: string): Promise<void> {
    const pipeline = this.redis.pipeline();
    pipeline.zrem(GEO_KEY, riderId);
    pipeline.zrem(HEARTBEAT_KEY, riderId);
    await pipeline.exec();
  }

  async findNearestRiders(
    center: GeoPoint,
    radiusKm: number,
    limit: number
  ): Promise<NearestRiderCandidate[]> {
    // Redis 6.2+ GEOSEARCH returns members sorted ascending by distance.
    const results = (await this.redis.call(
      'GEOSEARCH',
      GEO_KEY,
      'FROMLONLAT',
      String(center.lng),
      String(center.lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'COUNT',
      String(limit),
      'WITHDIST',
      'WITHCOORD'
    )) as Array<[string, string, [string, string]]>;

    if (!results || results.length === 0) return [];

    const metaKeys = results.map((r) => META_PREFIX + r[0]);
    const metas = await this.redis.mget(...metaKeys);

    const out: NearestRiderCandidate[] = [];
    for (let i = 0; i < results.length; i++) {
      const [riderId, distStr, [lngStr, latStr]] = results[i]!;
      const metaRaw = metas[i];
      let loc: RiderLocationSnapshot | null = null;
      if (metaRaw) {
        try {
          loc = JSON.parse(metaRaw) as RiderLocationSnapshot;
        } catch {
          loc = null;
        }
      }
      if (!loc) {
        loc = {
          rider_id: riderId,
          lat: Number(latStr),
          lng: Number(lngStr),
          updated_at: new Date().toISOString(),
          updated_at_ms: Date.now(),
        };
      }
      out.push({
        rider_id: riderId,
        distance_km: round3(Number(distStr)),
        location: loc,
      });
    }
    return out;
  }

  async findExpiredHeartbeatRiderIds(cutoffMs: number): Promise<string[]> {
    return this.redis.zrangebyscore(HEARTBEAT_KEY, '-inf', String(cutoffMs));
  }

  async evictExpiredRiders(cutoffMs: number): Promise<string[]> {
    const res = (await this.redis.eval(
      EVICT_EXPIRED_LUA,
      2,
      HEARTBEAT_KEY,
      GEO_KEY,
      String(cutoffMs)
    )) as string[] | null;
    return Array.isArray(res) ? res.map(String) : [];
  }

  async countOnlineRiders(): Promise<number> {
    return this.redis.zcard(HEARTBEAT_KEY);
  }
}
