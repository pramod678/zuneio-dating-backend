import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { deleteStory, markSeen, publishStory, replyToStory, startStory, stories, viewersOf } from './stories.service.js';

/** Mounted on /stories: photos for a day, between matches. */
export const storiesRouter = Router();

const storyId = (req) => parse(idParam, req.params.id);

storiesRouter.get('/', async (req, res) => ok(res, await stories(req.user.user_id)));

storiesRouter.post('/', async (req, res) => {
  const body = parse(z.object({ mimeType: z.string().max(64), sizeBytes: z.number().int().positive() }).strict(), req.body);
  ok(res, await startStory(req.user, body), 201);
});

storiesRouter.post('/:id/publish', async (req, res) => {
  const body = parse(z.object({ caption: z.string().max(2000).optional() }).strict(), req.body ?? {});
  const result = await publishStory(req.user, storyId(req), body);
  ok(res, result, result.duplicate ? 200 : 201);
});

storiesRouter.post('/:id/seen', async (req, res) => ok(res, await markSeen(req.user.user_id, storyId(req))));

storiesRouter.get('/:id/views', async (req, res) => ok(res, await viewersOf(req.user.user_id, storyId(req))));

storiesRouter.post('/:id/reply', async (req, res) => {
  const body = parse(z.object({ body: z.string().max(4000), clientMessageId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional() }).strict(), req.body);
  const result = await replyToStory(req.user, storyId(req), body);
  ok(res, result, result.duplicate ? 200 : 201);
});

storiesRouter.delete('/:id', async (req, res) => ok(res, await deleteStory(req.user.user_id, storyId(req))));
