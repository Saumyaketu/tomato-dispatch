import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { Infrastructure } from '../infra/interfaces.js';
import type { AuthService } from '../modules/auth/auth.service.js';
import type { OrderService } from '../modules/orders/order.service.js';
import { Errors } from '../utils/errors.js';
import { createOrderSchema, updateOrderStatusSchema } from '../utils/validation.js';
import { authenticate, enforceRateLimit } from '../app.js';

export function registerOrderRoutes(
  app: FastifyInstance,
  deps: { auth: AuthService; orders: OrderService; config: AppConfig; infra: Infrastructure }
): void {
  app.post(
    '/api/orders',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Create a new order (idempotent via Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string', description: 'Unique key for idempotent order creation' },
          },
        },
        body: {
          type: 'object',
          required: ['restaurant_id'],
          properties: {
            restaurant_id: { type: 'string' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  quantity: { type: 'integer', minimum: 1 },
                  price: { type: 'number', minimum: 0 },
                },
              },
            },
            total: { type: 'number', minimum: 0.01 },
            dropoff: {
              type: 'object',
              properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            },
            delivery_address: { type: 'string' },
            apply_surge: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const actor = await authenticate(req, deps.auth);
      if (actor.role !== 'customer' && actor.role !== 'admin') {
        throw Errors.forbidden('FORBIDDEN', 'Only customers or admins can place orders');
      }
      await enforceRateLimit(req, reply, deps, `orders:${actor.userId}`, deps.config.rateLimitDefaultMax);

      const idempotencyKeyRaw = req.headers['idempotency-key'];
      const idempotencyKey = Array.isArray(idempotencyKeyRaw)
        ? idempotencyKeyRaw[0]
        : idempotencyKeyRaw;

      if (!idempotencyKey || !idempotencyKey.trim()) {
        throw Errors.badRequest(
          'VALIDATION_ERROR',
          'Missing required Idempotency-Key header on POST /api/orders'
        );
      }

      const parsed = createOrderSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid order payload', {
          issues: parsed.error.issues,
        });
      }

      const { order, replayed } = await deps.orders.createOrder({
        actor,
        idempotencyKey,
        input: parsed.data,
      });

      if (replayed) {
        reply.header('X-Idempotency-Replayed', 'true');
        return reply.status(200).send(order);
      }
      return reply.status(201).send(order);
    }
  );

  app.get(
    '/api/orders',
    {
      schema: {
        tags: ['Orders'],
        summary: 'List orders visible to the authenticated actor',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const actor = await authenticate(req, deps.auth);
      const orders = await deps.orders.listOrders(actor);
      return { orders };
    }
  );

  app.get(
    '/api/orders/:id',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Fetch order details including live rider location and ETA',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
      },
    },
    async (req) => {
      const actor = await authenticate(req, deps.auth);
      const { id } = req.params as { id: string };
      return deps.orders.getOrderById(actor, id);
    }
  );

  app.post(
    '/api/orders/:id/status',
    {
      schema: {
        tags: ['Orders'],
        summary: 'Transition order state (strict state machine, payment-gated accept, async dispatch on READY)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        body: {
          type: 'object',
          required: ['status'],
          properties: {
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
            },
            reason: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const actor = await authenticate(req, deps.auth);
      const { id } = req.params as { id: string };
      // Key per (actor, order) so a single restaurant processing 300+ orders does not trip
      // a shared user-level bucket across distinct orders.
      await enforceRateLimit(
        req,
        reply,
        deps,
        `status:${actor.userId}:${id}`,
        deps.config.rateLimitDefaultMax
      );

      const parsed = updateOrderStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid order status payload', {
          issues: parsed.error.issues,
        });
      }

      const updated = await deps.orders.transitionStatus({
        actor,
        orderId: id,
        targetStatus: parsed.data.status,
        reason: parsed.data.reason,
      });

      return reply.send(updated);
    }
  );
}
