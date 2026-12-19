import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { requireActiveMember } from '../../middleware/auth.js';
import { privacyOverview, savePrivacy } from './privacy.service.js';
import { endOtherSessions, securityOverview } from './security.service.js';
import { recordVisit, visitors } from './visits.service.js';

/** The privacy and security pages. Reachable for every signed-in member, also a suspended one. */
export const privacyRouter = Router();

privacyRouter.get('/me/privacy', async (req, res) => ok(res, await privacyOverview(req.user)));

privacyRouter.put('/me/privacy', async (req, res) => {
  const changes = parse(
    z
      .object({ blurPhotos: z.boolean().optional(), blurChatPhotos: z.boolean().optional(), shareVisits: z.boolean().optional() })
      .strict()
      .refine((b) => Object.values(b).some((v) => v !== undefined), 'Nothing to change'),
    req.body,
  );
  ok(res, { choices: await savePrivacy(req.user, changes) });
});

privacyRouter.get('/me/security', async (req, res) => ok(res, await securityOverview(req.user, req.sessionId)));

privacyRouter.post('/me/security/sign-out-others', async (req, res) => ok(res, await endOtherSessions(req.user, req.sessionId)));

// ── Profile visitors
privacyRouter.get('/me/visitors', requireActiveMember, async (req, res) => {
  const q = parse(z.object({ offset: z.coerce.number().int().min(0).max(5000).default(0) }), req.query);
  ok(res, await visitors(req.user.user_id, q));
});

/** The app opened someone's full profile. The answer never says whether it was counted. */
privacyRouter.post('/users/:id/visit', requireActiveMember, async (req, res) => {
  await recordVisit(req.user, parse(idParam, req.params.id));
  ok(res, { received: true });
});
