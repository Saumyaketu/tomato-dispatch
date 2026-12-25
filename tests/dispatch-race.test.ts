import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createInfrastructure } from '../src/infra/factory.js';
import { MemoryLocationStore } from '../src/infra/memory/memory-location.js';
import { RedisLocationStore } from '../src/infra/redis/redis-location.js';
import { RedisPubSub } from '../src/infra/redis/redis-pubsub.js';
import { RedisRateLimiter } from '../src/infra/redis/redis-ratelimit.js';
import { generateId, signWebhookPayload } from '../src/utils/crypto.js';
import { computeBatchDetourKm } from '../src/utils/geo.js';

describe('G1 Dispatch Concurrency, Timeout, Offline & Scale Race Tests', () => {
  it('prevents double assignment when multiple offers exist and are accepted in parallel', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: false,
      offerTimeoutSeconds: 30,
      dispatchWorkerPollMs: 15,
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);

    try {
      const actors = await ctx.auth.createEvalActors({
        riders: 10,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      const cust = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.customers[0]!.token));
      const rest = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.restaurants[0]!.token));

      const { order } = await ctx.orders.createOrder({
        actor: cust,
        idempotencyKey: `race-${generateId()}`,
        input: { restaurant_id: actors.restaurants[0]!.id, total: 250 },
      });

      const body = JSON.stringify({
        id: `evt_race_${generateId()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 250 },
      });
      await ctx.payments.handleWebhook({
        rawBody: body,
        signatureHeader: signWebhookPayload(config.paymentWebhookSecret, body, Math.floor(Date.now() / 1000)),
      });
      await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'ACCEPTED' });
      await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'READY' });

      // Artificially create 10 simultaneous pending offers for the same order (worst-case race).
      const nowMs = Date.now();
      const offers = await Promise.all(
        actors.riders.map((r) =>
          ctx.infra.store.createOffer({
            id: generateId(),
            order_id: order.id,
            rider_id: r.id,
            status: 'PENDING',
            distance_km: 0.5,
            score: 0.5,
            is_batched: false,
            batch_id: null,
            expires_at: new Date(nowMs + 30_000).toISOString(),
            expires_at_ms: nowMs + 30_000,
            responded_at: null,
            created_at: new Date(nowMs).toISOString(),
          })
        )
      );

      // Fire all 10 accepts at the exact same instant.
      const results = await Promise.allSettled(
        offers.map((off) => ctx.dispatch.acceptOffer(off.rider_id, off.id))
      );

      const successes = results.filter((r) => r.status === 'fulfilled');
      const failures = results.filter((r) => r.status === 'rejected');
      assert.equal(successes.length, 1, 'EXACTLY one rider must win the order');
      assert.equal(failures.length, 9, 'All other 9 riders must fail atomically');

      const activeAssignments = await ctx.infra.store.listActiveAssignmentsForOrder(order.id);
      assert.equal(activeAssignments.length, 1);
    } finally {
      await ctx.app.close();
      await infra.close();
    }
  });

  it('rejects late accept after 30s timeout and moves order to next rider', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: false,
      offerTimeoutSeconds: 1, // fast test window
      dispatchWorkerPollMs: 15,
      offerSweeperIntervalMs: 10000, // disable sweeper tick to prove accept itself enforces timeout!
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);

    try {
      const actors = await ctx.auth.createEvalActors({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 1,
      });
      const restLoc = (await ctx.infra.store.getRestaurantById(actors.restaurants[0]!.id))!.location;
      await ctx.riders.ingestLocationPing({
        riderId: actors.riders[0]!.id,
        lat: restLoc.lat + 0.0005,
        lng: restLoc.lng + 0.0005,
      });
      await ctx.riders.ingestLocationPing({
        riderId: actors.riders[1]!.id,
        lat: restLoc.lat + 0.002,
        lng: restLoc.lng + 0.002,
      });

      const cust = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.customers[0]!.token));
      const rest = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.restaurants[0]!.token));
      const { order } = await ctx.orders.createOrder({
        actor: cust,
        idempotencyKey: `timeout-${generateId()}`,
        input: { restaurant_id: actors.restaurants[0]!.id, total: 100 },
      });
      const body = JSON.stringify({
        id: `evt_to_${generateId()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 100 },
      });
      await ctx.payments.handleWebhook({
        rawBody: body,
        signatureHeader: signWebhookPayload(config.paymentWebhookSecret, body, Math.floor(Date.now() / 1000)),
      });
      await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'ACCEPTED' });
      await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'READY' });

      // Process initial dispatch job directly from queue
      const job1 = await ctx.infra.queue.dequeue(500);
      assert.ok(job1);
      const offer1 = await ctx.dispatch.processDispatchJob(job1);
      assert.ok(offer1);
      assert.equal(offer1.rider_id, actors.riders[0]!.id);

      // Wait past timeout without running sweeper
      await new Promise((r) => setTimeout(r, 1150));

      // Late accept MUST fail with OFFER_EXPIRED and re-enqueue next rider
      await assert.rejects(
        () => ctx.dispatch.acceptOffer(offer1.rider_id, offer1.id),
        (err: { code?: string }) => err.code === 'OFFER_EXPIRED'
      );

      // Process redispatch job -> must go to rider #2
      const job2 = await ctx.infra.queue.dequeue(500);
      assert.ok(job2);
      const offer2 = await ctx.dispatch.processDispatchJob(job2);
      assert.ok(offer2);
      assert.equal(offer2.rider_id, actors.riders[1]!.id);

      const accepted = await ctx.dispatch.acceptOffer(offer2.rider_id, offer2.id);
      assert.equal(accepted.status, 'ACCEPTED');
    } finally {
      await ctx.app.close();
      await infra.close();
    }
  });

  it('never exceeds rider carrying capacity under concurrent accept bursts and supports 2-order batching', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: false,
      batchPickupRadiusKm: 1.5,
      batchMaxDetourKm: 5.0,
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);

    try {
      const actors = await ctx.auth.createEvalActors({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      const riderId = actors.riders[0]!.id;
      const restId = actors.restaurants[0]!.id;
      const cust = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.customers[0]!.token));
      const rest = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.restaurants[0]!.token));

      // Create 5 READY orders and offer all 5 simultaneously to the single capacity-2 rider
      const offers = [];
      for (let i = 0; i < 5; i++) {
        const { order } = await ctx.orders.createOrder({
          actor: cust,
          idempotencyKey: `cap-${i}-${generateId()}`,
          input: { restaurant_id: restId, total: 150 },
        });
        const body = JSON.stringify({
          id: `evt_cap_${i}_${generateId()}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: 150 },
        });
        await ctx.payments.handleWebhook({
          rawBody: body,
          signatureHeader: signWebhookPayload(config.paymentWebhookSecret, body, Math.floor(Date.now() / 1000)),
        });
        await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'ACCEPTED' });
        await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'READY' });
        const nowMs = Date.now();
        offers.push(
          await ctx.infra.store.createOffer({
            id: generateId(),
            order_id: order.id,
            rider_id: riderId,
            status: 'PENDING',
            distance_km: 0.4,
            score: 0.4,
            is_batched: i > 0,
            batch_id: 'batch-demo-1',
            expires_at: new Date(nowMs + 30_000).toISOString(),
            expires_at_ms: nowMs + 30_000,
            responded_at: null,
            created_at: new Date(nowMs).toISOString(),
          })
        );
      }

      const results = await Promise.allSettled(
        offers.map((off) => ctx.dispatch.acceptOffer(riderId, off.id))
      );
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 2, 'Capacity-2 rider must accept at most 2 orders');
      assert.equal(rejected.length, 3, 'Remaining 3 offers must be rejected with capacity error');

      const rider = await ctx.infra.store.getRiderById(riderId);
      assert.equal(rider!.active_load, 2);
    } finally {
      await ctx.app.close();
      await infra.close();
    }
  });

  it('marks riders silent for 60s offline and brings them back on next ping (M3)', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      riderOfflineSeconds: 60,
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);
    try {
      const actors = await ctx.auth.createEvalActors({
        riders: 1,
        restaurants: 0,
        customers: 0,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      const riderId = actors.riders[0]!.id;
      assert.equal((await ctx.infra.store.getRiderById(riderId))!.online, true);

      // Simulate 65 seconds elapsed
      const evicted = await ctx.riders.sweepOfflineRiders(Date.now() + 65_000);
      assert.deepEqual(evicted, [riderId]);
      assert.equal((await ctx.infra.store.getRiderById(riderId))!.online, false);

      // Next ping restores online status
      await ctx.riders.ingestLocationPing({ riderId, lat: 12.972, lng: 77.595 });
      assert.equal((await ctx.infra.store.getRiderById(riderId))!.online, true);
    } finally {
      await ctx.app.close();
      await infra.close();
    }
  });

  it('handles evaluator-scale burst: 100 riders, 300 orders with zero double assignment and surge awareness', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: false,
      dispatchWorkerPollMs: 10,
      offerSweeperIntervalMs: 250,
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);
    ctx.worker.start();

    try {
      const actors = await ctx.auth.createEvalActors({
        riders: 100,
        restaurants: 15,
        customers: 50,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });

      // Create, pay, accept, and mark READY 300 orders simultaneously
      const orderIds: string[] = [];
      await Promise.all(
        Array.from({ length: 300 }, async (_, i) => {
          const cust = await ctx.auth.resolveContext(
            ctx.auth.verifyToken(actors.customers[i % actors.customers.length]!.token)
          );
          const restActor = actors.restaurants[i % actors.restaurants.length]!;
          const rest = await ctx.auth.resolveContext(ctx.auth.verifyToken(restActor.token));
          const { order } = await ctx.orders.createOrder({
            actor: cust,
            idempotencyKey: `stress-${i}-${generateId()}`,
            input: { restaurant_id: restActor.id, total: 200 },
          });
          const body = JSON.stringify({
            id: `evt_stress_${i}_${generateId()}`,
            type: 'payment.succeeded',
            data: { order_id: order.id, amount: 200 },
          });
          await ctx.payments.handleWebhook({
            rawBody: body,
            signatureHeader: signWebhookPayload(config.paymentWebhookSecret, body, Math.floor(Date.now() / 1000)),
          });
          await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'ACCEPTED' });
          await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'READY' });
          orderIds.push(order.id);
        })
      );

      // Verify surge detection triggers under 300 orders vs 200 initial slots
      const surge = await ctx.dispatch.getSurgeSnapshot();
      assert.equal(surge.demand_open_orders, 300);
      assert.equal(surge.supply_available_slots, 200);
      assert.equal(surge.surge_active, true);
      assert.ok(surge.surge_multiplier > 1);

      // Riders accept and deliver waves until all 300 orders finish
      const delivered = new Set<string>();
      const deadline = Date.now() + 20_000;
      while (delivered.size < 300 && Date.now() < deadline) {
        await Promise.all(
          actors.riders.map(async (r) => {
            const offers = await ctx.dispatch.getOffersForRider(r.id);
            const riderAuth = await ctx.auth.resolveContext(ctx.auth.verifyToken(r.token));
            for (const off of offers) {
              try {
                await ctx.dispatch.acceptOffer(r.id, off.offer_id);
                await ctx.orders.transitionStatus({
                  actor: riderAuth,
                  orderId: off.order_id,
                  targetStatus: 'PICKED_UP',
                });
                await ctx.orders.transitionStatus({
                  actor: riderAuth,
                  orderId: off.order_id,
                  targetStatus: 'DELIVERED',
                });
                delivered.add(off.order_id);
              } catch {
                // conflict handled safely
              }
            }
          })
        );
        if (delivered.size < 300) {
          await new Promise((r) => setTimeout(r, 30));
        }
      }

      const stats = await ctx.infra.store.getStats();
      assert.equal(stats.double_assigned_orders, 0, 'Zero double assignments allowed');
      assert.equal(stats.capacity_overflow_riders, 0, 'Zero capacity overflows allowed');
      assert.equal(delivered.size, 300, 'All 300 orders must complete cleanly');
    } finally {
      await ctx.worker.stop();
      await ctx.app.close();
      await infra.close();
    }
  });

  it('recovers stranded READY orders after retry exhaustion via sweeper and supply rechecks', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: false,
      offerTimeoutSeconds: 30,
      riderOfflineSeconds: 60,
      dispatchWorkerPollMs: 15,
      offerSweeperIntervalMs: 100,
      readyOrderSweeperIntervalMs: 80,
      dispatchMaxRetryAttempts: 2,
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
        rider_capacity: 1,
      });
      const riderId = actors.riders[0]!.id;
      const restLoc = (await ctx.infra.store.getRestaurantById(actors.restaurants[0]!.id))!.location;
      const cust = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.customers[0]!.token));
      const rest = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.restaurants[0]!.token));

      // Take the only rider offline before creating READY order
      await ctx.riders.sweepOfflineRiders(Date.now() + 120_000);
      assert.equal((await ctx.infra.store.getRiderById(riderId))!.online, false);

      const { order } = await ctx.orders.createOrder({
        actor: cust,
        idempotencyKey: `strand-${generateId()}`,
        input: { restaurant_id: actors.restaurants[0]!.id, total: 180 },
      });
      const body = JSON.stringify({
        id: `evt_strand_${generateId()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 180 },
      });
      await ctx.payments.handleWebhook({
        rawBody: body,
        signatureHeader: signWebhookPayload(config.paymentWebhookSecret, body, Math.floor(Date.now() / 1000)),
      });
      await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'ACCEPTED' });
      await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'READY' });

      // Wait well past initial 2-attempt retry exhaustion while rider is still offline
      await new Promise((r) => setTimeout(r, 1200));
      assert.equal((await ctx.dispatch.getOffersForRider(riderId)).length, 0);

      // Rider comes back online via location ping -> stranded READY order must be dispatched automatically
      await ctx.riders.ingestLocationPing({
        riderId,
        lat: restLoc.lat + 0.0004,
        lng: restLoc.lng + 0.0004,
      });

      let offers = await ctx.dispatch.getOffersForRider(riderId);
      const deadline = Date.now() + 1500;
      while (offers.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
        offers = await ctx.dispatch.getOffersForRider(riderId);
      }
      assert.equal(offers.length, 1, 'Stranded READY order must be offered once rider returns online');
      assert.equal(offers[0]!.order_id, order.id);
    } finally {
      await ctx.worker.stop();
      await ctx.app.close();
      await infra.close();
    }
  });

  it('prevents offer flooding when riders reach capacity via pending offers while active_load is 0', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: false,
      dispatchWorkerPollMs: 10,
      dispatchWorkerConcurrency: 8,
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);

    try {
      const actors = await ctx.auth.createEvalActors({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      const restId = actors.restaurants[0]!.id;
      const restLoc = (await ctx.infra.store.getRestaurantById(restId))!.location;
      // Place rider 0 slightly closer than rider 1
      await ctx.riders.ingestLocationPing({
        riderId: actors.riders[0]!.id,
        lat: restLoc.lat + 0.0002,
        lng: restLoc.lng + 0.0002,
      });
      await ctx.riders.ingestLocationPing({
        riderId: actors.riders[1]!.id,
        lat: restLoc.lat + 0.001,
        lng: restLoc.lng + 0.001,
      });

      const cust = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.customers[0]!.token));
      const rest = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.restaurants[0]!.token));

      // Create 6 READY orders simultaneously (capacity total = 4 across 2 riders, active_load = 0)
      const orderIds: string[] = [];
      for (let i = 0; i < 6; i++) {
        const { order } = await ctx.orders.createOrder({
          actor: cust,
          idempotencyKey: `flood-${i}-${generateId()}`,
          input: { restaurant_id: restId, total: 120 },
        });
        const body = JSON.stringify({
          id: `evt_flood_${i}_${generateId()}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: 120 },
        });
        await ctx.payments.handleWebhook({
          rawBody: body,
          signatureHeader: signWebhookPayload(config.paymentWebhookSecret, body, Math.floor(Date.now() / 1000)),
        });
        await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'ACCEPTED' });
        await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'READY' });
        orderIds.push(order.id);
      }

      // Process the 6 initial jobs concurrently (matching DispatchWorker concurrency)
      const jobs = [];
      for (let i = 0; i < 6; i++) {
        const j = await ctx.infra.queue.dequeue(200);
        if (j) jobs.push(j);
      }
      assert.equal(jobs.length, 6);
      await Promise.all(jobs.map((j) => ctx.dispatch.processDispatchJob(j)));

      const r0Offers = await ctx.dispatch.getOffersForRider(actors.riders[0]!.id);
      const r1Offers = await ctx.dispatch.getOffersForRider(actors.riders[1]!.id);

      assert.equal(r0Offers.length, 2, 'Closest rider must not be flooded beyond capacity');
      assert.equal(r1Offers.length, 2, 'Second rider must receive remaining 2 pending offers');

      // Remaining 2 orders stay unassigned (not stuck on a flooded rider for 30s)
      const pendingOrderIds = await ctx.infra.store.listPendingOfferOrderIds(orderIds, Date.now());
      assert.equal(pendingOrderIds.size, 4);
    } finally {
      await ctx.app.close();
      await infra.close();
    }
  });

  it('finds nearby riders at high latitudes (>= 60 deg) without skipping geohash longitude cells (M3)', async () => {
    const locStore = new MemoryLocationStore();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // Test at ~65 deg N (Oulu) and ~78 deg N (Svalbard) across multiple east-west offsets within 4 km
    for (const center of [
      { lat: 65.0121, lng: 25.4651 },
      { lat: 78.2232, lng: 15.6267 },
    ]) {
      const cosLat = Math.cos((center.lat * Math.PI) / 180);
      const offsetsKm = [-3.2, -1.8, -0.7, 0.7, 1.8, 3.2];
      const expectedIds: string[] = [];

      for (let i = 0; i < offsetsKm.length; i++) {
        const riderId = `r-${center.lat}-${i}`;
        expectedIds.push(riderId);
        const lng = center.lng + offsetsKm[i]! / (111.32 * cosLat);
        await locStore.upsertRiderLocation({
          rider_id: riderId,
          lat: center.lat,
          lng,
          updated_at: nowIso,
          updated_at_ms: nowMs,
        });
      }

      const found = await locStore.findNearestRiders(center, 5, 20);
      const foundIds = new Set(found.map((c) => c.rider_id));
      for (const id of expectedIds) {
        assert.ok(foundIds.has(id), `Expected rider ${id} at lat=${center.lat} to be found`);
      }
    }
  });

  it('does not evict a rider when a fresh location ping races with sweepOfflineRiders (M3)', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      riderOfflineSeconds: 60,
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);

    try {
      const actors = await ctx.auth.createEvalActors({
        riders: 1,
        restaurants: 0,
        customers: 0,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      const riderId = actors.riders[0]!.id;

      // Simulate stale heartbeat just before cutoff, then race a fresh ping with cutoff-guarded sweep
      const sweepNowMs = Date.now() + 70_000;
      const cutoffMs = sweepNowMs - config.riderOfflineSeconds * 1000;

      // Fresh ping arrives at sweepNowMs (> cutoffMs)
      await ctx.infra.store.updateRiderPing(
        riderId,
        { lat: 12.972, lng: 77.595 },
        sweepNowMs,
        new Date(sweepNowMs).toISOString()
      );
      await ctx.infra.locations.upsertRiderLocation({
        rider_id: riderId,
        lat: 12.972,
        lng: 77.595,
        updated_at: new Date(sweepNowMs).toISOString(),
        updated_at_ms: sweepNowMs,
      });

      // Even if a stale ID list included riderId, cutoff-guarded markRidersOffline and sweep must NOT evict
      const marked = await ctx.infra.store.markRidersOffline([riderId], cutoffMs);
      assert.deepEqual(marked, []);
      const evicted = await ctx.riders.sweepOfflineRiders(sweepNowMs);
      assert.deepEqual(evicted, []);

      const rider = await ctx.infra.store.getRiderById(riderId);
      assert.equal(rider!.online, true);
      const nearby = await ctx.infra.locations.findNearestRiders({ lat: 12.972, lng: 77.595 }, 2, 10);
      assert.equal(nearby.length, 1);
    } finally {
      await ctx.app.close();
      await infra.close();
    }
  });

  it('handles Redis error events and malformed cached metadata JSON safely in RedisLocationStore (M3)', async () => {
    const store = new RedisLocationStore('redis://127.0.0.1:6399');
    const client = (store as unknown as {
      redis: {
        listenerCount: (ev: string) => number;
        emit: (ev: string, err: Error) => boolean;
        call: (...args: unknown[]) => Promise<unknown>;
        mget: (...keys: string[]) => Promise<Array<string | null>>;
        disconnect: () => void;
      };
    }).redis;

    try {
      assert.ok(client.listenerCount('error') >= 1, 'Redis client must attach an error listener');
      // Emitting an error event must not throw an uncaught EventEmitter error
      client.emit('error', new Error('Simulated transient Redis disconnect'));

      // Mock GEOSEARCH returning one rider whose metadata JSON is corrupted
      client.call = async () => [['rider-corrupt', '0.42', ['77.5946', '12.9716']]];
      client.mget = async () => ['{corrupt-json'];

      const found = await store.findNearestRiders({ lat: 12.9716, lng: 77.5946 }, 5, 10);
      assert.equal(found.length, 1);
      assert.equal(found[0]!.rider_id, 'rider-corrupt');
      assert.equal(found[0]!.distance_km, 0.42);
      assert.equal(found[0]!.location.lat, 12.9716);
      assert.equal(found[0]!.location.lng, 77.5946);
    } finally {
      client.disconnect();
    }
  });

  it('assigns a shared batch_id to both Order 1 and Order 2 (and their assignments) when batched (Bonus)', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: false,
      batchPickupRadiusKm: 1.5,
      batchMaxDetourKm: 5.0,
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);

    try {
      const actors = await ctx.auth.createEvalActors({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      const riderId = actors.riders[0]!.id;
      const restId = actors.restaurants[0]!.id;
      const cust = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.customers[0]!.token));
      const rest = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.restaurants[0]!.token));

      const createAndReady = async (idx: number) => {
        const { order } = await ctx.orders.createOrder({
          actor: cust,
          idempotencyKey: `batch-shared-${idx}-${generateId()}`,
          input: {
            restaurant_id: restId,
            total: 150,
            dropoff: { lat: 12.9816, lng: 77.6046 },
          },
        });
        const body = JSON.stringify({
          id: `evt_bs_${idx}_${generateId()}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: 150 },
        });
        await ctx.payments.handleWebhook({
          rawBody: body,
          signatureHeader: signWebhookPayload(config.paymentWebhookSecret, body, Math.floor(Date.now() / 1000)),
        });
        await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'ACCEPTED' });
        return ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'READY' });
      };

      const order1 = await createAndReady(1);
      const job1 = await ctx.infra.queue.dequeue(200);
      assert.ok(job1);
      const offer1 = await ctx.dispatch.processDispatchJob(job1);
      assert.ok(offer1);
      assert.equal(offer1.is_batched, false);
      await ctx.dispatch.acceptOffer(riderId, offer1.id);

      const order2 = await createAndReady(2);
      const job2 = await ctx.infra.queue.dequeue(200);
      assert.ok(job2);
      const offer2 = await ctx.dispatch.processDispatchJob(job2);
      assert.ok(offer2);
      assert.equal(offer2.is_batched, true);
      assert.ok(offer2.batch_id);
      const acc2 = await ctx.dispatch.acceptOffer(riderId, offer2.id);

      const refreshed1 = await ctx.infra.store.getOrderById(order1.id);
      const refreshed2 = await ctx.infra.store.getOrderById(order2.id);
      assert.ok(refreshed1?.batch_id, 'Order 1 must receive the shared batch_id');
      assert.equal(refreshed1.batch_id, refreshed2?.batch_id, 'Both orders must share batch_id');
      assert.equal(refreshed1.batch_id, acc2.batch_id);

      const activeAsgs = await ctx.infra.store.listActiveAssignmentsForRider(riderId);
      assert.equal(activeAsgs.length, 2);
      assert.equal(activeAsgs[0]!.batch_id, refreshed1.batch_id);
      assert.equal(activeAsgs[1]!.batch_id, refreshed1.batch_id);
    } finally {
      await ctx.app.close();
      await infra.close();
    }
  });

  it('computes batch detour without returning to existingPickup once Order 1 is PICKED_UP (Bonus)', () => {
    // Order 1 pickup (12.97,77.57) and dropoff (12.97,77.63) lie on an east-west axis,
    // while the rider is now north at (12.995,77.60) right next to Order 2 pickup (12.995,77.60).
    // With existingPickedUp=true, the rider does not backtrack to (12.97,77.57).
    const params = {
      riderLocation: { lat: 12.995, lng: 77.6 },
      existingPickup: { lat: 12.97, lng: 77.57 },
      existingDropoff: { lat: 12.97, lng: 77.63 },
      newPickup: { lat: 12.995, lng: 77.6 },
      newDropoff: { lat: 12.97, lng: 77.632 },
    };

    const detourPickedUp = computeBatchDetourKm({ ...params, existingPickedUp: true });
    const detourNotPickedUp = computeBatchDetourKm({ ...params, existingPickedUp: false });

    assert.ok(detourPickedUp < 0.5, `Expected tiny forward detour after PICKED_UP, got ${detourPickedUp}`);
    assert.ok(
      detourNotPickedUp > detourPickedUp + 1.5,
      `Expected un-picked-up detour (${detourNotPickedUp}) to reflect returning to existingPickup`
    );
  });

  it('executes atomic sliding-window Lua check in RedisRateLimiter matching MemoryRateLimiter (Bonus)', async () => {
    const limiter = new RedisRateLimiter('redis://127.0.0.1:6399');
    const client = (limiter as unknown as {
      redis: {
        listenerCount: (ev: string) => number;
        emit: (ev: string, err: Error) => boolean;
        eval: (...args: unknown[]) => Promise<unknown>;
        disconnect: () => void;
      };
    }).redis;

    try {
      assert.ok(client.listenerCount('error') >= 1);
      client.emit('error', new Error('Simulated Redis error'));

      let calls = 0;
      client.eval = async (script: unknown, numKeys: unknown, key: unknown) => {
        assert.ok(String(script).includes('ZREMRANGEBYSCORE'));
        assert.ok(String(script).includes('ZADD'));
        assert.equal(numKeys, 1);
        assert.equal(key, 'tomato:rl:status:u1');
        calls++;
        return calls <= 2 ? [1, 2 - calls, 60] : [0, 0, 59];
      };

      const r1 = await limiter.check('status:u1', 2, 60);
      const r2 = await limiter.check('status:u1', 2, 60);
      const r3 = await limiter.check('status:u1', 2, 60);

      assert.deepEqual(r1, { allowed: true, limit: 2, remaining: 1, resetSeconds: 60 });
      assert.deepEqual(r2, { allowed: true, limit: 2, remaining: 0, resetSeconds: 60 });
      assert.deepEqual(r3, { allowed: false, limit: 2, remaining: 0, resetSeconds: 59 });
    } finally {
      client.disconnect();
    }
  });

  it('guards updateOrderEta so DELIVERED orders keep eta_seconds = 0 and never emit stale location events (M5)', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: false,
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);

    try {
      const actors = await ctx.auth.createEvalActors({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 1,
      });
      const riderId = actors.riders[0]!.id;
      const cust = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.customers[0]!.token));
      const rest = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.restaurants[0]!.token));
      const rider = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.riders[0]!.token));

      const { order } = await ctx.orders.createOrder({
        actor: cust,
        idempotencyKey: `eta-guard-${generateId()}`,
        input: { restaurant_id: actors.restaurants[0]!.id, total: 100 },
      });
      const payBody = JSON.stringify({
        id: `evt_eg_${generateId()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 100 },
      });
      await ctx.payments.handleWebhook({
        rawBody: payBody,
        signatureHeader: signWebhookPayload(config.paymentWebhookSecret, payBody, Math.floor(Date.now() / 1000)),
      });
      await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'ACCEPTED' });
      await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'READY' });

      const job = await ctx.infra.queue.dequeue(200);
      assert.ok(job);
      const offer = await ctx.dispatch.processDispatchJob(job);
      assert.ok(offer);
      await ctx.dispatch.acceptOffer(riderId, offer.id);
      await ctx.orders.transitionStatus({ actor: rider, orderId: order.id, targetStatus: 'PICKED_UP' });
      await ctx.orders.transitionStatus({ actor: rider, orderId: order.id, targetStatus: 'DELIVERED' });

      const staleUpdate = await ctx.infra.store.updateOrderEta(order.id, 420, 2.5);
      assert.equal(staleUpdate, null, 'updateOrderEta must reject DELIVERED orders');

      const deliveredOrder = await ctx.infra.store.getOrderById(order.id);
      assert.equal(deliveredOrder!.eta_seconds, 0);
      assert.equal(deliveredOrder!.distance_remaining_km, 0);
    } finally {
      await ctx.app.close();
      await infra.close();
    }
  });

  it('serializes concurrent RedisPubSub.subscribe calls and registers handlers before SUBSCRIBE resolves (M5)', async () => {
    const pubsub = new RedisPubSub('redis://127.0.0.1:6399');
    const internal = pubsub as unknown as {
      pub: { disconnect: () => void };
      sub: {
        subscribe: (ch: string) => Promise<number>;
        unsubscribe: (ch: string) => Promise<number>;
        emit: (ev: string, ...args: unknown[]) => boolean;
        disconnect: () => void;
      };
    };

    try {
      let subscribeCalls = 0;
      let resolveSub!: () => void;
      const subGate = new Promise<void>((r) => {
        resolveSub = r;
      });

      internal.sub.subscribe = async () => {
        subscribeCalls++;
        await subGate;
        return 1;
      };
      internal.sub.unsubscribe = async () => 0;

      const got1: string[] = [];
      const got2: string[] = [];

      let done1 = false;
      let done2 = false;
      const p1 = pubsub.subscribe('order:race-1', (e) => got1.push(e.event)).then((u) => {
        done1 = true;
        return u;
      });
      const p2 = pubsub.subscribe('order:race-1', (e) => got2.push(e.event)).then((u) => {
        done2 = true;
        return u;
      });

      // Neither caller should resolve before Redis SUBSCRIBE completes
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(done1, false);
      assert.equal(done2, false);
      assert.equal(subscribeCalls, 1);

      // Even if a message arrives right as SUBSCRIBE finishes, both handlers receive it
      internal.sub.emit(
        'message',
        'order:race-1',
        JSON.stringify({ event: 'order.status', order_id: 'race-1', data: {}, timestamp: 't' })
      );
      resolveSub();

      const [unsub1, unsub2] = await Promise.all([p1, p2]);
      assert.equal(done1, true);
      assert.equal(done2, true);
      assert.deepEqual(got1, ['order.status']);
      assert.deepEqual(got2, ['order.status']);

      await unsub1();
      await unsub2();
    } finally {
      internal.pub.disconnect();
      internal.sub.disconnect();
    }
  });

  it('updates Order 1 ETA with 180s batch buffer and includes Order 1 stops in Order 2 ETA (M5)', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: false,
      batchPickupRadiusKm: 1.5,
      batchMaxDetourKm: 5.0,
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);

    try {
      const actors = await ctx.auth.createEvalActors({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      const riderId = actors.riders[0]!.id;
      const restId = actors.restaurants[0]!.id;
      const restLoc = (await ctx.infra.store.getRestaurantById(restId))!.location;
      await ctx.riders.ingestLocationPing({
        riderId,
        lat: restLoc.lat + 0.0005,
        lng: restLoc.lng,
      });

      const cust = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.customers[0]!.token));
      const rest = await ctx.auth.resolveContext(ctx.auth.verifyToken(actors.restaurants[0]!.token));

      const makeOrder = async (idx: number, dropoffLatOffset: number) => {
        const { order } = await ctx.orders.createOrder({
          actor: cust,
          idempotencyKey: `batch-eta-${idx}-${generateId()}`,
          input: {
            restaurant_id: restId,
            total: 150,
            dropoff: { lat: restLoc.lat + dropoffLatOffset, lng: restLoc.lng },
          },
        });
        const body = JSON.stringify({
          id: `evt_be_${idx}_${generateId()}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: 150 },
        });
        await ctx.payments.handleWebhook({
          rawBody: body,
          signatureHeader: signWebhookPayload(config.paymentWebhookSecret, body, Math.floor(Date.now() / 1000)),
        });
        await ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'ACCEPTED' });
        return ctx.orders.transitionStatus({ actor: rest, orderId: order.id, targetStatus: 'READY' });
      };

      // Order 1 dropoff is ~1.1km north; Order 2 dropoff is ~3.3km north along the same line.
      const order1 = await makeOrder(1, 0.01);
      const job1 = await ctx.infra.queue.dequeue(200);
      assert.ok(job1);
      const offer1 = await ctx.dispatch.processDispatchJob(job1);
      assert.ok(offer1);
      const acc1 = await ctx.dispatch.acceptOffer(riderId, offer1.id);
      const eta1BeforeBatch = acc1.eta_seconds!;

      const order2 = await makeOrder(2, 0.03);
      const job2 = await ctx.infra.queue.dequeue(200);
      assert.ok(job2);
      const offer2 = await ctx.dispatch.processDispatchJob(job2);
      assert.ok(offer2);
      assert.equal(offer2.is_batched, true);
      const acc2 = await ctx.dispatch.acceptOffer(riderId, offer2.id);

      const refreshed1 = await ctx.infra.store.getOrderById(order1.id);
      assert.ok(
        refreshed1!.eta_seconds! >= eta1BeforeBatch + 170,
        `Order 1 ETA (${refreshed1!.eta_seconds}) should include the +180s batch buffer over initial (${eta1BeforeBatch})`
      );
      assert.ok(
        acc2.eta_seconds! > refreshed1!.eta_seconds!,
        `Order 2 ETA (${acc2.eta_seconds}) must exceed Order 1 ETA (${refreshed1!.eta_seconds}) when Order 2 is delivered after Order 1`
      );
    } finally {
      await ctx.app.close();
      await infra.close();
    }
  });

  it('skips orders queries during idle rider location pings (active_load === 0)', async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: false,
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);

    try {
      const actors = await ctx.auth.createEvalActors({
        riders: 1,
        restaurants: 0,
        customers: 0,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      const riderId = actors.riders[0]!.id;

      let listOrdersCalls = 0;
      let getRiderCalls = 0;
      const origListOrders = ctx.infra.store.listOrders.bind(ctx.infra.store);
      const origGetRider = ctx.infra.store.getRiderById.bind(ctx.infra.store);
      ctx.infra.store.listOrders = async (...args) => {
        listOrdersCalls++;
        return origListOrders(...args);
      };
      ctx.infra.store.getRiderById = async (...args) => {
        getRiderCalls++;
        return origGetRider(...args);
      };

      const res = await ctx.riders.ingestLocationPing({
        riderId,
        lat: 12.9721,
        lng: 77.5951,
        speed_kmh: 25,
      });
      assert.equal(res.online, true);
      assert.equal(res.active_orders, 0);
      assert.equal(getRiderCalls, 0, 'Idle ping should not call getRiderById separately');
      assert.equal(listOrdersCalls, 0, 'Idle ping must skip listOrders when active_load === 0');
    } finally {
      await ctx.app.close();
      await infra.close();
    }
  });
});
