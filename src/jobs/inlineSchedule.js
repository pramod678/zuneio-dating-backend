import { logger } from '../common/logger.js';
import { env } from '../config/env.js';
import { handlers } from './handlers.js';

/**
 * Sweeps for JOBS_INLINE=true, where no BullMQ worker (and so no job scheduler) runs. Without them a photo or
 * face scan whose check was cut short (a restart, the host stopping the instance) would wait forever, and
 * nobody would be reminded of a date or asked to check in after it. Only these: they are safe to run from more
 * than one process (each claims its rows, or applies only to a case still pending); the other sweeps stay with
 * a real worker (src/jobs/runWorker.js). Nothing runs while the host has the instance asleep.
 * Each runs once soon after start, then on its interval; a run still going is never overlapped.
 */
const SWEEPS = {
  'verification.sweep': 2 * 60_000,
  'media.sweep': 5 * 60_000,
  'travel.sweep': 10 * 60_000,
  'visits.sweep': 6 * 60 * 60_000,
  'stories.sweep': 10 * 60_000,
  // Each reminder, message sent later and "you earned points" goes out once, from whichever process claims it. One that can
  // only print notifications (a developer's computer on the shared database) must not claim them from the
  // server that can send them.
  ...(env.PUSH_PROVIDER === 'console' ? {} : { 'checkins.sweep': 2 * 60_000, 'messages.scheduled': 60_000, 'boosts.scheduled': 60_000, 'dates.sweep': 5 * 60_000, 'invites.sweep': 10 * 60_000 }),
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
  logger.info(`sweeps running in the API process (JOBS_INLINE): ${Object.keys(SWEEPS).join(', ')}`);
  return () => timers.forEach((t) => clearTimeout(t));
}
