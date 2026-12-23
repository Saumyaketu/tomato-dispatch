import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createInfrastructure } from '../src/infra/factory.js';
import { generateId, signWebhookPayload } from '../src/utils/crypto.js';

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
});
