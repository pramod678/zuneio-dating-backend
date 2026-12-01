import { decryptPayload, encryptPayload, payloadEncryptionEnabled } from '../common/payloadCrypto.js';
import { fail } from '../common/response.js';

/**
 * Opt-in per request (ENCRYPTION_ENABLED): clients that send `X-Encrypted: 1` (the app and the admin
 * console) post `{ payload }` and receive `{ payload }`, errors included. Requests without the header
 * (store and Razorpay webhooks, health checks, curl) stay plain JSON. Raw uploads keep their bodies;
 * only their JSON response is encrypted.
 */
export function payloadEncryption(req, res, next) {
  if (!payloadEncryptionEnabled() || req.get('x-encrypted') !== '1') return next();
  const json = res.json.bind(res);
  res.json = (body) => json({ payload: encryptPayload(JSON.stringify(body)) });
  res.set('X-Encrypted', '1');
  if (req.body && typeof req.body.payload === 'string') {
    try {
      req.body = JSON.parse(decryptPayload(req.body.payload));
    } catch {
      return fail(res, 400, 'PAYLOAD_INVALID', 'The request couldn’t be read. Update the app or try again.');
    }
  }
  return next();
}
