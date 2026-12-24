import dotenv from 'dotenv';

dotenv.config();

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return value.toLowerCase() === 'true' || value === '1' || value.toLowerCase() === 'yes';
}

function parseNum(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseTrustProxy(
  value: string | undefined
): boolean | string | string[] | ((address: string, hop: number) => boolean) {
  if (!value || value.trim() === '') return false;
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  if (lower === 'true' || lower === 'yes') return true;
  if (/^\d+$/.test(trimmed)) {
    const maxHops = Number(trimmed);
    return (_address: string, hop: number) => hop < maxHops;
  }
  if (trimmed.includes(',')) {
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return trimmed;
}

export type StorageMode = 'memory' | 'postgres-redis';

export interface AppConfig {
  port: number;
  host: string;
  nodeEnv: string;
  logLevel: string;
  storageMode: StorageMode;
  databaseUrl: string | undefined;
  redisUrl: string | undefined;
  jwtSecret: string;
  jwtTtlSeconds: number;
  paymentWebhookSecret: string;
  paymentWebhookToleranceSeconds: number;
  enableEvalHooks: boolean;
  evalHooksSecret: string | undefined;
  trustProxy: boolean | string | string[] | ((address: string, hop: number) => boolean);
  offerTimeoutSeconds: number;
  riderOfflineSeconds: number;
  dispatchSearchRadiusKm: number;
  dispatchSurgeRadiusKm: number;
  dispatchWorkerPollMs: number;
  dispatchWorkerConcurrency: number;
  offerSweeperIntervalMs: number;
  offlineSweeperIntervalMs: number;
  readyOrderSweeperIntervalMs: number;
  dispatchMaxRetryAttempts: number;
  batchPickupRadiusKm: number;
  batchMaxDetourKm: number;
  avgRiderSpeedKmh: number;
  surgeDemandSupplyThreshold: number;
  prepDelayThresholdSeconds: number;
  dispatchDelayThresholdSeconds: number;
  deliveryDelayThresholdSeconds: number;
  rateLimitEnabled: boolean;
  rateLimitDefaultMax: number;
  rateLimitLocationMax: number;
  rateLimitAuthMax: number;
  rateLimitSupportMax: number;
  rateLimitWindowSeconds: number;
  geminiApiKey: string | undefined;
  geminiModel: string;
  openaiApiKey: string | undefined;
  openaiModel: string;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const databaseUrl = process.env.DATABASE_URL?.trim() || undefined;
  const redisUrl = process.env.REDIS_URL?.trim() || undefined;
  const requestedMode = (process.env.STORAGE_MODE || 'auto').toLowerCase();

  let storageMode: StorageMode;
  if (requestedMode === 'postgres-redis') {
    storageMode = 'postgres-redis';
  } else if (requestedMode === 'memory') {
    storageMode = 'memory';
  } else {
    storageMode = databaseUrl && redisUrl ? 'postgres-redis' : 'memory';
  }

  return {
    port: parseNum(process.env.PORT, 3000),
    host: process.env.HOST || '0.0.0.0',
    nodeEnv: process.env.NODE_ENV || 'development',
    logLevel: process.env.LOG_LEVEL || 'info',
    storageMode,
    databaseUrl,
    redisUrl,
    jwtSecret: process.env.JWT_SECRET || 'tomato-live-dev-jwt-secret-change-in-prod',
    jwtTtlSeconds: parseNum(process.env.JWT_TTL_SECONDS, 86400),
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    paymentWebhookToleranceSeconds: parseNum(process.env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS, 300),
    enableEvalHooks: parseBool(process.env.ENABLE_EVAL_HOOKS, true),
    evalHooksSecret: process.env.EVAL_HOOKS_SECRET?.trim() || undefined,
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    offerTimeoutSeconds: parseNum(process.env.OFFER_TIMEOUT_SECONDS, 30),
    riderOfflineSeconds: parseNum(process.env.RIDER_OFFLINE_SECONDS, 60),
    dispatchSearchRadiusKm: parseNum(process.env.DISPATCH_SEARCH_RADIUS_KM, 5),
    dispatchSurgeRadiusKm: parseNum(process.env.DISPATCH_SURGE_RADIUS_KM, 8),
    dispatchWorkerPollMs: parseNum(process.env.DISPATCH_WORKER_POLL_MS, 50),
    dispatchWorkerConcurrency: Math.max(1, parseNum(process.env.DISPATCH_WORKER_CONCURRENCY, 12)),
    offerSweeperIntervalMs: parseNum(process.env.OFFER_SWEEPER_INTERVAL_MS, 1000),
    offlineSweeperIntervalMs: parseNum(process.env.OFFLINE_SWEEPER_INTERVAL_MS, 5000),
    readyOrderSweeperIntervalMs: parseNum(process.env.READY_ORDER_SWEEPER_INTERVAL_MS, 2000),
    dispatchMaxRetryAttempts: parseNum(process.env.DISPATCH_MAX_RETRY_ATTEMPTS, 12),
    batchPickupRadiusKm: parseNum(process.env.BATCH_PICKUP_RADIUS_KM, 1.0),
    batchMaxDetourKm: parseNum(process.env.BATCH_MAX_DETOUR_KM, 2.5),
    avgRiderSpeedKmh: parseNum(process.env.AVG_RIDER_SPEED_KMH, 24),
    surgeDemandSupplyThreshold: parseNum(process.env.SURGE_DEMAND_SUPPLY_THRESHOLD, 1.5),
    prepDelayThresholdSeconds: parseNum(process.env.PREP_DELAY_THRESHOLD_SECONDS, 600),
    dispatchDelayThresholdSeconds: parseNum(process.env.DISPATCH_DELAY_THRESHOLD_SECONDS, 120),
    deliveryDelayThresholdSeconds: parseNum(process.env.DELIVERY_DELAY_THRESHOLD_SECONDS, 1200),
    rateLimitEnabled: parseBool(process.env.RATE_LIMIT_ENABLED, true),
    rateLimitDefaultMax: parseNum(process.env.RATE_LIMIT_DEFAULT_MAX, 5000),
    rateLimitLocationMax: parseNum(process.env.RATE_LIMIT_LOCATION_MAX, 120),
    rateLimitAuthMax: parseNum(process.env.RATE_LIMIT_AUTH_MAX, 500),
    rateLimitSupportMax: parseNum(process.env.RATE_LIMIT_SUPPORT_MAX, 30),
    rateLimitWindowSeconds: parseNum(process.env.RATE_LIMIT_WINDOW_SECONDS, 60),
    geminiApiKey: process.env.GEMINI_API_KEY?.trim() || undefined,
    geminiModel: process.env.GEMINI_MODEL || 'gemini-2.0-flash',
    openaiApiKey: process.env.OPENAI_API_KEY?.trim() || undefined,
    openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    ...overrides,
  };
}
