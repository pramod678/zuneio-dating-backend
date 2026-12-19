import { Queue, Worker } from 'bullmq';
import { logger } from '../common/logger.js';
import { errorReporter } from '../providers/index.js';
import { handlers } from './handlers.js';
import { QUEUE_NAME, queueConnection } from './queue.js';

/**
 * Starts the BullMQ worker and registers the recurring jobs. Used by the standalone worker process
 * (src/jobs/worker.js) and, with RUN_WORKER_IN_API=true, inside the API process (src/server.js).
 * Returns the worker; call `worker.close()` to finish running jobs and stop.
 */
export async function startWorker() {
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
  // Runs at once when a worker starts, so photos uploaded while no worker was running appear straight away.
  await scheduler.upsertJobScheduler('media-sweep', { every: 5 * 60 * 1000 }, { name: 'media.sweep', data: {} });
  await scheduler.upsertJobScheduler('account-sweep', { every: 10 * 60 * 1000 }, { name: 'account.sweep', data: {} });
  await scheduler.upsertJobScheduler('growth-sweep', { every: 10 * 60 * 1000 }, { name: 'growth.sweep', data: {} });
  await scheduler.upsertJobScheduler('verification-sweep', { every: 10 * 60 * 1000 }, { name: 'verification.sweep', data: {} });
  await scheduler.upsertJobScheduler('dates-sweep', { every: 5 * 60 * 1000 }, { name: 'dates.sweep', data: {} });
  await scheduler.upsertJobScheduler('scheduled-messages', { every: 60 * 1000 }, { name: 'messages.scheduled', data: {} });
  await scheduler.upsertJobScheduler('scheduled-boosts', { every: 60 * 1000 }, { name: 'boosts.scheduled', data: {} });
  await scheduler.upsertJobScheduler('checkins-sweep', { every: 2 * 60 * 1000 }, { name: 'checkins.sweep', data: {} });
  await scheduler.upsertJobScheduler('travel-sweep', { every: 10 * 60 * 1000 }, { name: 'travel.sweep', data: {} });
  await scheduler.upsertJobScheduler('invites-sweep', { every: 10 * 60 * 1000 }, { name: 'invites.sweep', data: {} });
  await scheduler.upsertJobScheduler('visits-sweep', { every: 6 * 60 * 60 * 1000 }, { name: 'visits.sweep', data: {} });
  await scheduler.upsertJobScheduler('stories-sweep', { every: 10 * 60 * 1000 }, { name: 'stories.sweep', data: {} });
  await scheduler.upsertJobScheduler('notifications-sweep', { every: 60 * 1000 }, { name: 'notifications.sweep', data: {} });
  await scheduler.upsertJobScheduler('billing-reconcile', { every: 60 * 60 * 1000 }, { name: 'billing.reconcile', data: {} });
  await scheduler.close();

  return worker;
}
