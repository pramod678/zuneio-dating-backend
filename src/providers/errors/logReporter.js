import { logger } from '../../common/logger.js';

/** Structured error logs; production log shipping turns these into alerts. */
export const logReporter = {
  capture(err, context = {}) {
    logger.error({ err, ...context }, 'unhandled error');
  },
};
