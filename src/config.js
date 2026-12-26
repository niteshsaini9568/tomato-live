const env = process.env;

export const config = {
  port: Number(env.PORT || 3000),
  databaseUrl: env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  pgSsl: env.PGSSL === 'true',
  redisUrl: env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: env.JWT_SECRET || 'dev-secret-change-me',
  webhookSecret: env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  webhookToleranceSec: 300,
  evalEnabled: env.EVAL_ENABLED === 'true',
  adminEmail: env.ADMIN_EMAIL || 'admin@tomato.local',
  adminPassword: env.ADMIN_PASSWORD || 'admin123',
  runWorker: env.RUN_WORKER !== 'false',
  offerTtlSec: Number(env.OFFER_TTL_SECONDS || 30),
  dispatchRadiusKm: Number(env.DISPATCH_RADIUS_KM || 5),
  riderOfflineSec: 60,
  // Surge: demand/free-rider ratio at which dispatch widens its search radius.
  surgeRatio: Number(env.SURGE_RATIO || 1.5),
  surgeRadiusKm: Number(env.SURGE_RADIUS_KM || 8),
  // Batching: two orders share a route when they leave one restaurant and drop within this distance.
  batchDropKm: Number(env.BATCH_DROP_KM || 2),
  // ETA model: straight-line distance * road factor at an average city speed.
  roadFactor: 1.3,
  riderSpeedKmh: Number(env.RIDER_SPEED_KMH || 20),
  rateLimitPerMin: Number(env.RATE_LIMIT_PER_MIN || 1200),
  supportModel: env.SUPPORT_MODEL || 'claude-opus-5-5',
  groqModel: env.GROQ_MODEL || 'llama-3.3-70b-versatile',
  groqBaseUrl: env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
};
