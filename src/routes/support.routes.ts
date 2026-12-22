import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import type { Infrastructure } from '../infra/interfaces.js';
import type { AuthService } from '../modules/auth/auth.service.js';
import type { SupportService } from '../modules/support/support.service.js';
import { Errors } from '../utils/errors.js';
import { supportAskSchema } from '../utils/validation.js';
import { authenticate, enforceRateLimit } from '../app.js';

export function registerSupportRoutes(
  app: FastifyInstance,
  deps: { auth: AuthService; support: SupportService; config: AppConfig; infra: Infrastructure }
): void {
  app.post(
    '/api/support/ask',
    {
      schema: {
        tags: ['AI Support'],
        summary: 'Ask "where is my order?" or "why is it late?" grounded via real tool calls',
        security: [{ bearerAuth: [] }],
        body: {
          type: 'object',
          required: ['question'],
          properties: {
            order_id: { type: 'string' },
            question: { type: 'string' },
          },
        },
      },
    },
    async (req, reply) => {
      const actor = await authenticate(req, deps.auth);
      await enforceRateLimit(
        req,
        reply,
        deps,
        `support:${actor.userId}`,
        deps.config.rateLimitSupportMax
      );

      const parsed = supportAskSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid support query payload', {
          issues: parsed.error.issues,
        });
      }

      return deps.support.ask({
        actor,
        orderId: parsed.data.order_id,
        question: parsed.data.question,
      });
    }
  );
}
