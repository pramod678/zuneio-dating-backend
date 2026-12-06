import http from 'node:http';
import { env, isProd } from './config/env.js';
import { logger } from './common/logger.js';
import { prisma } from './common/prisma.js';
import { redis } from './common/redis.js';
import { lifecycle } from './common/lifecycle.js';
import { errorReporter, storage } from './providers/index.js';
import { attachRealtime, closeRealtime } from './realtime/socket.js';
import { closeQueue, warnIfNoWorker } from './jobs/queue.js';
import { startWorker } from './jobs/runWorker.js';
import { startInlineSweeps } from './jobs/inlineSchedule.js';
import { createApp } from './app.js';

const server = http.createServer(createApp());
// Longer than common load-balancer idle timeouts (60 s), so the balancer closes idle connections first.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
attachRealtime(server);

// Single-service hosting: process background jobs here instead of in a separate worker process.
const worker = env.RUN_WORKER_IN_API && !env.JOBS_INLINE ? await startWorker() : null;
// Jobs run inline: no worker, so no scheduler either. Run the recurring sweeps here.
const stopSweeps = env.JOBS_INLINE ? startInlineSweeps() : null;

server.listen(env.PORT, () => {
  logger.info(`Zuneio API listening on :${env.PORT} (${env.NODE_ENV})`);
  // Uploads go straight to the bucket, so a bucket problem would only show as failed photo uploads.
  storage.check?.().then((problem) => {
    if (problem) logger.error(`File storage (STORAGE_PROVIDER=${env.STORAGE_PROVIDER}) isn't working: ${problem}. Photo, voice note and selfie uploads will fail.`);
    else if (storage.check) logger.info(`File storage ready (STORAGE_PROVIDER=${env.STORAGE_PROVIDER})`);
  });
  // Gives `npm run dev` time to start its worker before checking.
  if (!isProd && !worker) setTimeout(() => warnIfNoWorker().catch(() => {}), 5000).unref();
});

/**
 * Graceful shutdown: readiness turns 503 so the load balancer stops routing here (after an optional
 * SHUTDOWN_DRAIN_MS pause for its next health check), realtime clients are told to reconnect
 * elsewhere, in-flight HTTP requests finish, then connections close. A hard deadline
 * (SHUTDOWN_TIMEOUT_MS) stops a stuck drain.
 */
async function shutdown(signal, exitCode = 0) {
  if (lifecycle.shuttingDown) return;
  lifecycle.shuttingDown = true;
  logger.info(`${signal} received, draining`);
  setTimeout(() => {
    logger.error('shutdown deadline reached, exiting');
    process.exit(1);
  }, env.SHUTDOWN_TIMEOUT_MS).unref();

  if (env.SHUTDOWN_DRAIN_MS) await new Promise((resolve) => setTimeout(resolve, env.SHUTDOWN_DRAIN_MS));
  await closeRealtime();
  await new Promise((resolve) => server.close(resolve));
  stopSweeps?.();
  await worker?.close();
  await closeQueue();
  await prisma.$disconnect();
  redis.disconnect();
  process.exit(exitCode);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  errorReporter.capture(reason instanceof Error ? reason : new Error(String(reason)), { kind: 'unhandledRejection' });
});
process.on('uncaughtException', (err) => {
  errorReporter.capture(err, { kind: 'uncaughtException' });
  shutdown('uncaughtException', 1);
});
