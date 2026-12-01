import crypto from 'node:crypto';
import { env } from '../config/env.js';

/**
 * Payload encryption shared with the apps (ENCRYPTION_*; same format as Musix Digital).
 * Wire format: "<iv base64>:<ciphertext base64>", AES-CBC with PKCS#7 padding. ENCRYPTION_KEY is used as
 * UTF-8 bytes: 16/24/32 characters → AES-128/192/256.
 */
const key = () => Buffer.from(env.ENCRYPTION_KEY, 'utf8');
const algorithm = () => `aes-${key().length * 8}-cbc`;

export const payloadEncryptionEnabled = () => env.ENCRYPTION_ENABLED;

export function encryptPayload(plainText) {
  const iv = crypto.randomBytes(env.IV_LENGTH);
  const cipher = crypto.createCipheriv(algorithm(), key(), iv);
  const data = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}:${data.toString('base64')}`;
}

export function decryptPayload(payload) {
  const [ivPart, dataPart] = String(payload).split(':');
  if (!ivPart || !dataPart) throw new Error('Malformed encrypted payload');
  const iv = Buffer.from(ivPart, 'base64');
  if (iv.length !== env.IV_LENGTH) throw new Error('Malformed encrypted payload');
  const decipher = crypto.createDecipheriv(algorithm(), key(), iv);
  return Buffer.concat([decipher.update(Buffer.from(dataPart, 'base64')), decipher.final()]).toString('utf8');
}
