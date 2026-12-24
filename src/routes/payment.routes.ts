import type { FastifyInstance } from 'fastify';
import type { PaymentService } from '../modules/payments/payment.service.js';

export function registerPaymentRoutes(
  app: FastifyInstance,
  deps: { payments: PaymentService }
): void {
  app.register(async (scoped) => {
    // Capture raw body without failing early on invalid JSON so HMAC verification
    // always runs first and returns 401 on unsigned or forged payloads.
    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
      const raw = typeof body === 'string' ? body : body.toString('utf8');
      (req as unknown as { rawBody: string }).rawBody = raw;
      done(null, raw);
    });

    scoped.post(
      '/api/payments/webhook',
      {
        // Keep schema.body for OpenAPI/Swagger docs while bypassing AJV before HMAC verification.
        validatorCompiler: () => () => true,
        schema: {
          tags: ['Payments'],
          summary: 'Signed payment webhook (HMAC-SHA256 X-Signature: t=<unix>,v1=<hex>, idempotent)',
          headers: {
            type: 'object',
            properties: {
              'x-signature': {
                type: 'string',
                description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
              },
            },
          },
          body: {
            type: 'object',
            required: ['id', 'type', 'data'],
            properties: {
              id: { type: 'string' },
              type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
              data: {
                type: 'object',
                required: ['order_id', 'amount'],
                properties: {
                  order_id: { type: 'string' },
                  amount: { type: 'number' },
                },
              },
            },
          },
        },
      },
      async (req, reply) => {
        const reqWithRaw = req as unknown as { rawBody?: string };
        const rawBody =
          typeof reqWithRaw.rawBody === 'string'
            ? reqWithRaw.rawBody
            : typeof req.body === 'string'
              ? req.body
              : JSON.stringify(req.body ?? {});
        const sigHeaderRaw = req.headers['x-signature'];
        const signatureHeader = Array.isArray(sigHeaderRaw) ? sigHeaderRaw[0] : sigHeaderRaw;

        const result = await deps.payments.handleWebhook({
          rawBody,
          signatureHeader,
        });

        return reply.status(200).send(result);
      }
    );
  });
}
