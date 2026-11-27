import { logger } from '../../common/logger.js';
import { openText } from '../../common/crypto.js';

/** Associated data for message ciphertexts: a body only decrypts inside its own conversation. */
export const messageContext = (conversationId) => `conversation:${conversationId}`;

/** Plain text of a stored message, or null if it cannot be decrypted (for example a retired key). */
export function decryptBody(m) {
  try {
    return openText(m.body_enc, messageContext(m.conversation_id));
  } catch (err) {
    logger.error({ err, messageId: m.message_id.toString() }, 'message could not be decrypted');
    return null;
  }
}
