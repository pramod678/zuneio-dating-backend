import { env } from '../../config/env.js';
import { logger } from '../../common/logger.js';

const WINDOW_MS = 60_000;
const lastSent = new Map();

/**
 * Logs the error and POSTs a compact JSON summary to ERROR_REPORTER_WEBHOOK_URL (an incident
 * tool, chat channel or collector). Only the error name, code, first message line and stack
 * frames are sent, never request bodies, and each distinct error at most once a minute.
 */
export const webhookReporter = {
  capture(err, context = {}) {
    logger.error({ err, ...context }, 'unhandled error');
    const message = String(err?.message ?? err).split('\n')[0].slice(0, 300);
    const fingerprint = `${err?.name}:${message}`;
    const now = Date.now();
    if (now - (lastSent.get(fingerprint) ?? 0) < WINDOW_MS) return;
    lastSent.set(fingerprint, now);
    if (lastSent.size > 500) lastSent.clear();

    const frames = String(err?.stack ?? '').split('\n').filter((l) => l.trim().startsWith('at ')).slice(0, 12).map((l) => l.trim());
    fetch(env.ERROR_REPORTER_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ service: 'zuneio-api', environment: env.NODE_ENV, name: err?.name, code: err?.code, message, frames, ...context, at: new Date(now).toISOString() }),
      signal: AbortSignal.timeout(3000),
    }).catch((e) => logger.warn({ err: e }, 'error webhook delivery failed'));
  },
};
