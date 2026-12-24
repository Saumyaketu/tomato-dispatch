import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildApp, type AppContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createInfrastructure } from '../src/infra/factory.js';
import { SupportTools } from '../src/modules/support/support.tools.js';
import { generateId, hashPassword, signWebhookPayload, verifyPassword } from '../src/utils/crypto.js';

describe('Tomato Live API Integration Tests (M1–M7 + Bonus)', () => {
  let ctx: AppContext;
  let baseUrl: string;
  const webhookSecret = 'whsec_aiopen_r2_test';

  before(async () => {
    const config = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      enableEvalHooks: true,
      paymentWebhookSecret: webhookSecret,
      paymentWebhookToleranceSeconds: 300,
      offerTimeoutSeconds: 30,
      riderOfflineSeconds: 60,
      dispatchWorkerPollMs: 20,
      offerSweeperIntervalMs: 200,
      offlineSweeperIntervalMs: 5000,
      rateLimitEnabled: true,
      rateLimitDefaultMax: 500,
      rateLimitSupportMax: 50,
    });
    const infra = await createInfrastructure(config);
    ctx = await buildApp(config, infra);
    ctx.worker.start();
    baseUrl = await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  });

  after(async () => {
    await ctx.worker.stop();
    await ctx.app.close();
    await ctx.infra.close();
  });

  async function postJson<T = Record<string, unknown>>(
    path: string,
    body: unknown,
    opts: { token?: string; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; headers: Headers; data: T }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.headers ?? {}),
      },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as T;
    return { status: res.status, headers: res.headers, data };
  }

  async function getJson<T = Record<string, unknown>>(
    path: string,
    token?: string
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  it('serves OpenAPI docs at /docs and /docs/json', async () => {
    const uiRes = await fetch(`${baseUrl}/docs/`);
    assert.ok(uiRes.status === 200 || uiRes.status === 302);
    const jsonRes = await getJson<{ openapi: string; paths: Record<string, unknown> }>('/docs/json');
    assert.equal(jsonRes.status, 200);
    assert.ok(jsonRes.data.openapi.startsWith('3.'));
    assert.ok(jsonRes.data.paths['/api/orders']);
    assert.ok(jsonRes.data.paths['/api/payments/webhook']);
    assert.ok(jsonRes.data.paths['/api/eval/actors']);
  });

  it('enforces auth, RBAC, validation, and consistent error format (M1)', async () => {
    const unauth = await getJson<{ error: { code: string; message: string; request_id: string } }>(
      '/api/orders/fake-id'
    );
    assert.equal(unauth.status, 401);
    assert.equal(unauth.data.error.code, 'MISSING_TOKEN');
    assert.ok(unauth.data.error.request_id);

    const badReg = await postJson<{ error: { code: string } }>('/api/auth/register', {
      email: 'not-an-email',
      password: '123',
      name: '',
    });
    assert.equal(badReg.status, 400);
    assert.equal(badReg.data.error.code, 'VALIDATION_ERROR');

    const reg = await postJson<{ token: string; user: { id: string; role: string } }>(
      '/api/auth/register',
      {
        email: `alice-${generateId().slice(0, 6)}@example.com`,
        password: 'password123',
        name: 'Alice',
        role: 'customer',
      }
    );
    assert.equal(reg.status, 201);
    assert.equal(reg.data.user.role, 'customer');

    const adminOnly = await getJson<{ error: { code: string } }>('/api/ops/metrics', reg.data.token);
    assert.equal(adminOnly.status, 403);
    assert.equal(adminOnly.data.error.code, 'FORBIDDEN');
  });

  it('handles full order lifecycle, idempotency, state machine, HMAC webhooks, SSE ETA, and AI support (M2–M7)', async () => {
    // Eval hook exact contract
    const actors = await postJson<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>('/api/eval/actors', {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    });
    assert.equal(actors.status, 200);
    assert.equal(actors.data.riders.length, 2);
    assert.equal(actors.data.riders[0]!.capacity, 2);

    const customer = actors.data.customers[0]!;
    const restaurant = actors.data.restaurants[0]!;
    const rider = actors.data.riders[0]!;

    // Place rider right next to restaurant
    const restData = await getJson<{ restaurants: Array<{ id: string; location: { lat: number; lng: number } }> }>(
      '/api/restaurants'
    );
    const restLoc = restData.data.restaurants.find((r) => r.id === restaurant.id)!.location;
    await postJson(
      `/api/riders/${rider.id}/location`,
      { lat: restLoc.lat + 0.001, lng: restLoc.lng + 0.001, speed_kmh: 25 },
      { token: rider.token }
    );

    // Missing Idempotency-Key rejected
    const missingKey = await postJson(
      '/api/orders',
      { restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 1, price: 120 }] },
      { token: customer.token }
    );
    assert.equal(missingKey.status, 400);

    // Idempotent order creation
    const idemKey = `idem-${generateId()}`;
    const orderPayload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Masala Dosa', quantity: 2, price: 150 }],
      dropoff: { lat: restLoc.lat + 0.02, lng: restLoc.lng + 0.02 },
    };
    const created1 = await postJson<{ id: string; status: string; total: number }>(
      '/api/orders',
      orderPayload,
      { token: customer.token, headers: { 'Idempotency-Key': idemKey } }
    );
    assert.equal(created1.status, 201);
    assert.equal(created1.data.status, 'PLACED');
    assert.equal(created1.data.total, 300);

    const created2 = await postJson<{ id: string; total: number }>(
      '/api/orders',
      orderPayload,
      { token: customer.token, headers: { 'Idempotency-Key': idemKey } }
    );
    assert.equal(created2.status, 200);
    assert.equal(created2.headers.get('x-idempotency-replayed'), 'true');
    assert.equal(created2.data.id, created1.data.id);

    // Reusing Idempotency-Key with different payload -> 409
    const conflict = await postJson<{ error: { code: string } }>(
      '/api/orders',
      { ...orderPayload, items: [{ name: 'Idli', quantity: 1, price: 80 }] },
      { token: customer.token, headers: { 'Idempotency-Key': idemKey } }
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.error.code, 'IDEMPOTENCY_CONFLICT');

    const orderId = created1.data.id;

    // Cannot jump PLACED -> READY
    const illegalJump = await postJson<{ error: { code: string } }>(
      `/api/orders/${orderId}/status`,
      { status: 'READY' },
      { token: restaurant.token }
    );
    assert.equal(illegalJump.status, 409);
    assert.equal(illegalJump.data.error.code, 'INVALID_STATE_TRANSITION');

    // Cannot ACCEPT before payment succeeds (M6)
    const unpaidAccept = await postJson<{ error: { code: string } }>(
      `/api/orders/${orderId}/status`,
      { status: 'ACCEPTED' },
      { token: restaurant.token }
    );
    assert.equal(unpaidAccept.status, 409);
    assert.equal(unpaidAccept.data.error.code, 'PAYMENT_REQUIRED');

    // Unsigned malformed payloads must fail HMAC auth (401) before body validation (400)
    const unsignedMalformedRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unexpected: 'field' }),
    });
    assert.equal(unsignedMalformedRes.status, 401);

    const unsignedInvalidJsonRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(unsignedInvalidJsonRes.status, 401);

    // Forged webhook rejected
    const rawWebhook = JSON.stringify({
      id: `evt_${generateId()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 300 },
    });
    const nowSec = Math.floor(Date.now() / 1000);

    // Signed malformed payload fails schema validation (400) after HMAC passes
    const signedMalformedBody = JSON.stringify({ unexpected: 'field' });
    const signedMalformedRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhookPayload(webhookSecret, signedMalformedBody, nowSec),
      },
      body: signedMalformedBody,
    });
    assert.equal(signedMalformedRes.status, 400);
    const forgedRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhookPayload('wrong_secret', rawWebhook, nowSec),
      },
      body: rawWebhook,
    });
    assert.equal(forgedRes.status, 401);

    // Replayed old timestamp webhook rejected
    const expiredTsRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhookPayload(webhookSecret, rawWebhook, nowSec - 999),
      },
      body: rawWebhook,
    });
    assert.equal(expiredTsRes.status, 401);

    // Amount mismatch rejected
    const badAmtBody = JSON.stringify({
      id: `evt_amt_${generateId()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 999 },
    });
    const badAmtRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhookPayload(webhookSecret, badAmtBody, nowSec),
      },
      body: badAmtBody,
    });
    assert.equal(badAmtRes.status, 400);

    // Valid payment webhook succeeds
    const validSig = signWebhookPayload(webhookSecret, rawWebhook, nowSec);
    const payOk1 = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': validSig },
      body: rawWebhook,
    });
    assert.equal(payOk1.status, 200);
    const payOk1Json = (await payOk1.json()) as { duplicate: boolean; payment_status: string };
    assert.equal(payOk1Json.duplicate, false);
    assert.equal(payOk1Json.payment_status, 'PAID');

    // Duplicate event id is processed idempotently
    const payOk2 = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Signature': validSig },
      body: rawWebhook,
    });
    assert.equal(payOk2.status, 200);
    const payOk2Json = (await payOk2.json()) as { duplicate: boolean };
    assert.equal(payOk2Json.duplicate, true);

    // Open SSE tracking stream (M5)
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track?token=${customer.token}`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.headers.get('content-type')?.includes('text/event-stream'));
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    const collectPromise = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted on cleanup
      }
    })();

    // Now restaurant can ACCEPT and mark READY -> triggers async dispatch worker
    const accepted = await postJson<{ status: string }>(
      `/api/orders/${orderId}/status`,
      { status: 'ACCEPTED' },
      { token: restaurant.token }
    );
    assert.equal(accepted.status, 200);
    assert.equal(accepted.data.status, 'ACCEPTED');

    const ready = await postJson<{ status: string }>(
      `/api/orders/${orderId}/status`,
      { status: 'READY' },
      { token: restaurant.token }
    );
    assert.equal(ready.status, 200);
    assert.equal(ready.data.status, 'READY');

    // Wait briefly for async dispatch worker to offer order to nearest rider
    let offer: { offer_id: string; order_id: string } | undefined;
    for (let i = 0; i < 30; i++) {
      const offersRes = await getJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        `/api/riders/${rider.id}/offers`,
        rider.token
      );
      offer = offersRes.data.offers.find((o) => o.order_id === orderId);
      if (offer) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(offer, 'Nearest rider should receive dispatch offer asynchronously');

    const accOffer = await postJson<{ status: string; eta_seconds: number }>(
      `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
      {},
      { token: rider.token }
    );
    assert.equal(accOffer.status, 200);
    assert.equal(accOffer.data.status, 'ACCEPTED');
    assert.ok(accOffer.data.eta_seconds > 0);

    // AI Support answers from real tool calls (M7)
    const support = await postJson<{
      grounded_status: string;
      answer: string;
      tool_calls: Array<{ name: string }>;
      delay_classification: { category: string };
    }>(
      '/api/support/ask',
      { order_id: orderId, question: 'Where is my order and why is it late?' },
      { token: customer.token }
    );
    assert.equal(support.status, 200);
    assert.equal(support.data.grounded_status, 'READY');
    assert.ok(support.data.answer.includes('READY'));
    assert.ok(support.data.tool_calls.some((t) => t.name === 'get_order_snapshot'));
    assert.ok(support.data.tool_calls.some((t) => t.name === 'classify_delay_reason'));

    // Pick up, send two moving GPS pings toward dropoff, verify ETA decreases
    const picked = await postJson<{ status: string }>(
      `/api/orders/${orderId}/status`,
      { status: 'PICKED_UP' },
      { token: rider.token }
    );
    assert.equal(picked.status, 200);

    await postJson(
      `/api/riders/${rider.id}/location`,
      { lat: restLoc.lat + 0.005, lng: restLoc.lng + 0.005, speed_kmh: 24 },
      { token: rider.token }
    );
    const farOrder = await getJson<{ eta_seconds: number }>(`/api/orders/${orderId}`, customer.token);

    await postJson(
      `/api/riders/${rider.id}/location`,
      { lat: restLoc.lat + 0.018, lng: restLoc.lng + 0.018, speed_kmh: 24 },
      { token: rider.token }
    );
    const nearOrder = await getJson<{ eta_seconds: number }>(`/api/orders/${orderId}`, customer.token);
    assert.ok(
      nearOrder.data.eta_seconds < farOrder.data.eta_seconds,
      `Expected ETA to decrease as rider approaches (${nearOrder.data.eta_seconds} vs ${farOrder.data.eta_seconds})`
    );

    const delivered = await postJson<{ status: string }>(
      `/api/orders/${orderId}/status`,
      { status: 'DELIVERED' },
      { token: rider.token }
    );
    assert.equal(delivered.status, 200);

    // Terminal state rejects further transitions
    const illegalAfterDeliver = await postJson<{ error: { code: string } }>(
      `/api/orders/${orderId}/status`,
      { status: 'CANCELLED' },
      { token: customer.token }
    );
    assert.equal(illegalAfterDeliver.status, 409);
    assert.equal(illegalAfterDeliver.data.error.code, 'INVALID_STATE_TRANSITION');

    await new Promise((r) => setTimeout(r, 50));
    sseAbort.abort();
    await collectPromise;

    assert.ok(sseBuffer.includes('event: snapshot'));
    assert.ok(sseBuffer.includes('event: rider.assigned'));
    assert.ok(sseBuffer.includes('event: rider.location'));
    assert.ok(sseBuffer.includes('event: order.delivered'));
  });

  it('enforces rate limiting headers and returns 429 when limit exceeded (Bonus)', async () => {
    const tightConfig = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: true,
      rateLimitAuthMax: 2,
      rateLimitWindowSeconds: 60,
    });
    const tightInfra = await createInfrastructure(tightConfig);
    const tightCtx = await buildApp(tightConfig, tightInfra);
    try {
      const r1 = await tightCtx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'x@y.com', password: 'pw' },
      });
      const r2 = await tightCtx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'x@y.com', password: 'pw' },
      });
      const r3 = await tightCtx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'x@y.com', password: 'pw' },
      });
      assert.equal(r1.statusCode, 401);
      assert.equal(r2.statusCode, 401);
      assert.equal(r3.statusCode, 429);
      assert.ok(r3.headers['retry-after']);
      assert.equal(r3.headers['x-ratelimit-remaining'], '0');
    } finally {
      await tightCtx.app.close();
      await tightInfra.close();
    }
  });

  it('streams all incoming multi-orders and payment updates live to the restaurant SSE endpoint', async () => {
    const actors = await postJson<{
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>('/api/eval/actors', {
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
    });
    assert.equal(actors.status, 200);
    const restaurant = actors.data.restaurants[0]!;
    const customer = actors.data.customers[0]!;

    // Customer cannot access restaurant stream
    const forbiddenStream = await fetch(
      `${baseUrl}/api/restaurants/${restaurant.id}/stream?token=${customer.token}`
    );
    assert.equal(forbiddenStream.status, 403);

    const abort = new AbortController();
    const streamRes = await fetch(
      `${baseUrl}/api/restaurants/${restaurant.id}/stream?token=${restaurant.token}`,
      { signal: abort.signal }
    );
    assert.equal(streamRes.status, 200);
    assert.ok(streamRes.headers.get('content-type')?.includes('text/event-stream'));

    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
        }
      } catch {
        // aborted on cleanup
      }
    })();

    // Send 2 distinct orders from the same customer back-to-back
    const [o1, o2] = await Promise.all([
      postJson<{ id: string; total: number }>(
        '/api/orders',
        { restaurant_id: restaurant.id, items: [{ name: 'Paneer Tikka', quantity: 1, price: 220 }] },
        { token: customer.token, headers: { 'Idempotency-Key': `multi-1-${generateId()}` } }
      ),
      postJson<{ id: string; total: number }>(
        '/api/orders',
        { restaurant_id: restaurant.id, items: [{ name: 'Naan', quantity: 2, price: 60 }] },
        { token: customer.token, headers: { 'Idempotency-Key': `multi-2-${generateId()}` } }
      ),
    ]);
    assert.equal(o1.status, 201);
    assert.equal(o2.status, 201);
    assert.notEqual(o1.data.id, o2.data.id);

    // Pay for first order via webhook
    const payBody = JSON.stringify({
      id: `evt_multi_${generateId()}`,
      type: 'payment.succeeded',
      data: { order_id: o1.data.id, amount: o1.data.total },
    });
    const payRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature': signWebhookPayload(webhookSecret, payBody, Math.floor(Date.now() / 1000)),
      },
      body: payBody,
    });
    assert.equal(payRes.status, 200);

    await new Promise((r) => setTimeout(r, 80));
    abort.abort();
    await pump;

    assert.ok(buffer.includes('event: snapshot'));
    assert.ok(buffer.includes('event: order.created'));
    assert.ok(buffer.includes('event: payment.succeeded'));
    assert.ok(buffer.includes(o1.data.id));
    assert.ok(buffer.includes(o2.data.id));
  });

  it('scopes order status rate limiting per order so a single restaurant is not 429-blocked across orders', async () => {
    const tightStatusConfig = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: true,
      rateLimitDefaultMax: 3,
      rateLimitWindowSeconds: 60,
    });
    const tightInfra = await createInfrastructure(tightStatusConfig);
    const tightCtx = await buildApp(tightStatusConfig, tightInfra);

    try {
      const actors = await tightCtx.auth.createEvalActors({
        riders: 0,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      const rest = actors.restaurants[0]!;
      const cust = actors.customers[0]!;
      const custAuth = await tightCtx.auth.resolveContext(tightCtx.auth.verifyToken(cust.token));

      // Create & pay 3 distinct orders -> 6 status transitions (ACCEPTED + READY) from 1 restaurant.
      // With per-user bucketing and limit=3, calls 4-6 would have returned 429; per-order bucketing allows all 6.
      for (let i = 0; i < 3; i++) {
        const { order } = await tightCtx.orders.createOrder({
          actor: custAuth,
          idempotencyKey: `rl-ord-${i}-${generateId()}`,
          input: { restaurant_id: rest.id, total: 100 },
        });
        const payBody = JSON.stringify({
          id: `evt_rl_${i}_${generateId()}`,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: 100 },
        });
        await tightCtx.payments.handleWebhook({
          rawBody: payBody,
          signatureHeader: signWebhookPayload(
            tightStatusConfig.paymentWebhookSecret,
            payBody,
            Math.floor(Date.now() / 1000)
          ),
        });

        const acc = await tightCtx.app.inject({
          method: 'POST',
          url: `/api/orders/${order.id}/status`,
          headers: { authorization: `Bearer ${rest.token}` },
          payload: { status: 'ACCEPTED' },
        });
        assert.equal(acc.statusCode, 200);

        const rdy = await tightCtx.app.inject({
          method: 'POST',
          url: `/api/orders/${order.id}/status`,
          headers: { authorization: `Bearer ${rest.token}` },
          payload: { status: 'READY' },
        });
        assert.equal(rdy.statusCode, 200);
      }
    } finally {
      await tightCtx.app.close();
      await tightInfra.close();
    }
  });

  it('defaults to Gemini and falls back to OpenAI (with fetch timeout signals) and then deterministic support (M7)', async () => {
    const llmConfig = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: false,
      geminiApiKey: 'gem-test-key',
      openaiApiKey: 'sk-test-openai',
    });
    const llmInfra = await createInfrastructure(llmConfig);
    const llmCtx = await buildApp(llmConfig, llmInfra);
    const originalFetch = globalThis.fetch;

    try {
      const actors = await llmCtx.auth.createEvalActors({
        riders: 0,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      const cust = await llmCtx.auth.resolveContext(llmCtx.auth.verifyToken(actors.customers[0]!.token));
      const { order } = await llmCtx.orders.createOrder({
        actor: cust,
        idempotencyKey: `llm-fb-${generateId()}`,
        input: { restaurant_id: actors.restaurants[0]!.id, total: 140 },
      });

      const seenUrls: string[] = [];
      let seenSignals = 0;
      let openaiShouldFail = false;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        seenUrls.push(url);
        if (init?.signal instanceof AbortSignal) seenSignals++;

        if (url.includes('generativelanguage.googleapis.com')) {
          return new Response('upstream error', { status: 503 });
        }
        if (url.includes('api.openai.com')) {
          if (openaiShouldFail) {
            throw new DOMException('Timed out', 'TimeoutError');
          }
          return new Response(
            JSON.stringify({
              choices: [{ message: { content: `Order ${order.id} is PLACED (OpenAI)` } }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return originalFetch(input, init);
      }) as typeof fetch;

      const res1 = await llmCtx.support.ask({
        actor: cust,
        orderId: order.id,
        question: 'Where is my order?',
      });
      assert.equal(res1.mode, 'llm_tool_calling');
      assert.ok(res1.answer.includes('OpenAI'));
      assert.equal(seenUrls.length, 2);
      assert.ok(seenUrls[0]!.includes('generativelanguage.googleapis.com'));
      assert.ok(seenUrls[1]!.includes('api.openai.com'));
      assert.equal(seenSignals, 2, 'Both Gemini and OpenAI fetches must include AbortSignal');

      openaiShouldFail = true;
      const res2 = await llmCtx.support.ask({
        actor: cust,
        orderId: order.id,
        question: 'Where is my order?',
      });
      assert.equal(res2.mode, 'tool_grounded_deterministic');
      assert.ok(res2.answer.includes('PLACED'));
    } finally {
      globalThis.fetch = originalFetch;
      await llmCtx.app.close();
      await llmInfra.close();
    }
  });

  it('attributes slow kitchen prep to RESTAURANT_PREP_DELAY instead of TRAFFIC_OR_LONG_DISTANCE after pickup (M7)', async () => {
    const cfg = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      prepDelayThresholdSeconds: 600,
      deliveryDelayThresholdSeconds: 1200,
    });
    const infra = await createInfrastructure(cfg);
    const tools = new SupportTools(infra, cfg);

    try {
      const nowMs = Date.now();
      await infra.store.createUser({
        id: 'u-r1',
        email: 'r1@t.live',
        name: 'Rider 1',
        role: 'rider',
        password_hash: 'x:y',
        created_at: new Date(nowMs).toISOString(),
      });
      await infra.store.createRider({
        id: 'rider-1',
        user_id: 'u-r1',
        name: 'Rider 1',
        capacity: 2,
        active_load: 1,
        online: true,
        last_location: { lat: 12.9716, lng: 77.5946 },
        last_ping_at: new Date(nowMs).toISOString(),
        last_ping_ms: nowMs,
        created_at: new Date(nowMs).toISOString(),
      });
      await infra.locations.upsertRiderLocation({
        rider_id: 'rider-1',
        lat: 12.9716,
        lng: 77.5946,
        updated_at: new Date(nowMs).toISOString(),
        updated_at_ms: nowMs,
      });

      // Order waited 25 min in kitchen prep, was picked up only 30s ago -> prep delay, not traffic.
      await infra.store.createOrderIdempotent({
        scope: 'test',
        key: 'k1',
        requestHash: 'h1',
        order: {
          id: 'ord-prep-delay',
          customer_id: 'c1',
          restaurant_id: 'rest1',
          rider_id: 'rider-1',
          status: 'PICKED_UP',
          payment_status: 'PAID',
          items: [],
          subtotal: 100,
          surge_fee: 0,
          surge_multiplier: 1,
          total: 100,
          pickup_location: { lat: 12.9716, lng: 77.5946 },
          dropoff_location: { lat: 12.9816, lng: 77.6046 },
          batch_id: null,
          eta_seconds: 300,
          distance_remaining_km: 1.5,
          idempotency_key: 'k1',
          idempotency_hash: 'h1',
          placed_at: new Date(nowMs - 1550_000).toISOString(),
          paid_at: new Date(nowMs - 1540_000).toISOString(),
          accepted_at: new Date(nowMs - 1530_000).toISOString(),
          ready_at: new Date(nowMs - 60_000).toISOString(),
          assigned_at: new Date(nowMs - 45_000).toISOString(),
          picked_up_at: new Date(nowMs - 30_000).toISOString(),
          delivered_at: null,
          cancelled_at: null,
          cancellation_reason: null,
          status_history: [],
          created_at: new Date(nowMs - 1550_000).toISOString(),
          updated_at: new Date(nowMs - 30_000).toISOString(),
        },
      });

      const prepRes = await tools.classifyDelayReason('ord-prep-delay');
      assert.equal(prepRes.classification.category, 'RESTAURANT_PREP_DELAY');
      assert.equal(prepRes.classification.is_delayed, true);

      // Order had fast prep (2 min) but has been out for delivery for 25 min -> traffic/distance delay.
      await infra.store.createOrderIdempotent({
        scope: 'test',
        key: 'k2',
        requestHash: 'h2',
        order: {
          id: 'ord-traffic-delay',
          customer_id: 'c1',
          restaurant_id: 'rest1',
          rider_id: 'rider-1',
          status: 'PICKED_UP',
          payment_status: 'PAID',
          items: [],
          subtotal: 100,
          surge_fee: 0,
          surge_multiplier: 1,
          total: 100,
          pickup_location: { lat: 12.9716, lng: 77.5946 },
          dropoff_location: { lat: 12.9816, lng: 77.6046 },
          batch_id: null,
          eta_seconds: 900,
          distance_remaining_km: 5.5,
          idempotency_key: 'k2',
          idempotency_hash: 'h2',
          placed_at: new Date(nowMs - 1650_000).toISOString(),
          paid_at: new Date(nowMs - 1640_000).toISOString(),
          accepted_at: new Date(nowMs - 1630_000).toISOString(),
          ready_at: new Date(nowMs - 1510_000).toISOString(),
          assigned_at: new Date(nowMs - 1505_000).toISOString(),
          picked_up_at: new Date(nowMs - 1500_000).toISOString(),
          delivered_at: null,
          cancelled_at: null,
          cancellation_reason: null,
          status_history: [],
          created_at: new Date(nowMs - 1650_000).toISOString(),
          updated_at: new Date(nowMs - 1500_000).toISOString(),
        },
      });

      const trafficRes = await tools.classifyDelayReason('ord-traffic-delay');
      assert.equal(trafficRes.classification.category, 'TRAFFIC_OR_LONG_DISTANCE');
      assert.equal(trafficRes.classification.is_delayed, true);
    } finally {
      await infra.close();
    }
  });

  it('protects /api/eval/admin-token and /api/eval/sign-webhook even when ENABLE_EVAL_HOOKS=true (M1)', async () => {
    const secConfig = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      enableEvalHooks: true,
      evalHooksSecret: 'eval-secret-123',
      rateLimitEnabled: false,
    });
    const secInfra = await createInfrastructure(secConfig);
    const secCtx = await buildApp(secConfig, secInfra);

    try {
      const actors = await secCtx.auth.createEvalActors({
        riders: 0,
        restaurants: 0,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      });
      const custToken = actors.customers[0]!.token;

      // Unauthenticated -> 401
      const unauthAdmin = await secCtx.app.inject({ method: 'POST', url: '/api/eval/admin-token' });
      assert.equal(unauthAdmin.statusCode, 401);
      const unauthSign = await secCtx.app.inject({
        method: 'POST',
        url: '/api/eval/sign-webhook',
        payload: { raw_body: '{}' },
      });
      assert.equal(unauthSign.statusCode, 401);

      // Non-admin -> 403
      const custAdmin = await secCtx.app.inject({
        method: 'POST',
        url: '/api/eval/admin-token',
        headers: { authorization: `Bearer ${custToken}` },
      });
      assert.equal(custAdmin.statusCode, 403);
      const custSign = await secCtx.app.inject({
        method: 'POST',
        url: '/api/eval/sign-webhook',
        headers: { authorization: `Bearer ${custToken}` },
        payload: { raw_body: '{}' },
      });
      assert.equal(custSign.statusCode, 403);

      // Admin JWT -> 200
      const adminOk = await secCtx.app.inject({
        method: 'POST',
        url: '/api/eval/admin-token',
        headers: { authorization: `Bearer ${secCtx.adminToken}` },
      });
      assert.equal(adminOk.statusCode, 200);

      // Valid X-Eval-Secret -> 200
      const secretSignOk = await secCtx.app.inject({
        method: 'POST',
        url: '/api/eval/sign-webhook',
        headers: { 'x-eval-secret': 'eval-secret-123' },
        payload: { raw_body: '{}' },
      });
      assert.equal(secretSignOk.statusCode, 200);
    } finally {
      await secCtx.app.close();
      await secInfra.close();
    }
  });

  it('ignores spoofed X-Forwarded-For headers by default and hashes passwords asynchronously (M1)', async () => {
    const hash = await hashPassword('s3cret-pass');
    assert.equal(await verifyPassword('s3cret-pass', hash), true);
    assert.equal(await verifyPassword('wrong-pass', hash), false);

    const tightConfig = loadConfig({
      port: 0,
      nodeEnv: 'test',
      storageMode: 'memory',
      rateLimitEnabled: true,
      rateLimitAuthMax: 2,
      rateLimitWindowSeconds: 60,
    });
    assert.equal(tightConfig.trustProxy, false);
    const tightInfra = await createInfrastructure(tightConfig);
    const tightCtx = await buildApp(tightConfig, tightInfra);

    try {
      const r1 = await tightCtx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '1.1.1.1' },
        payload: { email: 'x@y.com', password: 'pw' },
      });
      const r2 = await tightCtx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '2.2.2.2' },
        payload: { email: 'x@y.com', password: 'pw' },
      });
      const r3 = await tightCtx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': '3.3.3.3' },
        payload: { email: 'x@y.com', password: 'pw' },
      });
      assert.equal(r1.statusCode, 401);
      assert.equal(r2.statusCode, 401);
      assert.equal(r3.statusCode, 429, 'Spoofed X-Forwarded-For must not bypass auth rate limit');
    } finally {
      await tightCtx.app.close();
      await tightInfra.close();
    }
  });
});
