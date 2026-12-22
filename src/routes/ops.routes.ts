import type { FastifyInstance } from 'fastify';
import type { Infrastructure } from '../infra/interfaces.js';
import type { AuthService } from '../modules/auth/auth.service.js';
import type { DispatchService } from '../modules/dispatch/dispatch.service.js';
import type { SupportService } from '../modules/support/support.service.js';
import { Errors } from '../utils/errors.js';
import { authenticate } from '../app.js';

export function registerOpsRoutes(
  app: FastifyInstance,
  deps: {
    auth: AuthService;
    infra: Infrastructure;
    dispatch: DispatchService;
    support: SupportService;
  }
): void {
  app.get(
    '/health',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Liveness probe',
      },
    },
    async () => ({
      status: 'ok',
      service: 'tomato-live',
      storage_mode: deps.infra.mode,
      uptime_seconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    })
  );

  app.get(
    '/ready',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Readiness probe with queue depth and rider counts',
      },
    },
    async () => {
      const [stats, queueDepth, onlineGeoRiders, surge] = await Promise.all([
        deps.infra.store.getStats(),
        deps.infra.queue.size(),
        deps.infra.locations.countOnlineRiders(),
        deps.dispatch.getSurgeSnapshot(),
      ]);
      return {
        status: 'ready',
        storage_mode: deps.infra.mode,
        queue_depth: queueDepth,
        online_geo_riders: onlineGeoRiders,
        invariants_ok: stats.double_assigned_orders === 0 && stats.capacity_overflow_riders === 0,
        stats,
        surge,
      };
    }
  );

  app.get(
    '/api/ops/surge',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Current surge multiplier and city demand/supply ratio',
      },
    },
    async () => deps.dispatch.getSurgeSnapshot()
  );

  app.get(
    '/api/ops/metrics',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Admin metrics and live concurrency invariant audit',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const actor = await authenticate(req, deps.auth);
      if (actor.role !== 'admin') {
        throw Errors.forbidden('FORBIDDEN', 'Admin role required');
      }
      const [stats, queueDepth, surge] = await Promise.all([
        deps.infra.store.getStats(),
        deps.infra.queue.size(),
        deps.dispatch.getSurgeSnapshot(),
      ]);
      return {
        storage_mode: deps.infra.mode,
        queue_depth: queueDepth,
        invariants: {
          zero_double_assignments: stats.double_assigned_orders === 0,
          zero_capacity_overflows: stats.capacity_overflow_riders === 0,
        },
        stats,
        surge,
      };
    }
  );

  app.get(
    '/api/ops/delays',
    {
      schema: {
        tags: ['Ops'],
        summary: 'Admin delay classification breakdown across orders',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const actor = await authenticate(req, deps.auth);
      if (actor.role !== 'admin') {
        throw Errors.forbidden('FORBIDDEN', 'Admin role required');
      }
      return deps.support.getOpsDelaySummary();
    }
  );
}
