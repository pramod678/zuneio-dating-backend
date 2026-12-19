import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { pageOf } from '../../common/validate.js';
import { isBlockedEitherWay } from '../discovery/discovery.service.js';
import { participantView } from '../chat/chat.service.js';
import { changed, open, pairToAddTo, seal, tell } from './pair.common.js';
import { GAMES, questionOf } from './gameQuestions.js';

/**
 * Question games for two, played whenever each has a minute. What someone answered is shown to the other only
 * once both have answered, so nobody copies and nobody is left guessing why.
 */
/** In its own columns because two members can answer at the same moment. */
const columnOf = (conv, userId) => (conv.match.user_low_id === userId ? 'low_answers_enc' : 'high_answers_enc');
const THEIRS = { low_answers_enc: 'high_answers_enc', high_answers_enc: 'low_answers_enc' };
/** Not asked again while there are others left. */
const REMEMBER_GAMES = 8;

function gameView(row, conv, meId) {
  const game = GAMES[row.game_key];
  const column = columnOf(conv, meId);
  const mine = open(row.conversation_id, 'game', row[column]);
  const finished = row.finished_at !== null;
  const theirs = finished ? open(row.conversation_id, 'game', row[THEIRS[column]]) : null;
  const questions = row.question_keys
    .map((key) => questionOf(row.game_key, key))
    .filter(Boolean)
    .map((q) => ({
      key: q.key,
      text: q.text,
      options: q.options,
      mine: mine?.answers[q.key] ?? null,
      theirs: theirs?.answers[q.key] ?? null,
      ...(game.guesses ? { myGuess: mine?.guesses?.[q.key] ?? null, theirGuess: theirs?.guesses?.[q.key] ?? null } : {}),
    }));
  const known = (guess, real) => questions.filter((q) => q[guess] !== null && q[guess] === q[real]).length;
  return {
    gameId: row.game_id.toString(),
    game: row.game_key,
    title: game?.title ?? 'Game',
    guesses: game?.guesses ?? false,
    startedByMe: row.started_by === meId,
    startedAt: row.created_date,
    finishedAt: row.finished_at,
    state: finished ? 'finished' : row[column] ? 'waiting' : 'your_turn',
    questions,
    result: !finished ? null : game?.guesses ? { iKnew: known('myGuess', 'theirs'), theyKnew: known('theirGuess', 'mine'), of: questions.length } : { same: known('mine', 'theirs'), of: questions.length },
  };
}

/** What can be played, the games that aren't finished, and finished ones newest first. */
export async function games(user, conversationId, { cursor, limit }) {
  const meId = user.user_id;
  const { conv } = await participantView(meId, conversationId);
  const here = { conversation_id: conversationId };
  const [unfinished, rows] = await Promise.all([
    cursor ? [] : prisma.tbl_pair_game.findMany({ where: { ...here, finished_at: null }, orderBy: { game_id: 'desc' } }),
    prisma.tbl_pair_game.findMany({ where: { ...here, finished_at: { not: null }, ...(cursor ? { game_id: { lt: BigInt(cursor) } } : {}) }, orderBy: { game_id: 'desc' }, take: limit + 1 }),
  ]);
  const page = pageOf(rows, limit, (r) => r.game_id);
  return {
    kinds: Object.entries(GAMES).map(([key, g]) => ({ game: key, title: g.title, about: g.about, open: unfinished.some((r) => r.game_key === key) })),
    open: unfinished.map((r) => gameView(r, conv, meId)),
    nextCursor: page.nextCursor,
    finished: page.items.map((r) => gameView(r, conv, meId)),
  };
}

const gameHere = async (conversationId, gameId) => {
  const row = await prisma.tbl_pair_game.findFirst({ where: { game_id: gameId, conversation_id: conversationId } });
  if (!row) throw notFound();
  return row;
};

export async function game(user, conversationId, gameId) {
  const { conv } = await participantView(user.user_id, conversationId);
  return gameView(await gameHere(conversationId, gameId), conv, user.user_id);
}

/** Games waiting for this member's answers: the strip above the chat. */
export async function waitingGames(conv, meId) {
  const rows = await prisma.tbl_pair_game.findMany({ where: { conversation_id: conv.conversation_id, finished_at: null, [columnOf(conv, meId)]: null }, orderBy: { game_id: 'desc' }, take: 5 });
  return rows.map((r) => ({ gameId: r.game_id.toString(), game: r.game_key, title: GAMES[r.game_key]?.title ?? 'Game', startedByMe: r.started_by === meId }));
}

function chooseQuestions(key, recent) {
  const { questions, count } = GAMES[key];
  const asked = new Set(recent);
  const order = questions.map((q) => ({ q, at: Math.random() + (asked.has(q.key) ? 1 : 0) })).sort((a, b) => a.at - b.at);
  return order.slice(0, count).map(({ q }) => q.key);
}

/** One unfinished game of each kind at a time: starting it again (or both starting it) gives the same one. */
export async function startGame(user, conversationId, { game: key }) {
  const meId = user.user_id;
  const { conv, other } = await pairToAddTo(user, conversationId, 'pairGames');
  const started = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_035}::int, ${Number(conversationId % 2147483647n)}::int)`;
    const existing = await tx.tbl_pair_game.findFirst({ where: { conversation_id: conversationId, game_key: key, finished_at: null } });
    if (existing) return { row: existing, duplicate: true };
    await consume(`pair:games:${conversationId}`, 12, 86_400, 'PAIR_LIMIT', 'That’s a lot of games for one day. Play again tomorrow.');
    const recent = await tx.tbl_pair_game.findMany({ where: { conversation_id: conversationId, game_key: key }, orderBy: { game_id: 'desc' }, take: REMEMBER_GAMES, select: { question_keys: true } });
    const row = await tx.tbl_pair_game.create({ data: { conversation_id: conversationId, game_key: key, question_keys: chooseQuestions(key, recent.flatMap((r) => r.question_keys)), started_by: meId } });
    return { row, duplicate: false };
  });
  if (!started.duplicate) changed(conversationId, [meId, other.user_id], 'games');
  return { game: gameView(started.row, conv, meId), duplicate: started.duplicate };
}

/** Exactly one valid option for each question asked. */
function checked(row, given, message) {
  const out = {};
  for (const key of row.question_keys) {
    const q = questionOf(row.game_key, key);
    if (!q) continue;
    const at = given?.[key];
    if (!Number.isInteger(at) || at < 0 || at >= q.options.length) throw badRequest('VALIDATION_FAILED', message);
    out[key] = at;
  }
  return out;
}

export async function answerGame(user, conversationId, gameId, { answers, guesses }) {
  const meId = user.user_id;
  const { conv, other } = await participantView(meId, conversationId);
  if (await isBlockedEitherWay(meId, other.user_id)) throw notFound();
  const row = await gameHere(conversationId, gameId);
  const column = columnOf(conv, meId);
  const sealed = { answers: checked(row, answers, 'Answer every question'), ...(GAMES[row.game_key]?.guesses ? { guesses: checked(row, guesses, 'Guess every answer') } : {}) };
  // Once only: changing an answer after seeing the other's would spoil it.
  const saved = await prisma.tbl_pair_game.updateMany({ where: { game_id: gameId, [column]: null, finished_at: null }, data: { [column]: seal(conversationId, 'game', sealed) } });
  if (!saved.count) throw conflict('GAME_ANSWERED', 'You’ve already answered this game');
  // Whoever answers second finishes it. If both answer at once, this still happens once.
  const done = await prisma.tbl_pair_game.updateMany({ where: { game_id: gameId, finished_at: null, low_answers_enc: { not: null }, high_answers_enc: { not: null } }, data: { finished_at: new Date() } });
  changed(conversationId, [meId, other.user_id], 'games');
  if (done.count) await tell(conv, other.user_id, 'games', { title: 'Your results are in', body: 'A match finished a game with you. See how you did.' });
  else await tell(conv, other.user_id, 'games', { title: 'Your turn', body: 'A match answered a game and is waiting for you.' });
  return gameView(await gameHere(conversationId, gameId), conv, meId);
}

/** Either member can drop a game that isn't finished; finished ones stay for both. */
export async function stopGame(user, conversationId, gameId) {
  const { other } = await participantView(user.user_id, conversationId);
  await gameHere(conversationId, gameId);
  const { count } = await prisma.tbl_pair_game.deleteMany({ where: { game_id: gameId, finished_at: null } });
  if (!count) throw conflict('GAME_FINISHED', 'This game is already finished');
  changed(conversationId, [user.user_id, other.user_id], 'games');
  return { stopped: true };
}
