import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import * as chat from './chat.service.js';

export const conversationsRouter = Router();

const inboxQuery = z.object({
  cursor: z.string().regex(/^\d{1,15}_\d{1,19}$/).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const historyQuery = z.object({
  before: idParam.optional(),
  after: idParam.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
const sendBody = z.object({
  body: z.string().min(1).max(4000),
  clientMessageId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
});

conversationsRouter.get('/', async (req, res) => {
  ok(res, await chat.listConversations(req.user.user_id, parse(inboxQuery, req.query)));
});

conversationsRouter.get('/:id/messages', async (req, res) => {
  ok(res, await chat.getMessages(req.user.user_id, parse(idParam, req.params.id), parse(historyQuery, req.query)));
});

conversationsRouter.post('/:id/messages', async (req, res) => {
  const result = await chat.sendMessage(req.user, parse(idParam, req.params.id), parse(sendBody, req.body));
  ok(res, result, result.duplicate ? 200 : 201);
});

conversationsRouter.post('/:id/read', async (req, res) => {
  const { upToMessageId } = parse(z.object({ upToMessageId: idParam }), req.body);
  ok(res, await chat.markRead(req.user.user_id, parse(idParam, req.params.id), upToMessageId));
});

conversationsRouter.put('/:id/mute', async (req, res) => {
  const { muted } = parse(z.object({ muted: z.boolean() }), req.body);
  ok(res, await chat.setMuted(req.user.user_id, parse(idParam, req.params.id), muted));
});

export const icebreakersRouter = Router();

icebreakersRouter.get('/', async (req, res) => {
  const { matchId } = parse(z.object({ matchId: idParam }), req.query);
  ok(res, await chat.icebreakers(req.user.user_id, matchId));
});
