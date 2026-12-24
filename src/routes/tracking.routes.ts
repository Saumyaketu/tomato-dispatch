import type { FastifyInstance } from 'fastify';
import type { AuthService } from '../modules/auth/auth.service.js';
import type { OrderService } from '../modules/orders/order.service.js';
import type { TrackingHub } from '../modules/tracking/tracking.hub.js';
import type { TrackingEvent } from '../types/domain.js';
import { authenticateFromHeaderOrQuery } from '../app.js';

export function registerTrackingRoutes(
  app: FastifyInstance,
  deps: { auth: AuthService; orders: OrderService; tracking: TrackingHub }
): void {
  app.get(
    '/api/orders/:id/track',
    {
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to live order status, rider location, and ETA updates via SSE',
        description:
          'Accepts JWT via Authorization: Bearer <token> header OR ?token=<jwt> query param for browser EventSource compatibility.',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        querystring: {
          type: 'object',
          properties: {
            token: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const actor = await authenticateFromHeaderOrQuery(req, deps.auth);
      const { id } = req.params as { id: string };
      // Validate existence and access before hijacking the response.
      await deps.orders.getOrderById(actor, id);

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const writeEvent = (event: string, data: Record<string, unknown>, timestamp?: string) => {
        if (raw.writableEnded || raw.destroyed) return;
        const payload = JSON.stringify({
          event,
          order_id: id,
          data,
          timestamp: timestamp ?? new Date().toISOString(),
        });
        raw.write(`event: ${event}\n`);
        raw.write(`data: ${payload}\n\n`);
      };

      let closed = false;
      let snapshotSent = false;
      const buffered: TrackingEvent[] = [];

      // Subscribe before reading the snapshot and buffer until snapshot is written
      // so events emitted around connection setup are never dropped.
      const unsubscribe = await deps.tracking.subscribe(id, (ev) => {
        if (closed) return;
        if (!snapshotSent) {
          buffered.push(ev);
          return;
        }
        writeEvent(ev.event, ev.data, ev.timestamp);
      });

      const heartbeat = setInterval(() => {
        if (raw.writableEnded || raw.destroyed) return;
        raw.write(': heartbeat\n\n');
      }, 15_000);
      heartbeat.unref();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        void unsubscribe();
      };

      req.raw.on('close', cleanup);
      raw.on('close', cleanup);
      raw.on('error', cleanup);

      if (closed || raw.writableEnded || raw.destroyed) {
        cleanup();
        return;
      }

      const snapshot = await deps.orders.getOrderById(actor, id);
      if (closed || raw.writableEnded || raw.destroyed) {
        cleanup();
        return;
      }

      // Send authoritative snapshot immediately after subscribing.
      writeEvent('snapshot', {
        id: snapshot.id,
        status: snapshot.status,
        payment_status: snapshot.payment_status,
        total: snapshot.total,
        rider_id: snapshot.rider_id,
        rider_location: snapshot.rider_location ?? null,
        eta_seconds: snapshot.eta_seconds,
        distance_remaining_km: snapshot.distance_remaining_km,
        pickup_location: snapshot.pickup_location,
        dropoff_location: snapshot.dropoff_location,
        batch_id: snapshot.batch_id,
      });

      snapshotSent = true;
      for (const ev of buffered) {
        writeEvent(ev.event, ev.data, ev.timestamp);
      }
      buffered.length = 0;
    }
  );

  app.get(
    '/api/restaurants/:id/stream',
    {
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to all incoming orders and status updates for a restaurant via SSE',
        description:
          'Accepts JWT via Authorization: Bearer <token> header OR ?token=<jwt> query param for browser EventSource compatibility.',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        querystring: {
          type: 'object',
          properties: {
            token: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const actor = await authenticateFromHeaderOrQuery(req, deps.auth);
      const { id } = req.params as { id: string };
      await deps.orders.listRestaurantOrdersForStream(actor, id);

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });

      const writeEvent = (
        event: string,
        orderId: string,
        data: Record<string, unknown>,
        timestamp?: string
      ) => {
        if (raw.writableEnded || raw.destroyed) return;
        const payload = JSON.stringify({
          event,
          order_id: orderId,
          data,
          timestamp: timestamp ?? new Date().toISOString(),
        });
        raw.write(`event: ${event}\n`);
        raw.write(`data: ${payload}\n\n`);
      };

      let closed = false;
      let snapshotSent = false;
      const buffered: TrackingEvent[] = [];

      const unsubscribe = await deps.tracking.subscribeRestaurant(id, (ev) => {
        if (closed) return;
        if (!snapshotSent) {
          buffered.push(ev);
          return;
        }
        writeEvent(ev.event, ev.order_id, ev.data, ev.timestamp);
      });

      const heartbeat = setInterval(() => {
        if (raw.writableEnded || raw.destroyed) return;
        raw.write(': heartbeat\n\n');
      }, 15_000);
      heartbeat.unref();

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        void unsubscribe();
      };

      req.raw.on('close', cleanup);
      raw.on('close', cleanup);
      raw.on('error', cleanup);

      if (closed || raw.writableEnded || raw.destroyed) {
        cleanup();
        return;
      }

      const orders = await deps.orders.listRestaurantOrdersForStream(actor, id);
      if (closed || raw.writableEnded || raw.destroyed) {
        cleanup();
        return;
      }

      writeEvent('snapshot', '', { restaurant_id: id, orders });

      snapshotSent = true;
      for (const ev of buffered) {
        writeEvent(ev.event, ev.order_id, ev.data, ev.timestamp);
      }
      buffered.length = 0;
    }
  );
}
