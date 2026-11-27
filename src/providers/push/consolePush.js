import { logger } from '../../common/logger.js';

/** DEV ONLY: logs push notifications instead of sending through FCM/APNs. */
export const consolePush = {
  async send({ userId, tokens, title }) {
    logger.info({ userId: String(userId), tokens: tokens.length, title }, '[dev-push] notification');
  },
};
