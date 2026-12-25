import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createInfrastructure } from '../src/infra/factory.js';
import { PostgresDataStore } from '../src/infra/pg/pg-store.js';
import { generateId, signWebhookPayload } from '../src/utils/crypto.js';

interface RecordedQuery {
  sql: string;
  params: unknown[] | undefined;
}

describe('PostgresDataStore SQL Contract & Optional Live PG+Redis Tests', () => {
  it('verifies PostgresDataStore SQL guards, batching, and shared batch_id updates', async () => {
    const store = new PostgresDataStore('postgres://tomato:tomato@127.0.0.1:5432/tomato');
    const queries: RecordedQuery[] = [];

    const mockPool = (store as unknown as {
      pool: {
        query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>;
        connect: () => Promise<{
          query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }>;
          release: () => void;
        }>;
        end: () => Promise<void>;
      };
    }).pool;

    // 1. updateRiderPing returns wasOffline via CTE
    mockPool.query = async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes('WITH prev AS')) {
        return {
          rowCount: 1,
          rows: [
            {
              id: 'r1',
              user_id: 'u1',
              name: 'Rider 1',
              capacity: 2,
              active_load: 0,
              online: true,
              last_lat: 12.97,
              last_lng: 77.59,
              last_ping_at: new Date().toISOString(),
              last_ping_ms: 2000,
              created_at: new Date().toISOString(),
              was_offline: true,
            },
          ],
        };
      }
      if (sql.includes('WHERE id = $1 AND status IN')) {
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('last_ping_ms IS NULL OR last_ping_ms <=')) {
        return { rowCount: 1, rows: [{ id: 'r1' }] };
      }
      if (sql.includes('FROM riders') && sql.includes('online = TRUE AND active_load < capacity')) {
        return {
          rowCount: 1,
          rows: [
            {
              id: 'r1',
              user_id: 'u1',
              name: 'Rider 1',
              capacity: 2,
              active_load: 1,
              online: true,
              last_lat: 12.97,
              last_lng: 77.59,
              last_ping_at: null,
              last_ping_ms: null,
              created_at: new Date().toISOString(),
            },
          ],
        };
      }
      if (sql.includes('FROM dispatch_offers') && sql.includes('status = \'PENDING\'')) {
        return { rowCount: 1, rows: [{ id: 'off1', rider_id: 'r1' }] };
      }
      if (sql.includes('FROM orders') && sql.includes('status IN (\'READY\', \'PICKED_UP\')')) {
        return { rowCount: 0, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    };

    try {
      const pingRes = await store.updateRiderPing('r1', { lat: 12.97, lng: 77.59 }, 2000, new Date(2000).toISOString());
      assert.ok(pingRes);
      assert.equal(pingRes.wasOffline, true);
      assert.equal(pingRes.rider.online, true);

      // 2. updateOrderEta enforces status IN ('READY', 'PICKED_UP')
      const etaRes = await store.updateOrderEta('o1', 120, 1.5);
      assert.equal(etaRes, null);
      assert.ok(queries.some((q) => q.sql.includes("status IN ('READY', 'PICKED_UP')")));

      // 3. markRidersOffline passes cutoffMs guard
      const offlineIds = await store.markRidersOffline(['r1'], 1000);
      assert.deepEqual(offlineIds, ['r1']);
      assert.ok(queries.some((q) => q.sql.includes('last_ping_ms <= $2') && q.params?.[1] === 1000));

      // 4. getRiderDispatchCandidates runs 3 parallel queries and assembles map
      const candMap = await store.getRiderDispatchCandidates(['r1'], 5000);
      assert.equal(candMap.size, 1);
      assert.deepEqual(candMap.get('r1')!.pendingOfferIds, ['off1']);

      // 5. acceptOfferAtomic backfills shared batch_id on active assignments & orders
      const txQueries: RecordedQuery[] = [];
      const nowIso = new Date().toISOString();
      mockPool.connect = async () => ({
        query: async (sql: string, params?: unknown[]) => {
          txQueries.push({ sql, params });
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
            return { rowCount: 0, rows: [] };
          }
          if (sql.startsWith('SELECT * FROM dispatch_offers WHERE id = $1')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: 'off2',
                  order_id: 'o2',
                  rider_id: 'r1',
                  status: 'PENDING',
                  distance_km: 0.5,
                  score: 0.5,
                  is_batched: true,
                  batch_id: 'batch-123',
                  expires_at: new Date(Date.now() + 30_000).toISOString(),
                  expires_at_ms: Date.now() + 30_000,
                  responded_at: null,
                  created_at: nowIso,
                },
              ],
            };
          }
          if (sql.startsWith('SELECT * FROM orders WHERE id = $1 FOR UPDATE')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: 'o2',
                  customer_id: 'c1',
                  restaurant_id: 'rest1',
                  rider_id: null,
                  status: 'READY',
                  payment_status: 'PAID',
                  items: [],
                  subtotal: 100,
                  surge_fee: 0,
                  surge_multiplier: 1,
                  total: 100,
                  pickup_lat: 12.97,
                  pickup_lng: 77.59,
                  dropoff_lat: 12.98,
                  dropoff_lng: 77.6,
                  batch_id: null,
                  placed_at: nowIso,
                  status_history: [],
                  created_at: nowIso,
                  updated_at: nowIso,
                },
              ],
            };
          }
          if (sql.startsWith('SELECT * FROM riders WHERE id = $1 FOR UPDATE')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: 'r1',
                  user_id: 'u1',
                  name: 'Rider 1',
                  capacity: 2,
                  active_load: 1,
                  online: true,
                  last_lat: 12.97,
                  last_lng: 77.59,
                  last_ping_at: nowIso,
                  last_ping_ms: Date.now(),
                  created_at: nowIso,
                },
              ],
            };
          }
          if (sql.includes('SELECT batch_id FROM assignments')) {
            return { rowCount: 0, rows: [] };
          }
          if (sql.startsWith('UPDATE dispatch_offers SET status = \'ACCEPTED\'')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: 'off2',
                  order_id: 'o2',
                  rider_id: 'r1',
                  status: 'ACCEPTED',
                  distance_km: 0.5,
                  score: 0.5,
                  is_batched: true,
                  batch_id: 'batch-123',
                  expires_at: new Date(Date.now() + 30_000).toISOString(),
                  expires_at_ms: Date.now() + 30_000,
                  responded_at: nowIso,
                  created_at: nowIso,
                },
              ],
            };
          }
          if (sql.startsWith('INSERT INTO assignments')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: 'asg2',
                  order_id: 'o2',
                  rider_id: 'r1',
                  offer_id: 'off2',
                  batch_id: 'batch-123',
                  status: 'ACTIVE',
                  assigned_at: nowIso,
                  ended_at: null,
                },
              ],
            };
          }
          if (sql.startsWith('UPDATE orders') && sql.includes('SET rider_id = $2')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: 'o2',
                  customer_id: 'c1',
                  restaurant_id: 'rest1',
                  rider_id: 'r1',
                  status: 'READY',
                  payment_status: 'PAID',
                  items: [],
                  subtotal: 100,
                  surge_fee: 0,
                  surge_multiplier: 1,
                  total: 100,
                  pickup_lat: 12.97,
                  pickup_lng: 77.59,
                  dropoff_lat: 12.98,
                  dropoff_lng: 77.6,
                  batch_id: 'batch-123',
                  placed_at: nowIso,
                  status_history: [],
                  created_at: nowIso,
                  updated_at: nowIso,
                },
              ],
            };
          }
          if (sql.startsWith('UPDATE riders SET active_load = active_load + 1')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: 'r1',
                  user_id: 'u1',
                  name: 'Rider 1',
                  capacity: 2,
                  active_load: 2,
                  online: true,
                  last_lat: 12.97,
                  last_lng: 77.59,
                  last_ping_at: nowIso,
                  last_ping_ms: Date.now(),
                  created_at: nowIso,
                },
              ],
            };
          }
          return { rowCount: 0, rows: [] };
        },
        release: () => {},
      });

      const acc = await store.acceptOfferAtomic({
        offerId: 'off2',
        riderId: 'r1',
        nowMs: Date.now(),
        nowIso,
        etaSeconds: 420,
        distanceRemainingKm: 2.1,
      });
      assert.equal(acc.ok, true);
      assert.ok(
        txQueries.some(
          (q) => q.sql.includes('UPDATE assignments SET batch_id = $2') && q.params?.[1] === 'batch-123'
        )
      );
      assert.ok(
        txQueries.some(
          (q) => q.sql.includes('UPDATE orders SET batch_id = $2') && q.params?.[1] === 'batch-123'
        )
      );
    } finally {
      await store.close();
    }
  });

  const livePgRedisEnabled =
    process.env.RUN_PG_REDIS_TESTS === 'true' &&
    Boolean(process.env.DATABASE_URL) &&
    Boolean(process.env.REDIS_URL);

  it(
    'runs end-to-end lifecycle on live postgres-redis infrastructure when enabled',
    { skip: !livePgRedisEnabled },
    async () => {
      const config = loadConfig({
        port: 0,
        nodeEnv: 'test',
        storageMode: 'postgres-redis',
        rateLimitEnabled: false,
      });
      const infra = await createInfrastructure(config);
      const ctx = await buildApp(config, infra);
      ctx.worker.start();

      try {
        const actors = await ctx.auth.createEvalActors({
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: { lat: 12.9716, lng: 77.5946 },
          rider_capacity: 2,
        });
        const cust = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.customers[0]!.token));
        const rest = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.restaurants[0]!.token));
        const rider = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.riders[0]!.token));

        const { order } = await ctx.orders.createOrder({
          actor: cust,
          idempotencyKey: `pg-live-${generateId()}`,
          input: { restaurant_id: actors.restaurants[0]!.id, total: 150 },
        });
        const payBody = JSON.stringify({
          id: `evt_pg_${generateId()}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: 150 },
        });
        await ctx.payments.handleWebhook({
          rawBody: payBody,
          signatureHeader: signWebhookPayload(
            config.paymentWebhookSecret,
            payBody,
            Math.floor(Date.now() / 1000)
          ),
        });
        await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'ACCEPTED' });
        await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'READY' });

        let offers = await ctx.dispatch.getOffersForRider(actors.riders[0]!.id);
        const deadline = Date.now() + 2000;
        while (offers.length === 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 30));
          offers = await ctx.dispatch.getOffersForRider(actors.riders[0]!.id);
        }
        assert.equal(offers.length, 1);

        await ctx.dispatch.acceptOffer(actors.riders[0]!.id, offers[0]!.offer_id);
        await ctx.orders.transitionStatus({ actor: rider, orderId: order.id, targetStatus: 'PICKED_UP' });
        const delivered = await ctx.orders.transitionStatus({
          actor: rider,
          orderId: order.id,
          targetStatus: 'DELIVERED',
        });
        assert.equal(delivered.status, 'DELIVERED');
      } finally {
        await ctx.worker.stop();
        await ctx.app.close();
        await infra.close();
      }
    }
  );
});
