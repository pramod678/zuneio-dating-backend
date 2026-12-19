import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { giftShop, sendGift } from './gifts.service.js';

export const giftsRouter = Router();

giftsRouter.get('/', async (req, res) => {
  ok(res, await giftShop(req.user.user_id));
});

/** Mounted under /conversations. */
export const conversationGiftsRouter = Router();

const giftBody = z.object({ giftId: idParam, note: z.string().max(2000).optional(), clientMessageId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional() }).strict();

conversationGiftsRouter.post('/:id/gifts', async (req, res) => {
  const result = await sendGift(req.user, parse(idParam, req.params.id), parse(giftBody, req.body));
  ok(res, result, result.duplicate ? 200 : 201);
});
