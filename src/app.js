import Fastify from 'fastify';
import jwt from 'jsonwebtoken';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { authRoutes } from './auth.js';
import { config } from './config.js';
import { redis } from './db.js';
import { AppError, errorHandler } from './errors.js';
import { evalRoutes } from './eval.js';
import { orderRoutes } from './orders.js';
import { paymentRoutes } from './payments.js';
import { riderRoutes } from './riders.js';
import { supportRoutes } from './support.js';
import { trackingRoutes } from './tracking.js';

export async function buildApp() {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'info' }, trustProxy: true });

  // keep the raw body: the payment webhook signs the exact bytes
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body;
    if (body === '') return done(null, {});
    try {
      done(null, JSON.parse(body));
    } catch {
      done(new AppError(400, 'INVALID_JSON', 'Body is not valid JSON'));
    }
  });

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: `No route ${req.method} ${req.url.split('?')[0]}` } }));

  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live API', version: '1.0.0', description: 'Order dispatch and live tracking backend' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  // per user (one office NAT should not throttle a fleet), else per IP
  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitPerMin,
    timeWindow: '1 minute',
    redis,
    // only a verified token earns its own bucket; made-up tokens fall back to the IP
    keyGenerator: (req) => {
      const token = req.headers.authorization?.slice(7) || req.query?.token;
      try { return `u:${jwt.verify(token, config.jwtSecret).sub}`; } catch { return `ip:${req.ip}`; }
    },
    errorResponseBuilder: (req, ctx) => new AppError(429, 'RATE_LIMITED', `Too many requests; retry in ${ctx.after}`),
  });

  app.get('/health', { schema: { hide: true }, config: { rateLimit: false } }, async () => ({ ok: true }));
  app.get('/', { schema: { hide: true } }, async (req, reply) => reply.redirect('/docs'));

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(trackingRoutes);
  await app.register(riderRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(evalRoutes);
  return app;
}
