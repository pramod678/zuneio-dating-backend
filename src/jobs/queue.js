import { Queue } from 'bullmq';
import client from 'prom-client';
import { env } from '../config/env.js';
import { logger } from '../common/logger.js';
import { metrics, registry } from '../common/metrics.js';
import { handlers } from './handlers.js';

const QUEUE_NAME = 'zuneio-default';
let queue;

export const queueConnection = () => ({ url: env.REDIS_URL });

/**
 * Enqueue a background job (media processing, notifications, ...).
 * With JOBS_INLINE=true the handler runs in-process, which keeps tests deterministic. `detached` (inline
 * only) starts it without waiting, for slow jobs a request shouldn't hold up (the face check); the sweeps
 * retry it if the process stops first.
 */
export async function enqueue(name, data, { detached, ...opts } = {}) {
  if (env.JOBS_INLINE && detached && env.NODE_ENV !== 'test') {
    setImmediate(() => enqueue(name, data, opts));
    return;
  }
  if (env.JOBS_INLINE) {
    try {
      await handlers[name](data);
      metrics.jobs.inc({ job: name, outcome: 'completed' });
    } catch (err) {
      metrics.jobs.inc({ job: name, outcome: 'failed' });
      logger.error({ err, job: name }, 'inline job failed');
    }
    return;
  }
  queue ??= new Queue(QUEUE_NAME, { connection: queueConnection() });
  await queue.add(name, data, {
    attempts: 5,
    backoff: { type: 'exponential', delay: 2000 },
    removeOnComplete: 1000,
    removeOnFail: false, // keep failed jobs as the dead-letter record
    ...opts,
  });
}

/** Enqueue many jobs of one kind in one round trip (campaign pushes). */
export async function enqueueMany(name, list, opts = {}) {
  if (!list.length) return;
  if (env.JOBS_INLINE) {
    for (const data of list) await enqueue(name, data, opts);
    return;
  }
  queue ??= new Queue(QUEUE_NAME, { connection: queueConnection() });
  await queue.addBulk(list.map((data) => ({ name, data, opts: { attempts: 5, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 1000, removeOnFail: false, ...opts } })));
}

/** Queue depth by state; "failed" jobs are the dead-letter set to alert on (SRS §9). */
const queueDepth = new client.Gauge({ name: 'zuneio_queue_jobs', help: 'Background jobs by state', labelNames: ['state'], registers: [registry] });

export async function updateQueueMetrics() {
  if (env.JOBS_INLINE) return;
  queue ??= new Queue(QUEUE_NAME, { connection: queueConnection() });
  const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
  for (const [state, n] of Object.entries(counts)) queueDepth.set({ state }, n);
}

/**
 * Development hint: without a worker, queued jobs (photo checks, pushes) wait forever and the app
 * keeps showing new photos as "In review".
 */
export async function warnIfNoWorker() {
  if (env.JOBS_INLINE) return;
  queue ??= new Queue(QUEUE_NAME, { connection: queueConnection() });
  if ((await queue.getWorkers()).length) return;
  logger.warn('No job worker is running: new photos stay "In review" and push notifications wait. Start one with `npm run worker`, or use `npm run dev` to run the API and the worker together.');
}

export async function closeQueue() {
  await queue?.close();
  queue = undefined;
}

export { QUEUE_NAME };
