import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { cursorQuery, idParam, parse } from '../../common/validate.js';
import { clubDetail, clubs, joinClub, leaveClub, muteClub } from './clubs.service.js';
import { eventCities, eventDetail, events, goToEvent, leaveEvent, myEvents, suggestEvent, withdrawSuggestion } from './events.service.js';
import { addComment, clubPosts, comments, createPost, deleteComment, deletePost, feed, likePost, postDetail, publishPost } from './posts.service.js';

const idOf = (req) => parse(idParam, req.params.id);
const clientId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional();
/** A length no setting allows is refused before anything reads it. */
const words = z.string().max(20_000);

/** Mounted on /clubs. */
export const clubsRouter = Router();

clubsRouter.get('/', async (req, res) => ok(res, await clubs(req.user.user_id)));
clubsRouter.get('/feed', async (req, res) => ok(res, await feed(req.user.user_id, parse(cursorQuery, req.query))));
clubsRouter.get('/:id', async (req, res) => ok(res, await clubDetail(req.user.user_id, idOf(req))));
clubsRouter.post('/:id/join', async (req, res) => ok(res, await joinClub(req.user, idOf(req))));
clubsRouter.post('/:id/leave', async (req, res) => {
  const body = parse(z.object({ deletePosts: z.boolean().optional() }).strict(), req.body ?? {});
  ok(res, await leaveClub(req.user.user_id, idOf(req), body));
});
clubsRouter.put('/:id/muted', async (req, res) => {
  const { muted } = parse(z.object({ muted: z.boolean() }).strict(), req.body);
  ok(res, await muteClub(req.user.user_id, idOf(req), muted));
});
clubsRouter.get('/:id/posts', async (req, res) => ok(res, await clubPosts(req.user.user_id, idOf(req), parse(cursorQuery, req.query))));
clubsRouter.post('/:id/posts', async (req, res) => {
  const body = parse(z.object({ body: words.optional(), photo: z.object({ mimeType: z.string().max(64), sizeBytes: z.number().int().positive() }).strict().optional(), clientId }).strict(), req.body);
  const result = await createPost(req.user, idOf(req), body);
  ok(res, result, result.duplicate ? 200 : 201);
});

/** Mounted on /club-posts. */
export const clubPostsRouter = Router();

clubPostsRouter.get('/:id', async (req, res) => ok(res, await postDetail(req.user.user_id, idOf(req))));
clubPostsRouter.post('/:id/publish', async (req, res) => {
  const result = await publishPost(req.user, idOf(req));
  ok(res, result, result.duplicate ? 200 : 201);
});
clubPostsRouter.delete('/:id', async (req, res) => ok(res, await deletePost(req.user.user_id, idOf(req))));
clubPostsRouter.post('/:id/like', async (req, res) => ok(res, await likePost(req.user.user_id, idOf(req), true)));
clubPostsRouter.delete('/:id/like', async (req, res) => ok(res, await likePost(req.user.user_id, idOf(req), false)));
clubPostsRouter.get('/:id/comments', async (req, res) => ok(res, await comments(req.user.user_id, idOf(req), parse(cursorQuery, req.query))));
clubPostsRouter.post('/:id/comments', async (req, res) => {
  const result = await addComment(req.user, idOf(req), parse(z.object({ body: words, clientId }).strict(), req.body));
  ok(res, result, result.duplicate ? 200 : 201);
});
clubPostsRouter.delete('/comments/:id', async (req, res) => ok(res, await deleteComment(req.user.user_id, idOf(req))));

/** Mounted on /events. */
export const eventsRouter = Router();

const eventsQuery = cursorQuery.extend({ city: z.union([z.literal('all'), z.string().regex(/^\d{1,19}$/)]).optional() });
eventsRouter.get('/', async (req, res) => ok(res, await events(req.user.user_id, parse(eventsQuery, req.query))));
eventsRouter.get('/mine', async (req, res) => ok(res, await myEvents(req.user.user_id)));
eventsRouter.get('/cities', async (req, res) => ok(res, await eventCities(req.user.user_id)));
eventsRouter.post('/suggestions', async (req, res) => {
  const body = parse(
    z.object({ title: z.string().max(80), about: z.string().max(1000), cityId: idParam, place: z.string().max(200), startsAt: z.coerce.date(), clubId: idParam.optional() }).strict(),
    req.body,
  );
  ok(res, await suggestEvent(req.user, body), 201);
});
eventsRouter.delete('/suggestions/:id', async (req, res) => ok(res, await withdrawSuggestion(req.user.user_id, idOf(req))));
eventsRouter.get('/:id', async (req, res) => ok(res, await eventDetail(req.user.user_id, idOf(req))));
eventsRouter.post('/:id/going', async (req, res) => ok(res, await goToEvent(req.user, idOf(req))));
eventsRouter.delete('/:id/going', async (req, res) => ok(res, await leaveEvent(req.user.user_id, idOf(req))));
