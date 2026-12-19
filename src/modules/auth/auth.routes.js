import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { notFound } from '../../common/errors.js';
import { authenticate } from '../../middleware/auth.js';
import * as auth from './auth.service.js';

const channel = z.enum(['phone', 'email']);
const device = z
  .object({
    deviceId: z.string().max(128).optional(),
    deviceName: z.string().max(100).optional(),
    platform: z.enum(['android', 'ios', 'web']).optional(),
  })
  .default({});

const otpRequest = z.object({ channel, identifier: z.string().min(3).max(254), deviceId: z.string().max(128).optional() });
const otpVerify = z.object({ channel, identifier: z.string().min(3).max(254), code: z.string().regex(/^\d{6}$/), device });
const registerBody = z.object({
  registrationToken: z.string().min(10),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD'),
  ageConfirmed: z.boolean(),
  termsVersion: z.string(),
  privacyVersion: z.string(),
  device,
});

export const authRouter = Router();

authRouter.post('/otp/request', async (req, res) => {
  const body = parse(otpRequest, req.body);
  ok(res, await auth.requestOtp({ ...body, ip: req.ip }));
});

authRouter.post('/otp/verify', async (req, res) => {
  const body = parse(otpVerify, req.body);
  ok(res, await auth.verifyOtp({ ...body, ip: req.ip }));
});

// Google / Apple: `credential` is the ID token from the native sign-in sheet. Answers like /otp/verify.
const socialBody = z.object({ provider: z.enum(['google', 'apple']), credential: z.string().min(20).max(8192), device });
authRouter.post('/social', async (req, res) => {
  const body = parse(socialBody, req.body);
  ok(res, await auth.socialSignIn({ ...body, ip: req.ip }));
});

authRouter.post('/register', async (req, res) => {
  const body = parse(registerBody, req.body);
  ok(res, await auth.register({ ...body, ip: req.ip, userAgent: req.get('user-agent') }), 201);
});

authRouter.post('/token/refresh', async (req, res) => {
  const { refreshToken, deviceId } = parse(z.object({ refreshToken: z.string().min(10), deviceId: z.string().max(128).optional() }), req.body);
  ok(res, await auth.refresh({ refreshToken, deviceId, ip: req.ip }));
});

authRouter.post('/logout', authenticate, async (req, res) => {
  await auth.revokeSession(req.user.user_id, req.sessionId, 'logout');
  ok(res, { loggedOut: true });
});

// ── Active sessions (FR-AUTH-08) – mounted under /me/sessions
export const sessionsRouter = Router();

sessionsRouter.get('/', async (req, res) => {
  ok(res, await auth.listSessions(req.user.user_id, req.sessionId));
});

sessionsRouter.delete('/:id', async (req, res) => {
  const id = parse(idParam, req.params.id);
  if (!(await auth.revokeSession(req.user.user_id, id, 'remote_sign_out'))) throw notFound();
  ok(res, { revoked: true });
});
