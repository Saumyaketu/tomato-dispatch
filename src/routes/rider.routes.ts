import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { Infrastructure } from '../infra/interfaces.js';
import type { AuthService } from '../modules/auth/auth.service.js';
import type { DispatchService } from '../modules/dispatch/dispatch.service.js';
import type { RiderService } from '../modules/riders/rider.service.js';
import { Errors } from '../utils/errors.js';
import { riderLocationSchema } from '../utils/validation.js';
import { authenticate, enforceRateLimit } from '../app.js';

export function registerRiderRoutes(
  app: FastifyInstance,
  deps: {
    auth: AuthService;
    riders: RiderService;
    dispatch: DispatchService;
    config: AppConfig;
    infra: Infrastructure;
  }
): void {
  function assertRiderAccess(actor: Awaited<ReturnType<typeof authenticate>>, riderId: string): void {
    if (actor.role === 'admin') return;
    if (actor.role === 'rider' && actor.riderId === riderId) return;
    throw Errors.forbidden('FORBIDDEN', 'You can only access your own rider resource');
  }

  app.get(
    '/api/riders/:id',
    {
      schema: {
        tags: ['Riders'],
        summary: 'Get rider profile, online status, load, capacity, and last location',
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
      assertRiderAccess(actor, id);
      return deps.riders.getRider(id);
    }
  );

  app.post(
    '/api/riders/:id/location',
    {
      schema: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping (every ~5s), refresh online heartbeat, broadcast live ETA',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        body: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90 },
            lng: { type: 'number', minimum: -180, maximum: 180 },
            heading: { type: 'number', minimum: 0, maximum: 360 },
            speed_kmh: { type: 'number', minimum: 0, maximum: 150 },
            accuracy_m: { type: 'number', minimum: 0 },
          },
        },
      },
    },
    async (req, reply) => {
      const actor = await authenticate(req, deps.auth);
      const { id } = req.params as { id: string };
      assertRiderAccess(actor, id);
      await enforceRateLimit(
        req,
        reply,
        deps,
        `rider-loc:${id}`,
        deps.config.rateLimitLocationMax
      );

      const parsed = riderLocationSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid location payload', {
          issues: parsed.error.issues,
        });
      }

      const res = await deps.riders.ingestLocationPing({
        riderId: id,
        lat: parsed.data.lat,
        lng: parsed.data.lng,
        heading: parsed.data.heading,
        speed_kmh: parsed.data.speed_kmh,
        accuracy_m: parsed.data.accuracy_m,
      });

      return reply.status(200).send(res);
    }
  );

  app.get(
    '/api/riders/:id/offers',
    {
      schema: {
        tags: ['Dispatch'],
        summary: 'List active pending dispatch offers for a rider (eval test hook)',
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
      assertRiderAccess(actor, id);
      const offers = await deps.dispatch.getOffersForRider(id);
      return { offers };
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      schema: {
        tags: ['Dispatch'],
        summary: 'Atomically accept a dispatch offer (enforces 30s timeout, zero double assignment, capacity limit)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id', 'offerId'],
          properties: {
            id: { type: 'string' },
            offerId: { type: 'string' },
          },
        },
      },
    },
    async (req) => {
      const actor = await authenticate(req, deps.auth);
      const { id, offerId } = req.params as { id: string; offerId: string };
      assertRiderAccess(actor, id);
      return deps.dispatch.acceptOffer(id, offerId);
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/reject',
    {
      schema: {
        tags: ['Dispatch'],
        summary: 'Reject a pending offer and immediately re-dispatch to the next nearest rider',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id', 'offerId'],
          properties: {
            id: { type: 'string' },
            offerId: { type: 'string' },
          },
        },
      },
    },
    async (req) => {
      const actor = await authenticate(req, deps.auth);
      const { id, offerId } = req.params as { id: string; offerId: string };
      assertRiderAccess(actor, id);
      return deps.dispatch.rejectOffer(id, offerId);
    }
  );
}
