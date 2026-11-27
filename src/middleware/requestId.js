import crypto from 'node:crypto';

/** Request IDs are returned to clients for support and tracing (SRS §10). */
export function requestId(req, res, next) {
  const incoming = req.get('x-request-id');
  const id = incoming && /^[\w-]{8,64}$/.test(incoming) ? incoming : crypto.randomUUID();
  res.locals.requestId = id;
  res.set('x-request-id', id);
  next();
}
