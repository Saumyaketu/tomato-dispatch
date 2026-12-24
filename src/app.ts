import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { AppConfig } from './config.js';
import type { Infrastructure } from './infra/interfaces.js';
import { AuthService, type AuthContext } from './modules/auth/auth.service.js';
import { DispatchService } from './modules/dispatch/dispatch.service.js';
import { DispatchWorker } from './modules/dispatch/dispatch.worker.js';
import { OrderService } from './modules/orders/order.service.js';
import { PaymentService } from './modules/payments/payment.service.js';
import { RiderService } from './modules/riders/rider.service.js';
import { SupportService } from './modules/support/support.service.js';
import { TrackingHub } from './modules/tracking/tracking.hub.js';
import { registerAuthRoutes } from './routes/auth.routes.js';
import { registerDemoRoutes } from './routes/demo.routes.js';
import { registerEvalRoutes } from './routes/eval.routes.js';
import { registerOpsRoutes } from './routes/ops.routes.js';
import { registerOrderRoutes } from './routes/order.routes.js';
import { registerPaymentRoutes } from './routes/payment.routes.js';
import { registerRiderRoutes } from './routes/rider.routes.js';
import { registerSupportRoutes } from './routes/support.routes.js';
import { registerTrackingRoutes } from './routes/tracking.routes.js';
import { AppError, Errors, formatErrorEnvelope } from './utils/errors.js';

export interface AppContext {
  app: FastifyInstance;
  config: AppConfig;
  infra: Infrastructure;
  auth: AuthService;
  orders: OrderService;
  riders: RiderService;
  dispatch: DispatchService;
  worker: DispatchWorker;
  payments: PaymentService;
  tracking: TrackingHub;
  support: SupportService;
  adminToken: string;
}

export async function authenticate(req: FastifyRequest, auth: AuthService): Promise<AuthContext> {
  const header = req.headers.authorization;
  if (!header || !header.toLowerCase().startsWith('bearer ')) {
    throw Errors.unauthorized('MISSING_TOKEN', 'Authorization: Bearer <token> header is required');
  }
  const token = header.slice(7).trim();
  const payload = auth.verifyToken(token);
  return auth.resolveContext(payload);
}

export async function authenticateFromHeaderOrQuery(
  req: FastifyRequest,
  auth: AuthService
): Promise<AuthContext> {
  const header = req.headers.authorization;
  if (header && header.toLowerCase().startsWith('bearer ')) {
    const token = header.slice(7).trim();
    return auth.resolveContext(auth.verifyToken(token));
  }
  const query = req.query as { token?: string } | undefined;
  if (query?.token && query.token.trim()) {
    return auth.resolveContext(auth.verifyToken(query.token.trim()));
  }
  throw Errors.unauthorized(
    'MISSING_TOKEN',
    'Provide JWT via Authorization: Bearer <token> header or ?token=<jwt>'
  );
}

export async function enforceRateLimit(
  req: FastifyRequest,
  reply: FastifyReply,
  deps: { config: AppConfig; infra: Infrastructure },
  bucketPrefix: string,
  limit: number
): Promise<void> {
  if (!deps.config.rateLimitEnabled) return;
  const key = `${bucketPrefix}:${req.ip}`;
  const result = await deps.infra.rateLimiter.check(
    key,
    limit,
    deps.config.rateLimitWindowSeconds
  );
  reply.header('X-RateLimit-Limit', String(result.limit));
  reply.header('X-RateLimit-Remaining', String(result.remaining));
  reply.header('X-RateLimit-Reset', String(result.resetSeconds));

  if (!result.allowed) {
    reply.header('Retry-After', String(result.resetSeconds));
    throw Errors.tooManyRequests(
      `Rate limit exceeded (${result.limit} requests per ${deps.config.rateLimitWindowSeconds}s)`,
      { retry_after_seconds: result.resetSeconds }
    );
  }
}

export async function buildApp(config: AppConfig, infra: Infrastructure): Promise<AppContext> {
  const app = Fastify({
    trustProxy: config.trustProxy,
    logger:
      config.nodeEnv === 'test'
        ? false
        : {
            level: config.logLevel,
          },
    ajv: {
      customOptions: {
        strict: false,
      },
    },
  });

  // Preserve exact raw JSON bytes for payment webhook HMAC verification.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    (req as FastifyRequest & { rawBody: string }).rawBody = raw;
    if (raw.length === 0) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      done(
        Object.assign(Errors.badRequest('INVALID_JSON', 'Request body must be valid JSON'), {
          cause: err,
        })
      );
    }
  });

  await app.register(cors, { origin: true });

  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Live — Dispatch & Live Tracking API',
        description:
          'Backend for order lifecycle management, async queue-driven rider dispatch, high-frequency GPS location ingestion, live SSE tracking with ETA, HMAC-signed payment webhooks, and tool-grounded AI support.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
      tags: [
        { name: 'Auth', description: 'Registration, login, JWT roles' },
        { name: 'Orders', description: 'Idempotent order creation and strict state machine' },
        { name: 'Riders', description: 'Location ingestion (5s pings) and offline detection' },
        { name: 'Dispatch', description: 'Offers, atomic accept/reject, timeout handling' },
        { name: 'Tracking', description: 'Realtime SSE tracking and ETA stream' },
        { name: 'Payments', description: 'HMAC-SHA256 signed idempotent payment webhooks' },
        { name: 'AI Support', description: 'Tool-calling grounded support and delay classification' },
        { name: 'Eval Hooks', description: 'Automated evaluation actor provisioning' },
        { name: 'Ops', description: 'Health, readiness, surge state, invariants, delay metrics' },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });

  // Consistent error envelope across all routes & Fastify schema validation failures.
  app.setErrorHandler((err, req, reply) => {
    const requestId = req.id;
    if (err instanceof AppError) {
      return reply
        .status(err.statusCode)
        .send(formatErrorEnvelope(err.code, err.message, requestId, err.details));
    }

    const fastifyErr = err as { statusCode?: number; validation?: unknown; message?: string };
    if (fastifyErr.validation) {
      return reply
        .status(400)
        .send(
          formatErrorEnvelope('VALIDATION_ERROR', fastifyErr.message || 'Invalid request', requestId, {
            validation: fastifyErr.validation,
          })
        );
    }

    if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply
        .status(fastifyErr.statusCode)
        .send(
          formatErrorEnvelope(
            'REQUEST_ERROR',
            fastifyErr.message || 'Bad request',
            requestId
          )
        );
    }

    req.log.error(err);
    return reply
      .status(500)
      .send(formatErrorEnvelope('INTERNAL_ERROR', 'An unexpected error occurred', requestId));
  });

  app.setNotFoundHandler((req, reply) => {
    return reply
      .status(404)
      .send(formatErrorEnvelope('NOT_FOUND', `Route ${req.method} ${req.url} not found`, req.id));
  });

  // Wire services
  const tracking = new TrackingHub(infra.pubsub);
  const auth = new AuthService(infra, config);
  const dispatch = new DispatchService(infra, config, tracking);
  const riders = new RiderService(infra, config, tracking, dispatch);
  const orders = new OrderService(infra, dispatch, tracking);
  const payments = new PaymentService(infra, config, tracking);
  const support = new SupportService(infra, config);
  const worker = new DispatchWorker(infra, dispatch, riders, config, {
    info: (msg, obj) => app.log.info(obj ?? {}, msg),
    error: (msg, obj) => app.log.error(obj ?? {}, msg),
  });

  const seededAdmin = await auth.seedAdminIfNeeded();

  // Register routes
  registerAuthRoutes(app, { auth, config, infra });
  registerOrderRoutes(app, { auth, orders, config, infra });
  registerRiderRoutes(app, { auth, riders, dispatch, config, infra });
  registerPaymentRoutes(app, { payments });
  registerTrackingRoutes(app, { auth, orders, tracking });
  registerSupportRoutes(app, { auth, support, config, infra });
  registerEvalRoutes(app, { auth, config, adminToken: seededAdmin.token });
  registerOpsRoutes(app, { auth, infra, dispatch, support });
  registerDemoRoutes(app, { config });

  await app.ready();

  return {
    app,
    config,
    infra,
    auth,
    orders,
    riders,
    dispatch,
    worker,
    payments,
    tracking,
    support,
    adminToken: seededAdmin.token,
  };
}
