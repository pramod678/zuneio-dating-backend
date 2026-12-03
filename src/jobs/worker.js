import { env } from '../config/env.js';
import { logger } from '../common/logger.js';
import { prisma } from '../common/prisma.js';
import { redis } from '../common/redis.js';
import { errorReporter } from '../providers/index.js';
import { startWorker } from './runWorker.js';

const worker = await startWorker();

let stopping = false;
/** Finishes running jobs (no new ones are taken), then disconnects. */
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  logger.info(`${signal} received, finishing running jobs`);
  setTimeout(() => process.exit(1), env.SHUTDOWN_TIMEOUT_MS).unref();
  await worker.close();
  await prisma.$disconnect();
  redis.disconnect();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => errorReporter.capture(reason instanceof Error ? reason : new Error(String(reason)), { kind: 'unhandledRejection' }));
