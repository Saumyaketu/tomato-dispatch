import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import { renderDemoPage } from '../demo/page.js';

export function registerDemoRoutes(app: FastifyInstance, deps: { config: AppConfig }): void {
  const html = renderDemoPage({
    evalHooksEnabled: deps.config.enableEvalHooks,
    offerTimeoutSeconds: deps.config.offerTimeoutSeconds,
    storageMode: deps.config.storageMode,
  });

  app.get('/', { schema: { hide: true } }, async (_req, reply) => {
    return reply.redirect('/demo');
  });

  app.get('/demo', { schema: { hide: true } }, async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(html);
  });
}
