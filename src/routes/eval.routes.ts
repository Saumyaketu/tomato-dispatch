import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { AuthService } from '../modules/auth/auth.service.js';
import { Errors } from '../utils/errors.js';
import { evalActorsSchema } from '../utils/validation.js';

export function registerEvalRoutes(
  app: FastifyInstance,
  deps: { auth: AuthService; config: AppConfig }
): void {
  app.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval Hooks'],
        summary: 'Seed riders, restaurants, and customers near a coordinate (gated by ENABLE_EVAL_HOOKS)',
        body: {
          type: 'object',
          properties: {
            riders: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
            restaurants: { type: 'integer', minimum: 0, maximum: 200, default: 0 },
            customers: { type: 'integer', minimum: 0, maximum: 500, default: 0 },
            near: {
              type: 'object',
              properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            },
            rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              riders: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    token: { type: 'string' },
                    capacity: { type: 'integer' },
                  },
                },
              },
              restaurants: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { id: { type: 'string' }, token: { type: 'string' } },
                },
              },
              customers: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { id: { type: 'string' }, token: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      if (!deps.config.enableEvalHooks) {
        throw Errors.forbidden(
          'EVAL_HOOKS_DISABLED',
          'Eval hooks are disabled. Set ENABLE_EVAL_HOOKS=true to enable.'
        );
      }

      const parsed = evalActorsSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid eval actors payload', {
          issues: parsed.error.issues,
        });
      }

      const result = await deps.auth.createEvalActors(parsed.data);
      return reply.status(200).send(result);
    }
  );
}
