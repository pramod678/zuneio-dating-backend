import pino from 'pino';
import { env } from '../config/env.js';

// Never log OTPs, tokens, passwords or message bodies (SRS §6.2).
export const logger = pino({
  level: env.NODE_ENV === 'test' ? env.TEST_LOG_LEVEL : env.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      '*.code',
      '*.otp',
      '*.password',
      '*.refreshToken',
      '*.accessToken',
    ],
    censor: '[redacted]',
  },
});
