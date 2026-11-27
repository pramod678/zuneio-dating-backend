import express, { Router } from 'express';
import { localStorage } from '../providers/storage/localStorage.js';
import { fail } from '../common/response.js';

/**
 * DEV ONLY: stands in for S3/R2 signed URLs when STORAGE_PROVIDER=local.
 * Mounted only outside production (see app.js).
 */
export const devStorageRouter = Router();

devStorageRouter.put('/upload/:token', express.raw({ type: '*/*', limit: '12mb' }), async (req, res) => {
  let claims;
  try {
    claims = localStorage.verifyToken(req.params.token, 'put');
  } catch {
    return fail(res, 403, 'MEDIA_URL_INVALID', 'Upload link expired');
  }
  if (req.get('content-type') !== claims.m) return fail(res, 400, 'MEDIA_TYPE_MISMATCH', 'Content type does not match');
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return fail(res, 400, 'MEDIA_EMPTY', 'Empty upload');
  if (req.body.length > claims.s) return fail(res, 413, 'MEDIA_TOO_LARGE', 'File is larger than declared');
  await localStorage.write(claims.k, req.body);
  res.status(200).end();
});

devStorageRouter.get('/file/:token', async (req, res) => {
  let claims;
  try {
    claims = localStorage.verifyToken(req.params.token, 'get');
  } catch {
    return res.status(403).end();
  }
  try {
    const buf = await localStorage.read(claims.k);
    res.set('Content-Type', claims.ct ?? 'image/jpeg');
    if (claims.fn) res.set('Content-Disposition', `attachment; filename="${String(claims.fn).replace(/[^\w.-]/g, '_')}"`);
    res.set('Cache-Control', claims.fn ? 'private, no-store' : 'private, max-age=3600');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.send(buf);
  } catch {
    res.status(404).end();
  }
});
