import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createInfrastructure } from '../src/infra/factory.js';
import { generateId, signWebhookPayload } from '../src/utils/crypto.js';

/**
 * G2 Simulator: 200 orders and 100 moving riders.
 * Runs against an external URL (SIM_BASE_URL=http://localhost:3000) or boots an
 * in-process Tomato Live server automatically if SIM_BASE_URL is not set.
 */
async function main() {
  const numOrders = Number(process.env.SIM_ORDERS || 200);
  const numRiders = Number(process.env.SIM_RIDERS || 100);
  const numRestaurants = Number(process.env.SIM_RESTAURANTS || 12);
  const numCustomers = Number(process.env.SIM_CUSTOMERS || 40);
  const webhookSecret = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
  const externalUrl = process.env.SIM_BASE_URL?.trim();

  let baseUrl = externalUrl || '';
  let cleanup: (() => Promise<void>) | undefined;
  let adminToken: string | undefined;

  if (!externalUrl) {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      enableEvalHooks: true,
      paymentWebhookSecret: webhookSecret,
      rateLimitEnabled: false,
      dispatchWorkerPollMs: 15,
      offerSweeperIntervalMs: 250,
    });
    const infra = await createInfrastructure(config);
    const ctx = await buildApp(config, infra);
    ctx.worker.start();
    const addr = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = addr;
    adminToken = ctx.adminToken;
    cleanup = async () => {
      await ctx.worker.stop();
      await ctx.app.close();
      await infra.close();
    };
  }

  console.log(`\n=== Tomato Live Load Simulator ===`);
  console.log(`Target: ${baseUrl}`);
  console.log(`Orders: ${numOrders} | Moving Riders: ${numRiders} | Restaurants: ${numRestaurants}\n`);

  const startedAt = Date.now();

  async function api<T = unknown>(
    method: string,
    path: string,
    opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; data: T }> {
    const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const headers: Record<string, string> = {
      ...(rawBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.headers ?? {}),
    };
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: rawBody,
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  try {
    const center = { lat: 12.9716, lng: 77.5946 };

    // 1. Seed actors via official eval hook
    const actorRes = await api<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>('POST', '/api/eval/actors', {
      body: {
        riders: numRiders,
        restaurants: numRestaurants,
        customers: numCustomers,
        near: center,
        rider_capacity: 2,
      },
    });
    if (actorRes.status !== 200) {
      throw new Error(`Failed to seed actors: ${JSON.stringify(actorRes.data)}`);
    }

    const { riders, restaurants, customers } = actorRes.data;
    const riderPositions = riders.map((r, idx) => {
      const angle = (idx / riders.length) * 2 * Math.PI;
      const distDeg = 0.004 + (idx % 5) * 0.002;
      return {
        ...r,
        lat: center.lat + Math.cos(angle) * distDeg,
        lng: center.lng + Math.sin(angle) * distDeg,
      };
    });

    // 2. Initial movement pings from all riders
    await Promise.all(
      riderPositions.map((r) =>
        api('POST', `/api/riders/${r.id}/location`, {
          token: r.token,
          body: { lat: r.lat, lng: r.lng, speed_kmh: 26, heading: 90 },
        })
      )
    );

    // 3. Create, pay (signed webhook), accept, and mark READY all orders in parallel waves
    const orders: Array<{
      id: string;
      total: number;
      customerToken: string;
      restaurantToken: string;
      readyAtMs: number;
    }> = [];

    const waveSize = 25;
    for (let start = 0; start < numOrders; start += waveSize) {
      const end = Math.min(numOrders, start + waveSize);
      const batch = [];
      for (let i = start; i < end; i++) {
        const cust = customers[i % customers.length]!;
        const rest = restaurants[i % restaurants.length]!;
        batch.push(
          (async () => {
            const create = await api<{ id: string; total: number }>('POST', '/api/orders', {
              token: cust.token,
              headers: { 'Idempotency-Key': `sim-${i}-${generateId().slice(0, 8)}` },
              body: {
                restaurant_id: rest.id,
                items: [{ name: 'Butter Chicken Bowl', quantity: 1, price: 250 + (i % 5) * 25 }],
                dropoff: {
                  lat: center.lat + ((i % 9) - 4) * 0.0025,
                  lng: center.lng + ((i % 7) - 3) * 0.0025,
                },
              },
            });
            if (create.status !== 201) throw new Error(`Create failed: ${JSON.stringify(create.data)}`);

            const webhookBody = JSON.stringify({
              id: `evt_sim_${create.data.id}`,
              type: 'payment.succeeded',
              data: { order_id: create.data.id, amount: create.data.total },
            });
            const ts = Math.floor(Date.now() / 1000);
            const sig = signWebhookPayload(webhookSecret, webhookBody, ts);

            const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Signature': sig },
              body: webhookBody,
            });
            if (payRes.status !== 200) throw new Error(`Payment webhook failed: ${payRes.status}`);

            await api('POST', `/api/orders/${create.data.id}/status`, {
              token: rest.token,
              body: { status: 'ACCEPTED' },
            });
            const readyAtMs = Date.now();
            await api('POST', `/api/orders/${create.data.id}/status`, {
              token: rest.token,
              body: { status: 'READY' },
            });

            orders.push({
              id: create.data.id,
              total: create.data.total,
              customerToken: cust.token,
              restaurantToken: rest.token,
              readyAtMs,
            });
          })()
        );
      }
      await Promise.all(batch);
    }

    // 4. Moving riders poll offers, accept, move, pick up, and deliver until all orders complete
    const orderMap = new Map(orders.map((o) => [o.id, o]));
    const activeByOrder = new Map<string, { riderId: string; riderToken: string }>();
    const deliveredOrders = new Set<string>();
    const assignLatenciesMs: number[] = [];
    let acceptConflicts = 0;
    let totalPings = numRiders;
    let batchedCount = 0;

    const deadlineMs = Date.now() + 30_000;
    while (deliveredOrders.size < orders.length && Date.now() < deadlineMs) {
      // Riders move slightly and check offers
      await Promise.all(
        riderPositions.map(async (r) => {
          r.lat += (Math.random() - 0.5) * 0.0008;
          r.lng += (Math.random() - 0.5) * 0.0008;
          await api('POST', `/api/riders/${r.id}/location`, {
            token: r.token,
            body: { lat: r.lat, lng: r.lng, speed_kmh: 24 + Math.random() * 12 },
          });
          totalPings++;

          const offersRes = await api<{ offers: Array<{ offer_id: string; order_id: string; is_batched?: boolean }> }>(
            'GET',
            `/api/riders/${r.id}/offers`,
            { token: r.token }
          );

          for (const offer of offersRes.data.offers ?? []) {
            const acc = await api<{ status: string; is_batched?: boolean }>(
              'POST',
              `/api/riders/${r.id}/offers/${offer.offer_id}/accept`,
              { token: r.token }
            );
            if (acc.status === 200) {
              const ord = orderMap.get(offer.order_id);
              if (ord) {
                assignLatenciesMs.push(Date.now() - ord.readyAtMs);
              }
              if (acc.data.is_batched) batchedCount++;
              activeByOrder.set(offer.order_id, { riderId: r.id, riderToken: r.token });
            } else {
              acceptConflicts++;
            }
          }
        })
      );

      // Advance assigned orders: PICKED_UP -> DELIVERED
      const inFlight = [...activeByOrder.entries()];
      await Promise.all(
        inFlight.map(async ([orderId, info]) => {
          const p = await api('POST', `/api/orders/${orderId}/status`, {
            token: info.riderToken,
            body: { status: 'PICKED_UP' },
          });
          if (p.status === 200) {
            const d = await api('POST', `/api/orders/${orderId}/status`, {
              token: info.riderToken,
              body: { status: 'DELIVERED' },
            });
            if (d.status === 200) {
              activeByOrder.delete(orderId);
              deliveredOrders.add(orderId);
            }
          }
        })
      );

      if (deliveredOrders.size < orders.length) {
        await new Promise((r) => setTimeout(r, 80));
      }
    }

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
    assignLatenciesMs.sort((a, b) => a - b);
    const p50 = assignLatenciesMs[Math.floor(assignLatenciesMs.length * 0.5)] ?? 0;
    const p95 = assignLatenciesMs[Math.floor(assignLatenciesMs.length * 0.95)] ?? 0;

    // 5. Verify invariants via /ready (or admin /api/ops/metrics)
    const readyRes = await api<{
      invariants_ok: boolean;
      stats: {
        total_orders: number;
        double_assigned_orders: number;
        capacity_overflow_riders: number;
      };
    }>('GET', '/ready', adminToken ? { token: adminToken } : {});

    console.log('--- Simulation Results ---');
    console.log(`Elapsed time            : ${elapsedSec}s`);
    console.log(`Orders delivered        : ${deliveredOrders.size}/${numOrders}`);
    console.log(`Location pings ingested : ${totalPings}`);
    console.log(`Batched assignments     : ${batchedCount}`);
    console.log(`Safe accept conflicts   : ${acceptConflicts}`);
    console.log(`Assign latency p50 / p95: ${p50}ms / ${p95}ms`);
    console.log(`Double assignments      : ${readyRes.data.stats.double_assigned_orders}`);
    console.log(`Capacity overflows      : ${readyRes.data.stats.capacity_overflow_riders}`);
    console.log(`Invariants OK           : ${readyRes.data.invariants_ok}`);

    if (!readyRes.data.invariants_ok || deliveredOrders.size !== numOrders) {
      process.exitCode = 1;
    }
  } finally {
    if (cleanup) await cleanup();
  }
}

main().catch((err) => {
  console.error('Simulator failed:', err);
  process.exit(1);
});
