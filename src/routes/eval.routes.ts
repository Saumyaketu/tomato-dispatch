import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { AuthService } from '../modules/auth/auth.service.js';
import { Errors } from '../utils/errors.js';
import { signWebhookPayload } from '../utils/crypto.js';
import { evalActorsSchema } from '../utils/validation.js';
import { z } from 'zod';

const signWebhookSchema = z.object({
  raw_body: z.string().min(1).max(20_000),
  timestamp: z.number().int().positive().optional(),
});

export function registerEvalRoutes(
  app: FastifyInstance,
  deps: { auth: AuthService; config: AppConfig; adminToken?: string }
): void {
  function assertEvalEnabled(): void {
    if (!deps.config.enableEvalHooks) {
      throw Errors.forbidden(
        'EVAL_HOOKS_DISABLED',
        'Eval hooks are disabled. Set ENABLE_EVAL_HOOKS=true to enable.'
      );
    }
  }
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
      assertEvalEnabled();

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

  app.post(
    '/api/eval/sign-webhook',
    {
      schema: {
        tags: ['Eval Hooks'],
        summary: 'Compute HMAC-SHA256 X-Signature header for testing webhooks (gated by ENABLE_EVAL_HOOKS)',
        body: {
          type: 'object',
          required: ['raw_body'],
          properties: {
            raw_body: { type: 'string' },
            timestamp: { type: 'integer' },
          },
        },
      },
    },
    async (req, reply) => {
      assertEvalEnabled();
      const parsed = signWebhookSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid sign-webhook payload', {
          issues: parsed.error.issues,
        });
      }
      const timestamp = parsed.data.timestamp ?? Math.floor(Date.now() / 1000);
      const signature = signWebhookPayload(
        deps.config.paymentWebhookSecret,
        parsed.data.raw_body,
        timestamp
      );
      return reply.status(200).send({ signature, timestamp });
    }
  );

  app.post(
    '/api/eval/admin-token',
    {
      schema: {
        tags: ['Eval Hooks'],
        summary: 'Issue admin JWT for ops panels in /demo (gated by ENABLE_EVAL_HOOKS)',
      },
    },
    async (_req, reply) => {
      assertEvalEnabled();
      if (!deps.adminToken) {
        throw Errors.notFound('ADMIN_TOKEN_UNAVAILABLE', 'Admin token is not available');
      }
      return reply.status(200).send({ token: deps.adminToken });
    }
  );
}
