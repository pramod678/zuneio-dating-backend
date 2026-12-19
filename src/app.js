import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import { payloadEncryption } from './middleware/payloadEncryption.js';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import { env, isProd, trustProxy } from './config/env.js';
import { logger } from './common/logger.js';
import { sha256, timingSafeEqualHex } from './common/crypto.js';
import { lifecycle } from './common/lifecycle.js';
import { httpMetrics, registry } from './common/metrics.js';
import { updateQueueMetrics } from './jobs/queue.js';
import { prisma } from './common/prisma.js';
import { redis } from './common/redis.js';
import { requestId } from './middleware/requestId.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { apiRouter } from './routes/index.js';
import { adminRouter } from './modules/admin/admin.routes.js';
import { invitePageRouter } from './modules/growth/invitePage.routes.js';
import { contactPageRouter } from './modules/safety/contactPage.routes.js';
import { vouchPageRouter } from './modules/vouches/vouchPage.routes.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', trustProxy);
  // BigInt IDs are serialized as strings.
  app.set('json replacer', (key, value) => (typeof value === 'bigint' ? value.toString() : value));

  app.use(requestId);
  app.use(httpMetrics);
  app.use(
    pinoHttp({
      logger,
      autoLogging: env.NODE_ENV !== 'test',
      customProps: (req, res) => ({ requestId: res.locals.requestId }),
      // Method, path and status only: no headers, bodies or query strings in logs.
      serializers: {
        // The keys in a safety contact's and a friend's link work like passwords, so they stay out of the logs.
        req: (req) => ({ method: req.method, url: req.url.split('?')[0].replace(/^(\/(?:safety-contact|vouch)\/).+/, '$1[key]') }),
        res: (res) => ({ statusCode: res.statusCode }),
      },
    }),
  );
  app.use(helmet());
  app.use(
    cors({
      origin: env.CORS_ORIGINS.split(',').map((o) => o.trim()),
      credentials: true,
      // Encrypted responses say so, for browser clients.
      exposedHeaders: ['X-Encrypted'],
    }),
  );

  // Liveness: the process is up. Readiness: dependencies answer and the instance is not draining.
  app.get('/health/live', (req, res) => res.json({ status: 'ok' }));
  const ready = async (req, res) => {
    if (lifecycle.shuttingDown) return res.status(503).json({ status: 'draining' });
    const [db, cache] = await Promise.allSettled([prisma.$queryRaw`SELECT 1`, redis.ping()]);
    const healthy = db.status === 'fulfilled' && cache.status === 'fulfilled';
    return res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'degraded', db: db.status, redis: cache.status });
  };
  app.get('/health/ready', ready);
  app.get('/health', ready);

  // Prometheus scrape endpoint: bearer token when METRICS_TOKEN is set, otherwise dev only.
  app.get('/metrics', async (req, res) => {
    if (env.METRICS_TOKEN) {
      const given = (req.get('authorization') ?? '').replace(/^Bearer /, '');
      if (!timingSafeEqualHex(sha256(given), sha256(env.METRICS_TOKEN))) return res.status(401).end();
    } else if (isProd) {
      return res.status(404).end();
    }
    await updateQueueMetrics();
    res.set('Content-Type', registry.contentType);
    return res.send(await registry.metrics());
  });

  app.use(
    express.json({
      limit: '100kb',
      // Payment webhooks are signed over the exact bytes sent.
      verify: (req, _res, buf) => {
        if (req.originalUrl.startsWith('/api/v1/webhooks/')) req.rawBody = buf;
      },
    }),
  );
  app.use(cookieParser());
  app.use(payloadEncryption);

  // A trusted contact's own page, opened from an email (no account).
  app.use('/safety-contact', contactPageRouter);
  // Where a friend writes about a member (no account).
  app.use('/vouch', vouchPageRouter);
  // What an invite link shared on social media opens.
  app.use('/i', invitePageRouter);

  app.use('/api/v1', apiRouter);
  app.use('/admin/v1', adminRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
