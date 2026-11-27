/**
 * Application error with a stable, machine-readable code (SRS §7.3).
 * Codes are documented in docs/API-CONTRACT.md.
 */
export class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (code, message, details) => new AppError(400, code, message, details);
export const unauthorized = (code = 'AUTH_UNAUTHORIZED', message = 'Authentication required') =>
  new AppError(401, code, message);
export const forbidden = (code = 'FORBIDDEN', message = 'You do not have permission to do this') =>
  new AppError(403, code, message);
// Blocked, hidden and missing resources all return the same response (SRS §7.3).
export const notFound = (code = 'NOT_FOUND', message = 'Not found') => new AppError(404, code, message);
export const conflict = (code, message) => new AppError(409, code, message);
export const tooMany = (code, message, retryAfterSeconds) =>
  new AppError(429, code, message, retryAfterSeconds ? { retryAfterSeconds } : undefined);
