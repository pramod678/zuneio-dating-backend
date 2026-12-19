import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { requireActiveMember } from '../../middleware/auth.js';
import * as calls from './calls.service.js';

/**
 * Voice and video calls (FR-MSG-15). Placing and answering a call needs an active, unrestricted
 * account; hanging up and declining always work, so nobody is ever stuck on a call.
 */
export const callsRouter = Router();

const startBody = z.object({ conversationId: idParam, media: z.enum(['audio', 'video']) });
const endBody = z.object({ reason: z.enum(['hangup', 'failed']).default('hangup') });
const sdp = z.string().min(1).max(30_000);
/** What two phones send each other to connect, in a call or a group's voice room. */
const candidate = z.object({
  candidate: z.string().min(1).max(1000),
  sdpMid: z.string().max(64).nullish(),
  sdpMLineIndex: z.number().int().min(0).max(64).nullish(),
});
export const connectSignals = [
  z.object({ type: z.literal('offer'), sdp }),
  z.object({ type: z.literal('answer'), sdp }),
  z.object({ type: z.literal('candidates'), candidates: z.array(candidate).min(1).max(30) }),
];
const signalBody = z.discriminatedUnion('type', [
  ...connectSignals,
  z.object({ type: z.literal('state'), micOn: z.boolean(), cameraOn: z.boolean() }),
]);

const callId = (req) => parse(idParam, req.params.id);

callsRouter.get('/config', async (req, res) => {
  ok(res, await calls.callConfig(req.user.user_id));
});

callsRouter.get('/active', async (req, res) => {
  ok(res, { call: await calls.activeCall(req.user, req.sessionId) });
});

callsRouter.post('/', requireActiveMember, async (req, res) => {
  ok(res, await calls.startCall(req.user, req.sessionId, parse(startBody, req.body)), 201);
});

callsRouter.get('/:id', async (req, res) => {
  ok(res, await calls.getCall(req.user, req.sessionId, callId(req)));
});

callsRouter.post('/:id/accept', requireActiveMember, async (req, res) => {
  ok(res, await calls.acceptCall(req.user, req.sessionId, callId(req)));
});

callsRouter.post('/:id/decline', async (req, res) => {
  ok(res, await calls.declineCall(req.user, req.sessionId, callId(req)));
});

callsRouter.post('/:id/end', async (req, res) => {
  ok(res, await calls.endCall(req.user, req.sessionId, callId(req), parse(endBody, req.body ?? {})));
});

callsRouter.post('/:id/signal', async (req, res) => {
  ok(res, await calls.relaySignal(req.user, req.sessionId, callId(req), parse(signalBody, req.body)));
});

callsRouter.post('/:id/heartbeat', async (req, res) => {
  ok(res, await calls.heartbeat(req.user, req.sessionId, callId(req)));
});
