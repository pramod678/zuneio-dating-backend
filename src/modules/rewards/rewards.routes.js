import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { parse } from '../../common/validate.js';
import { collect, redeem, rewardsView } from './rewards.service.js';

/** /me/rewards: points, days in a row, badges, and what points buy. */
export const rewardsRouter = Router();

const offset = z.coerce.number().int().min(-840).max(840);

rewardsRouter.get('/', async (req, res) => {
  const { utcOffsetMinutes } = parse(z.object({ utcOffsetMinutes: offset }), req.query);
  ok(res, await rewardsView(req.user.user_id, utcOffsetMinutes));
});

rewardsRouter.post('/collect', async (req, res) => {
  const { utcOffsetMinutes } = parse(z.object({ utcOffsetMinutes: offset }), req.body);
  ok(res, await collect(req.user.user_id, utcOffsetMinutes));
});

rewardsRouter.post('/redeem', async (req, res) => {
  const body = parse(z.object({ item: z.enum(['super_like', 'boost']), seen: z.number().int(), utcOffsetMinutes: offset }), req.body);
  await redeem(req.user.user_id, body);
  ok(res, await rewardsView(req.user.user_id, body.utcOffsetMinutes));
});
