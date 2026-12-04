import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { memberStatus, POSES, startVerification, submitSelfie } from './verification.service.js';

/** Member photo verification (FR-PROF-09), mounted under /me/verification. */
export const verificationRouter = Router();

verificationRouter.get('/', async (req, res) => {
  ok(res, { ...(await memberStatus(req.user)), poses: POSES.map(({ code, label }) => ({ code, label })) });
});

verificationRouter.post('/', async (req, res) => {
  const body = parse(z.object({ mimeType: z.string(), sizeBytes: z.number().int().positive(), method: z.enum(['photo_pose', 'face_scan']).default('photo_pose') }), req.body);
  ok(res, await startVerification(req.user, body, req), 201);
});

verificationRouter.post('/:id/submit', async (req, res) => {
  ok(res, await submitSelfie(req.user, parse(idParam, req.params.id), req));
});
