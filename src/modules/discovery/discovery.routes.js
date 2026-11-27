import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { act, getFeed, likesReceivedCount, likesReceivedList, quotaFor, rewindLastPass } from './discovery.service.js';
import { hasFeature } from '../billing/billing.service.js';

export const discoveryRouter = Router();

discoveryRouter.get('/', async (req, res) => {
  const feed = await getFeed(req.user.user_id);
  ok(res, { ...feed, quota: await quotaFor(req.user.user_id) });
});

discoveryRouter.post('/action', async (req, res) => {
  const b = parse(z.object({ targetUserId: idParam, action: z.enum(['like', 'pass', 'super_like']) }), req.body);
  ok(res, await act(req.user.user_id, b.targetUserId, b.action));
});

/** Free plan: count only; Premium and up: the list (SRS §3.7 entitlement matrix). */
discoveryRouter.get('/likes-received', async (req, res) => {
  const canSeeList = await hasFeature(req.user.user_id, 'seeWhoLiked');
  ok(res, { count: await likesReceivedCount(req.user.user_id), canSeeList, items: canSeeList ? await likesReceivedList(req.user.user_id) : undefined });
});

discoveryRouter.post('/rewind', async (req, res) => {
  ok(res, { profile: await rewindLastPass(req.user.user_id) });
});
