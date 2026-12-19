import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { getSettings } from '../../common/settings.js';
import { idParam, parse } from '../../common/validate.js';
import * as chat from './chat.service.js';
import { findGifs } from './chat.media.js';
import { gifProvider } from '../../providers/index.js';
import * as actions from './chat.actions.js';
import { DATE_ACTIVITIES } from './chat.dates.js';
import { setPresence } from './presence.js';
import { startVideo, sendVideo } from './chat.video.js';
import { cancelScheduled, listScheduled, scheduleMessage } from './scheduledMessages.service.js';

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

/** Starred messages, all chats or one (`conversationId`). */
conversationsRouter.get('/starred', async (req, res) => {
  const q = parse(z.object({ conversationId: idParam.optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }), req.query);
  ok(res, await actions.listStarred(req.user.user_id, q));
});

conversationsRouter.post('/:id/messages/:messageId/forward', async (req, res) => {
  const { conversationIds } = parse(z.object({ conversationIds: z.array(idParam).min(1).max(20) }), req.body);
  ok(res, await actions.forwardMessage(req.user, parse(idParam, req.params.id), parse(idParam, req.params.messageId), conversationIds));
});

/** `?for=me` (default) or `?for=everyone`. */
conversationsRouter.delete('/:id/messages/:messageId', async (req, res) => {
  const scope = parse(z.enum(['me', 'everyone']).default('me'), req.query.for);
  ok(res, await actions.deleteMessage(req.user.user_id, parse(idParam, req.params.id), parse(idParam, req.params.messageId), scope));
});

conversationsRouter.put('/:id/messages/:messageId/star', async (req, res) => {
  const { starred } = parse(z.object({ starred: z.boolean() }), req.body);
  ok(res, await actions.setStarred(req.user.user_id, parse(idParam, req.params.id), parse(idParam, req.params.messageId), starred));
});

conversationsRouter.get('/:id/messages', async (req, res) => {
  ok(res, await chat.getMessages(req.user.user_id, parse(idParam, req.params.id), parse(historyQuery, req.query)));
});

conversationsRouter.post('/:id/messages', async (req, res) => {
  const result = await chat.sendMessage(req.user, parse(idParam, req.params.id), parse(sendBody, req.body));
  ok(res, result, result.duplicate ? 200 : 201);
});

/** Send later: texts waiting in this chat (and any that couldn't be sent), and cancelling one returns its text. */
conversationsRouter.get('/:id/scheduled', async (req, res) => {
  ok(res, await listScheduled(req.user.user_id, parse(idParam, req.params.id)));
});

conversationsRouter.post('/:id/scheduled', async (req, res) => {
  const body = parse(z.object({ body: z.string().max(80_000), sendAt: z.coerce.date() }).strict(), req.body);
  ok(res, await scheduleMessage(req.user, parse(idParam, req.params.id), body), 201);
});

conversationsRouter.delete('/:id/scheduled/:scheduledId', async (req, res) => {
  ok(res, await cancelScheduled(req.user.user_id, parse(idParam, req.params.id), parse(idParam, req.params.scheduledId)));
});

conversationsRouter.post('/:id/attachments', async (req, res) => {
  ok(res, await chat.startAttachment(req.user, parse(idParam, req.params.id), parse(attachmentBody, req.body)), 201);
});

/** Video messages: an upload link first, then send what was uploaded. */
conversationsRouter.post('/:id/videos', async (req, res) => {
  const body = parse(z.object({ mimeType: z.string().max(64), sizeBytes: z.number().int().positive(), durationMs: z.number().int().positive(), mirrored: z.boolean().optional() }).strict(), req.body);
  ok(res, await startVideo(req.user, parse(idParam, req.params.id), body), 201);
});

conversationsRouter.post('/:id/videos/:videoId/send', async (req, res) => {
  const body = parse(sendBody.pick({ clientMessageId: true, replyToId: true }).strict(), req.body ?? {});
  const result = await sendVideo(req.user, parse(idParam, req.params.id), parse(idParam, req.params.videoId), body);
  ok(res, result, result.duplicate ? 200 : 201);
});

conversationsRouter.put('/:id/messages/:messageId/reaction', async (req, res) => {
  const { emoji } = parse(z.object({ emoji: z.enum(chat.REACTIONS).nullable() }), req.body);
  ok(res, await chat.react(req.user.user_id, parse(idParam, req.params.id), parse(idParam, req.params.messageId), emoji));
});

conversationsRouter.post('/:id/read', async (req, res) => {
  const { upToMessageId } = parse(z.object({ upToMessageId: idParam }), req.body);
  ok(res, await chat.markRead(req.user.user_id, parse(idParam, req.params.id), upToMessageId));
});

/** "Typing…" signal, sent by the app every few seconds while typing. */
conversationsRouter.post('/:id/typing', async (req, res) => {
  ok(res, await chat.signalTyping(req.user.user_id, parse(idParam, req.params.id)));
});

/** "Plan a date": a proposal card in the chat; `replacesPlanId` suggests another time for theirs. */
const dateBody = (s) => z.object({
  activity: z.enum(DATE_ACTIVITIES),
  startsAt: z.coerce.date(),
  place: z.string().max(s['messages.date_place_max']).optional(),
  note: z.string().max(s['messages.date_note_max']).optional(),
  clientMessageId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  replacesPlanId: idParam.optional(),
});

conversationsRouter.post('/:id/dates', async (req, res) => {
  const result = await chat.proposeDate(req.user, parse(idParam, req.params.id), parse(dateBody(await getSettings()), req.body));
  ok(res, result, result.duplicate ? 200 : 201);
});

conversationsRouter.post('/:id/dates/:planId/respond', async (req, res) => {
  const { response } = parse(z.object({ response: z.enum(['accept', 'decline']) }), req.body);
  ok(res, await chat.respondToDate(req.user.user_id, parse(idParam, req.params.id), parse(idParam, req.params.planId), response));
});

conversationsRouter.post('/:id/dates/:planId/cancel', async (req, res) => {
  ok(res, await chat.cancelDate(req.user.user_id, parse(idParam, req.params.id), parse(idParam, req.params.planId)));
});

conversationsRouter.put('/:id/mute', async (req, res) => {
  const { muted } = parse(z.object({ muted: z.boolean() }), req.body);
  ok(res, await chat.setMuted(req.user.user_id, parse(idParam, req.params.id), muted));
});

/** GIF picker (GIPHY through the API, or the built-in set without a key). Empty q = trending. */
export const gifsRouter = Router();

gifsRouter.get('/', async (req, res) => {
  const s = await getSettings();
  const query = parse(z.object({ q: z.string().trim().max(s['messages.gif_query_max']).optional(), offset: z.coerce.number().int().min(0).max(500).default(0) }), req.query);
  ok(res, { ...(await findGifs(req.user.user_id, query)), attribution: gifProvider.attribution });
});

export const icebreakersRouter = Router();

icebreakersRouter.get('/', async (req, res) => {
  const { matchId } = parse(z.object({ matchId: idParam }), req.query);
  ok(res, await chat.icebreakers(req.user.user_id, matchId));
});

/** "Active now": a heartbeat about once a minute while the app is open; `active: false` when it goes to the background. */
export const presenceRouter = Router();

presenceRouter.put('/', async (req, res) => {
  const { active } = parse(z.object({ active: z.boolean() }), req.body);
  ok(res, await setPresence(req.user.user_id, active));
});
