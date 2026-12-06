import { logger } from '../common/logger.js';
import { handlers } from './handlers.js';

/**
 * Photo and face-scan sweeps for JOBS_INLINE=true, where no BullMQ worker (and so no job scheduler) runs.
 * Without them a photo or face scan whose check was cut short (a restart, the host stopping the instance)
 * would wait forever. Only these two: they are safe to run from more than one process (each decision
 * applies only to a case still pending); the other sweeps stay with a real worker (src/jobs/runWorker.js).
 * Each runs once soon after start, then on its interval; a run still going is never overlapped.
 */
const SWEEPS = {
  'verification.sweep': 2 * 60_000,
  'media.sweep': 5 * 60_000,
};

export function startInlineSweeps() {
  const timers = [];
  const running = new Set();
  // One sweep at a time across all of them: they share the database pool and, for photos and face
  // scans, the image checker's memory.
  let chain = Promise.resolve();
  const run = (name) => {
    if (running.has(name)) return;
    running.add(name);
    chain = chain
      .then(() => handlers[name]({}))
      .catch((err) => logger.error({ err, job: name }, 'sweep failed'))
      .finally(() => running.delete(name));
  };
  let offset = 0;
  for (const [name, every] of Object.entries(SWEEPS)) {
    if (!handlers[name]) continue;
    offset += 3000; // spread the first runs out after start-up
    timers.push(setTimeout(() => run(name), 20_000 + offset).unref());
    timers.push(setInterval(() => run(name), every).unref());
  }
  logger.info('photo and face-scan sweeps running in the API process (JOBS_INLINE)');
  return () => timers.forEach((t) => clearTimeout(t));
}
