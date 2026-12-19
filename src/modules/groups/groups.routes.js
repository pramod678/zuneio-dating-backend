import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { getSettings } from '../../common/settings.js';
import { cursorQuery, idParam, parse } from '../../common/validate.js';
import { addFriend, makeFriendCode, myFriends, removeFriend } from './friends.service.js';
import { listMessages, readGroup, sendGroupMessage, unsendGroupMessage } from './groupMessages.service.js';
import { answerPlan, callOffPlan, GROUP_ACTIVITIES, proposePlan } from './groupPlans.service.js';
import { connectSignals } from '../calls/calls.routes.js';
import { hereVoice, joinVoice, leaveVoice, signalVoice, voiceRoom } from './voice.service.js';
import { answerInvite, groupDetail, inviteMore, leaveGroup, muteGroup, myGroups, removeMember, startCircle, startDoubleDate } from './groups.service.js';

/** Mounted on /me/friends: friends on Zuneio, added with a code they give each other. */
export const friendsRouter = Router();

friendsRouter.get('/', async (req, res) => ok(res, await myFriends(req.user.user_id)));

friendsRouter.post('/code', async (req, res) => ok(res, await makeFriendCode(req.user.user_id), 201));

friendsRouter.post('/', async (req, res) => {
  const { code } = parse(z.object({ code: z.string().trim().min(1).max(40) }).strict(), req.body);
  ok(res, await addFriend(req.user, code), 201);
});

friendsRouter.delete('/:id', async (req, res) => {
  await removeFriend(req.user.user_id, parse(idParam, req.params.id));
  ok(res, { removed: true });
});

/** Mounted on /groups: circles and double dates. */
export const groupsRouter = Router();

const people = z.array(idParam).min(1).max(50);
const groupId = (req) => parse(idParam, req.params.id);
const detail = async (req, res, status) => ok(res, await groupDetail(req.user.user_id, groupId(req)), status);

groupsRouter.get('/', async (req, res) => ok(res, await myGroups(req.user.user_id)));

groupsRouter.post('/circles', async (req, res) => {
  const body = parse(z.object({ name: z.string().max(200), userIds: people }).strict(), req.body);
  ok(res, await startCircle(req.user, body), 201);
});

groupsRouter.post('/double-dates', async (req, res) => {
  const body = parse(z.object({ friendId: idParam, matchUserId: idParam }).strict(), req.body);
  ok(res, await startDoubleDate(req.user, body), 201);
});

groupsRouter.get('/:id', (req, res) => detail(req, res));

groupsRouter.post('/:id/answer', async (req, res) => {
  const body = parse(z.object({ accept: z.boolean(), withUserId: idParam.optional() }).strict(), req.body);
  ok(res, await answerInvite(req.user, groupId(req), body));
});

groupsRouter.post('/:id/members', async (req, res) => {
  const { userIds } = parse(z.object({ userIds: people }).strict(), req.body);
  await inviteMore(req.user, groupId(req), userIds);
  await detail(req, res, 201);
});

groupsRouter.delete('/:id/members/:userId', async (req, res) => {
  await removeMember(req.user.user_id, groupId(req), parse(idParam, req.params.userId));
  await detail(req, res);
});

groupsRouter.post('/:id/leave', async (req, res) => ok(res, await leaveGroup(req.user.user_id, groupId(req))));

groupsRouter.put('/:id/mute', async (req, res) => {
  const { muted } = parse(z.object({ muted: z.boolean() }).strict(), req.body);
  await muteGroup(req.user.user_id, groupId(req), muted);
  ok(res, { muted });
});

groupsRouter.get('/:id/messages', async (req, res) => ok(res, await listMessages(req.user.user_id, groupId(req), parse(cursorQuery, req.query))));

groupsRouter.post('/:id/messages', async (req, res) => {
  const body = parse(z.object({ body: z.string().max(20_000), clientMessageId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional() }).strict(), req.body);
  const r = await sendGroupMessage(req.user, groupId(req), body);
  ok(res, r, r.duplicate ? 200 : 201);
});

groupsRouter.post('/:id/messages/:messageId/unsend', async (req, res) => {
  await unsendGroupMessage(req.user.user_id, groupId(req), parse(idParam, req.params.messageId));
  ok(res, { unsent: true });
});

groupsRouter.post('/:id/read', async (req, res) => {
  const { upToMessageId } = parse(z.object({ upToMessageId: idParam }).strict(), req.body);
  await readGroup(req.user.user_id, groupId(req), upToMessageId);
  ok(res, { read: true });
});

groupsRouter.post('/:id/plans', async (req, res) => {
  const s = await getSettings();
  const body = parse(z.object({ activity: z.enum(GROUP_ACTIVITIES), startsAt: z.coerce.date(), place: z.string().max(2000).nullish(), note: z.string().max(4000).nullish() }).strict(), req.body);
  await proposePlan(req.user, groupId(req), body, { place: s['messages.date_place_max'], note: s['messages.date_note_max'] });
  await detail(req, res, 201);
});

groupsRouter.put('/:id/plans/:planId/answer', async (req, res) => {
  const { coming } = parse(z.object({ coming: z.boolean() }).strict(), req.body);
  await answerPlan(req.user.user_id, groupId(req), parse(idParam, req.params.planId), coming);
  await detail(req, res);
});

groupsRouter.delete('/:id/plans/:planId', async (req, res) => {
  await callOffPlan(req.user.user_id, groupId(req), parse(idParam, req.params.planId));
  await detail(req, res);
});

// ─────────────────────────────────────────────── The voice room

const voice = (part, schema, run, status) =>
  groupsRouter.post(`/:id/voice${part}`, async (req, res) => ok(res, await run(req.user, req.sessionId, groupId(req), parse(schema, req.body ?? {})), status));
const toOne = { to: idParam, key: z.string().min(1).max(40), n: z.number().int().min(0).max(1_000_000) };

groupsRouter.get('/:id/voice', async (req, res) => ok(res, await voiceRoom(req.user, groupId(req))));
voice('', z.object({ mic: z.boolean().optional() }).strict(), joinVoice, 201);
voice('/here', z.object({ mic: z.boolean() }).strict(), hereVoice);
voice('/leave', z.object({}).strict(), leaveVoice);
voice('/signal', z.discriminatedUnion('type', connectSignals.map((s) => s.extend(toOne).strict())), signalVoice);
