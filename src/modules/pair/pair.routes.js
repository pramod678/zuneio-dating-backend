import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { addEvent, calendar, changeEvent, myCalendar, PLACE_MAX, removeEvent, TITLE_MAX } from './calendar.service.js';
import { challenges, startChallenges } from './challenges.service.js';
import { answerGame, game, games, startGame, stopGame } from './games.service.js';
import { GAMES } from './gameQuestions.js';
import { addMemory, CAPTION_MAX, memories, removeMemory } from './memories.service.js';
import { overview, waiting } from './pair.service.js';
import { controlWatching, hereWatching, POSITION_MAX, startWatching, stopWatching, watching } from './watch.service.js';
import { addSong, ARTIST_MAX, findSong, removeSong, songs, TITLE_MAX as SONG_MAX } from './songs.service.js';

/** For two, under /conversations/:id. Only the two members of an open match get past `participantView`. */
export const pairRouter = Router();

const conv = (req) => parse(idParam, req.params.id);
const pageOf = (max, size) => z.object({ cursor: z.string().regex(/^\d{1,19}$/).optional(), limit: z.coerce.number().int().min(1).max(max).default(size) });

pairRouter.get('/:id/us', async (req, res) => ok(res, await overview(req.user, conv(req))));
pairRouter.get('/:id/us/waiting', async (req, res) => ok(res, await waiting(req.user, conv(req))));

const range = z.object({ from: z.coerce.date(), to: z.coerce.date() });
const eventBody = z.object({ title: z.string().trim().min(1).max(TITLE_MAX), place: z.string().max(PLACE_MAX).nullish(), startsAt: z.coerce.date() }).strict();

pairRouter.get('/:id/calendar', async (req, res) => ok(res, await calendar(req.user, conv(req), parse(range, req.query))));
pairRouter.post('/:id/calendar', async (req, res) => ok(res, await addEvent(req.user, conv(req), parse(eventBody, req.body)), 201));
pairRouter.put('/:id/calendar/:eventId', async (req, res) => ok(res, await changeEvent(req.user, conv(req), parse(idParam, req.params.eventId), parse(eventBody, req.body))));
pairRouter.delete('/:id/calendar/:eventId', async (req, res) => ok(res, await removeEvent(req.user, conv(req), parse(idParam, req.params.eventId))));

const memoryBody = z.object({ messageId: idParam, caption: z.string().max(CAPTION_MAX).nullish() }).strict();

pairRouter.get('/:id/memories', async (req, res) => ok(res, await memories(req.user, conv(req), parse(pageOf(50, 20), req.query))));
pairRouter.post('/:id/memories', async (req, res) => {
  const r = await addMemory(req.user, conv(req), parse(memoryBody, req.body));
  ok(res, r, r.duplicate ? 200 : 201);
});
pairRouter.delete('/:id/memories/:memoryId', async (req, res) => ok(res, await removeMemory(req.user, conv(req), parse(idParam, req.params.memoryId))));

const link = z.string().trim().max(1000);
const songBody = z.object({ title: z.string().trim().min(1).max(SONG_MAX), artist: z.string().max(ARTIST_MAX).nullish(), link: link.nullish() }).strict();

pairRouter.get('/:id/songs', async (req, res) => ok(res, await songs(req.user, conv(req), parse(pageOf(100, 30), req.query))));
pairRouter.post('/:id/songs/find', async (req, res) => ok(res, await findSong(req.user, conv(req), parse(z.object({ link: link.min(1) }).strict(), req.body))));
pairRouter.post('/:id/songs', async (req, res) => ok(res, await addSong(req.user, conv(req), parse(songBody, req.body)), 201));
pairRouter.delete('/:id/songs/:songId', async (req, res) => ok(res, await removeSong(req.user, conv(req), parse(idParam, req.params.songId))));

const picks = z.record(z.string().max(40), z.number().int().min(0).max(9));

pairRouter.get('/:id/games', async (req, res) => ok(res, await games(req.user, conv(req), parse(pageOf(50, 20), req.query))));
pairRouter.post('/:id/games', async (req, res) => {
  const r = await startGame(req.user, conv(req), parse(z.object({ game: z.enum(Object.keys(GAMES)) }).strict(), req.body));
  ok(res, r, r.duplicate ? 200 : 201);
});
pairRouter.get('/:id/games/:gameId', async (req, res) => ok(res, await game(req.user, conv(req), parse(idParam, req.params.gameId))));
pairRouter.post('/:id/games/:gameId/answers', async (req, res) => {
  ok(res, await answerGame(req.user, conv(req), parse(idParam, req.params.gameId), parse(z.object({ answers: picks, guesses: picks.optional() }).strict(), req.body)));
});
pairRouter.delete('/:id/games/:gameId', async (req, res) => ok(res, await stopGame(req.user, conv(req), parse(idParam, req.params.gameId))));

pairRouter.get('/:id/challenges', async (req, res) => ok(res, await challenges(req.user, conv(req))));
pairRouter.post('/:id/challenges', async (req, res) => ok(res, await startChallenges(req.user, conv(req)), 201));

const watchControl = z.object({ videoId: z.string().max(20), playing: z.boolean(), position: z.number().min(0).max(POSITION_MAX) }).strict();

pairRouter.get('/:id/watch', async (req, res) => ok(res, await watching(req.user, conv(req))));
pairRouter.post('/:id/watch', async (req, res) => ok(res, { state: await startWatching(req.user, conv(req), parse(z.object({ link: link.min(1) }).strict(), req.body)) }, 201));
pairRouter.post('/:id/watch/control', async (req, res) => ok(res, { state: await controlWatching(req.user, conv(req), parse(watchControl, req.body)) }));
pairRouter.post('/:id/watch/here', async (req, res) => ok(res, await hereWatching(req.user, conv(req), parse(z.object({ here: z.boolean() }).strict(), req.body).here)));
pairRouter.delete('/:id/watch', async (req, res) => ok(res, await stopWatching(req.user, conv(req))));

/** "My dates": everything coming up, with every match. */
export const myCalendarRouter = Router();
myCalendarRouter.get('/', async (req, res) => ok(res, await myCalendar(req.user, parse(z.object({ limit: z.coerce.number().int().min(1).max(200).default(100) }), req.query))));
