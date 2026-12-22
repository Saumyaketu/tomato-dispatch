import type { FastifyInstance } from 'fastify';
import type { AuthService } from '../modules/auth/auth.service.js';
import type { AppConfig } from '../config.js';
import type { Infrastructure } from '../infra/interfaces.js';
import { Errors } from '../utils/errors.js';
import { loginSchema, registerSchema } from '../utils/validation.js';
import { authenticate, enforceRateLimit } from '../app.js';

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: { auth: AuthService; config: AppConfig; infra: Infrastructure }
): void {
  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant, or rider account',
        body: {
          type: 'object',
          required: ['email', 'password', 'name'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string', minLength: 6 },
            name: { type: 'string' },
            role: { type: 'string', enum: ['customer', 'restaurant', 'rider'], default: 'customer' },
            location: {
              type: 'object',
              properties: { lat: { type: 'number' }, lng: { type: 'number' } },
            },
            address: { type: 'string' },
            capacity: { type: 'integer', minimum: 1, maximum: 5 },
          },
        },
      },
    },
    async (req, reply) => {
      await enforceRateLimit(req, reply, deps, 'auth', deps.config.rateLimitAuthMax);
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid registration payload', {
          issues: parsed.error.issues,
        });
      }
      const res = await deps.auth.register(parsed.data);
      return reply.status(201).send(res);
    }
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Authenticate and obtain a JWT token',
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      await enforceRateLimit(req, reply, deps, 'auth', deps.config.rateLimitAuthMax);
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid login payload', {
          issues: parsed.error.issues,
        });
      }
      const res = await deps.auth.login(parsed.data.email, parsed.data.password);
      return reply.send(res);
    }
  );

  app.get(
    '/api/auth/me',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Get authenticated actor identity',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const actor = await authenticate(req, deps.auth);
      return { user: actor };
    }
  );

  app.get(
    '/api/restaurants',
    {
      schema: {
        tags: ['Catalog'],
        summary: 'List available restaurants and locations',
      },
    },
    async () => {
      const restaurants = await deps.infra.store.listRestaurants();
      return { restaurants };
    }
  );
}
