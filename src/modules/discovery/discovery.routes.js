import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { badRequest } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { idParam, parse } from '../../common/validate.js';
import { act, getFeed, likesReceivedCount, likesReceivedList, likesReceivedTeasers, quotaFor, rewindLastPass } from './discovery.service.js';
import { hasFeature } from '../billing/billing.service.js';
import { decideMystery, mysteryFor, reportMystery } from './mystery.service.js';
import { mySpotlight, spotlightRow, startSpotlight } from './spotlight.service.js';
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

/** The labelled row of profiles in the Spotlight now. */
discoveryRouter.get('/spotlight', async (req, res) => {
  ok(res, await spotlightRow(req.user.user_id));
});

/** The member's own: credits, how long it lasts, and the one running. */
discoveryRouter.get('/spotlight/mine', async (req, res) => {
  ok(res, await mySpotlight(req.user.user_id));
});

discoveryRouter.post('/spotlight', async (req, res) => {
  ok(res, await startSpotlight(req.user, req), 201);
});

/** Mystery Match: today's introduction, without name or photo, and the member's answer to it. */
discoveryRouter.get('/mystery', async (req, res) => ok(res, await mysteryFor(req.user.user_id)));

discoveryRouter.post('/mystery/:id', async (req, res) => {
  const { choice } = parse(z.object({ choice: z.enum(['yes', 'no']) }).strict(), req.body);
  ok(res, await decideMystery(req.user.user_id, parse(idParam, req.params.id), choice));
});

discoveryRouter.post('/mystery/:id/report', async (req, res) => {
  const s = await getSettings();
  const body = parse(z.object({ reasonCode: z.string().max(64), details: z.string().trim().max(s['reports.details_max']).optional() }), req.body);
  const key = req.get('idempotency-key');
  ok(res, await reportMystery(req.user.user_id, parse(idParam, req.params.id), body, key && /^[\w-]{8,64}$/.test(key) ? key : undefined), 201);
});

discoveryRouter.post('/rewind', async (req, res) => {
  ok(res, { profile: await rewindLastPass(req.user.user_id) });
});
