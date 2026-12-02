import fs from 'node:fs/promises';
import path from 'node:path';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';

/**
 * DEV ONLY: stores objects on the local disk and issues signed URLs served by
 * src/routes/devStorage.routes.js. Mirrors the S3 signed-URL flow (SRS §5.3).
 */
// Set whenever STORAGE_PROVIDER=local (env.js); unset and unused with other providers.
const root = path.resolve(env.LOCAL_STORAGE_DIR ?? '.');

function safePath(key) {
  const full = path.resolve(root, key);
  if (!full.startsWith(root + path.sep)) throw new Error('Invalid storage key');
  return full;
}

export const localStorage = {
  async createUploadUrl({ key, mimeType, maxBytes, ttlSeconds = 600 }) {
    const token = jwt.sign({ k: key, m: mimeType, s: maxBytes, op: 'put' }, env.MEDIA_URL_SECRET, { expiresIn: ttlSeconds });
    return { url: `${env.PUBLIC_BASE_URL}/dev-storage/upload/${token}`, method: 'PUT', headers: { 'Content-Type': mimeType } };
  },

  /** `contentType` and `fileName` (download as attachment) default to an inline JPEG. */
  createDownloadUrl(key, ttlSeconds = 3600, { contentType, fileName } = {}) {
    const token = jwt.sign({ k: key, op: 'get', ...(contentType ? { ct: contentType } : {}), ...(fileName ? { fn: fileName } : {}) }, env.MEDIA_URL_SECRET, {
      expiresIn: ttlSeconds,
    });
    return `${env.PUBLIC_BASE_URL}/dev-storage/file/${token}`;
  },

  /** The local store has no public domain. */
  createPublicUrl(key) {
    return this.createDownloadUrl(key);
  },

  verifyToken(token, op) {
    const claims = jwt.verify(token, env.MEDIA_URL_SECRET);
    if (claims.op !== op) throw new Error('Wrong token operation');
    return claims;
  },

  async write(key, buffer) {
    const full = safePath(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, buffer);
  },

  async read(key) {
    return fs.readFile(safePath(key));
  },

  async remove(key) {
    await fs.rm(safePath(key), { force: true });
  },
};
