import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { badRequest } from '../../common/errors.js';
import { idParam, parse } from '../../common/validate.js';
import { act, getFeed, likesReceivedCount, likesReceivedList, likesReceivedTeasers, quotaFor, rewindLastPass } from './discovery.service.js';
import { hasFeature } from '../billing/billing.service.js';
import { likeNoteFields } from './likeNotes.js';

export const discoveryRouter = Router();

discoveryRouter.get('/', async (req, res) => {
  const feed = await getFeed(req.user.user_id);
  ok(res, { ...feed, quota: await quotaFor(req.user.user_id) });
});

discoveryRouter.post('/action', async (req, res) => {
  const b = parse(z.object({ targetUserId: idParam, action: z.enum(['like', 'pass', 'super_like']), ...likeNoteFields }), req.body);
  if (b.action === 'pass' && (b.note || b.likedItem)) throw badRequest('VALIDATION_FAILED', 'Notes go with a like');
  ok(res, await act(req.user.user_id, b.targetUserId, b.action, { note: b.note, likedItem: b.likedItem }));
});

/**
 * Free plan: the count, plus anonymous teasers (what was liked, a note's first word); Premium and
 * up: the list with names and full notes (SRS §3.7 entitlement matrix).
 */
discoveryRouter.get('/likes-received', async (req, res) => {
  const canSeeList = await hasFeature(req.user.user_id, 'seeWhoLiked');
  ok(res, {
    count: await likesReceivedCount(req.user.user_id),
    canSeeList,
    items: canSeeList ? await likesReceivedList(req.user.user_id) : undefined,
    teasers: canSeeList ? undefined : await likesReceivedTeasers(req.user.user_id),
  });
});

discoveryRouter.post('/rewind', async (req, res) => {
  ok(res, { profile: await rewindLastPass(req.user.user_id) });
});
