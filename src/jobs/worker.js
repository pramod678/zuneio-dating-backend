import { Queue, Worker } from 'bullmq';
import { env } from '../config/env.js';
import { logger } from '../common/logger.js';
import { prisma } from '../common/prisma.js';
import { redis } from '../common/redis.js';
import { errorReporter } from '../providers/index.js';
import { handlers } from './handlers.js';
import { QUEUE_NAME, queueConnection } from './queue.js';

const worker = new Worker(
  QUEUE_NAME,
  async (job) => {
    const handler = handlers[job.name];
    if (!handler) throw new Error(`No handler for job ${job.name}`);
    await handler(job.data);
  },
  { connection: queueConnection(), concurrency: 5 },
);

worker.on('completed', (job) => logger.info({ job: job.name, id: job.id }, 'job completed'));
worker.on('failed', (job, err) => {
  logger.error({ job: job?.name, id: job?.id, attempts: job?.attemptsMade, err }, 'job failed');
  // Out of retries: the job stays in the failed set (dead letter) and is reported once.
  if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) errorReporter.capture(err, { kind: 'job_dead_letter', job: job.name, jobId: job.id });
});
logger.info(`worker listening on queue ${QUEUE_NAME}`);

// Recurring jobs. upsertJobScheduler is idempotent, so every worker can register them safely.
const scheduler = new Queue(QUEUE_NAME, { connection: queueConnection() });
await scheduler.upsertJobScheduler('account-sweep', { every: 10 * 60 * 1000 }, { name: 'account.sweep', data: {} });
await scheduler.upsertJobScheduler('growth-sweep', { every: 10 * 60 * 1000 }, { name: 'growth.sweep', data: {} });
await scheduler.upsertJobScheduler('verification-sweep', { every: 10 * 60 * 1000 }, { name: 'verification.sweep', data: {} });
await scheduler.upsertJobScheduler('dates-sweep', { every: 5 * 60 * 1000 }, { name: 'dates.sweep', data: {} });
await scheduler.upsertJobScheduler('billing-reconcile', { every: 60 * 60 * 1000 }, { name: 'billing.reconcile', data: {} });
await scheduler.close();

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
