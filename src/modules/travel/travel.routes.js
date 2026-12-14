import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { parse } from '../../common/validate.js';
import { endTrip, MAX_DAYS, startTrip, travelView } from './travel.service.js';

/** /me/travel: see and choose a city to visit. */
export const travelRouter = Router();

travelRouter.get('/', async (req, res) => ok(res, await travelView(req.user.user_id)));

travelRouter.put('/', async (req, res) => {
  const body = parse(z.object({ city: z.string().max(80), days: z.number().int().min(1).max(MAX_DAYS) }).strict(), req.body);
  ok(res, await startTrip(req.user.user_id, body));
});

travelRouter.delete('/', async (req, res) => {
  ok(res, { ended: await endTrip(req.user.user_id) });
});
