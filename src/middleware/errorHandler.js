import { Prisma } from '@prisma/client';
import { AppError } from '../common/errors.js';
import { fail } from '../common/response.js';
import { errorReporter } from '../providers/index.js';

export function notFoundHandler(req, res) {
  fail(res, 404, 'NOT_FOUND', 'Not found');
}

export function errorHandler(err, req, res, next) {
  if (err instanceof AppError) {
    if (err.status === 429 && err.details?.retryAfterSeconds) res.set('Retry-After', String(err.details.retryAfterSeconds));
    return fail(res, err.status, err.code, err.message, err.details);
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    return fail(res, 409, 'CONFLICT', 'This record already exists');
  }
  if (err?.type === 'entity.parse.failed') return fail(res, 400, 'BAD_JSON', 'Request body is not valid JSON');
  if (err?.type === 'entity.too.large') return fail(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');

  errorReporter.capture(err, { requestId: res.locals.requestId, method: req.method, route: req.route ? `${req.baseUrl}${req.route.path}` : req.baseUrl });
  return fail(res, 500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.');
}
