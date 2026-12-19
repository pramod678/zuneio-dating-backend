import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { offerDetail, offers, useOffer } from './offers.service.js';

export const OFFER_KINDS = ['date', 'gift', 'other'];

/** Mounted on /offers. */
export const offersRouter = Router();
const idOf = (req) => parse(idParam, req.params.id);

offersRouter.get('/', async (req, res) => ok(res, await offers(req.user.user_id, parse(z.object({ kind: z.enum(OFFER_KINDS).optional() }), req.query))));
offersRouter.get('/:id', async (req, res) => ok(res, await offerDetail(req.user.user_id, idOf(req))));
offersRouter.post('/:id/use', async (req, res) => ok(res, await useOffer(req.user.user_id, idOf(req))));
