import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import * as chat from './chat.service.js';
import { findGifs } from './chat.media.js';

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
  body: z.string().max(4000).optional(),
  clientMessageId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  attachmentId: idParam.optional(),
  gifId: z.string().regex(/^[A-Za-z0-9]{1,64}$/).optional(),
  replyToId: idParam.optional(),
});
const attachmentBody = z.object({
  kind: z.enum(['photo', 'voice']),
  mimeType: z.string().max(64),
  sizeBytes: z.number().int().positive(),
  durationMs: z.number().int().positive().optional(),
  waveform: z.array(z.number().min(0).max(100)).max(64).optional(),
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

conversationsRouter.post('/:id/attachments', async (req, res) => {
  ok(res, await chat.startAttachment(req.user, parse(idParam, req.params.id), parse(attachmentBody, req.body)), 201);
});

conversationsRouter.put('/:id/messages/:messageId/reaction', async (req, res) => {
  const { emoji } = parse(z.object({ emoji: z.enum(chat.REACTIONS).nullable() }), req.body);
  ok(res, await chat.react(req.user.user_id, parse(idParam, req.params.id), parse(idParam, req.params.messageId), emoji));
});

conversationsRouter.post('/:id/read', async (req, res) => {
  const { upToMessageId } = parse(z.object({ upToMessageId: idParam }), req.body);
  ok(res, await chat.markRead(req.user.user_id, parse(idParam, req.params.id), upToMessageId));
});

conversationsRouter.put('/:id/mute', async (req, res) => {
  const { muted } = parse(z.object({ muted: z.boolean() }), req.body);
  ok(res, await chat.setMuted(req.user.user_id, parse(idParam, req.params.id), muted));
});

/** GIF picker (GIPHY through the API, so the key stays on the server). Empty q = trending. */
export const gifsRouter = Router();

gifsRouter.get('/', async (req, res) => {
  const query = parse(z.object({ q: z.string().trim().max(50).optional(), offset: z.coerce.number().int().min(0).max(500).default(0) }), req.query);
  ok(res, { ...(await findGifs(req.user.user_id, query)), attribution: 'Powered by GIPHY' });
});

export const icebreakersRouter = Router();

icebreakersRouter.get('/', async (req, res) => {
  const { matchId } = parse(z.object({ matchId: idParam }), req.query);
  ok(res, await chat.icebreakers(req.user.user_id, matchId));
});
