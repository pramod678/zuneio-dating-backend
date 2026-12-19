import { Router } from 'express';
import { z } from 'zod';
import { consume } from '../../common/rateLimit.js';
import { ok } from '../../common/response.js';
import { getSettings } from '../../common/settings.js';
import { idParam, parse } from '../../common/validate.js';
import { clearQuiz, compatibilityWith, quizFor, rateSuggestion, reportWith, saveQuiz } from './compatibility.service.js';
import { ANSWER_MAX, ANSWER_MIN } from './personality.js';

/** Mounted on /users next to the profile route. */
export const compatibilityRouter = Router();

compatibilityRouter.get('/:id/compatibility', async (req, res) => {
  const s = await getSettings();
  const me = req.user.user_id;
  const id = parse(idParam, req.params.id);
  await consume(`compat:${me}`, s['discovery.profile_fetch_per_hour'], 3600, 'DISC_RATE_LIMITED', 'Take a short break and try again soon');
  ok(res, await compatibilityWith(me, id));
});

/** The same comparison in full, for plans that include it. */
compatibilityRouter.get('/:id/compatibility/report', async (req, res) => {
  const me = req.user.user_id;
  await consume(`compat:report:${me}`, 60, 3600, 'DISC_RATE_LIMITED', 'Take a short break and try again soon');
  ok(res, await reportWith(me, parse(idParam, req.params.id)));
});

/** "More like this" / "Less like this"; null clears it. */
compatibilityRouter.put('/:id/feedback', async (req, res) => {
  const { rating } = parse(z.object({ rating: z.enum(['more', 'less']).nullable() }), req.body);
  const me = req.user.user_id;
  await consume(`compat:rate:${me}`, 120, 3600, 'DISC_RATE_LIMITED', 'Take a short break and try again soon');
  ok(res, await rateSuggestion(me, parse(idParam, req.params.id), rating));
});

/** The member's own quiz, mounted on /me/personality. */
export const personalityRouter = Router();

personalityRouter.get('/', async (req, res) => ok(res, await quizFor(req.user.user_id)));

personalityRouter.put('/', async (req, res) => {
  const { answers } = parse(z.object({ answers: z.record(z.string().max(40), z.number().int().min(ANSWER_MIN).max(ANSWER_MAX)) }), req.body);
  ok(res, await saveQuiz(req.user.user_id, answers));
});

personalityRouter.delete('/', async (req, res) => ok(res, await clearQuiz(req.user.user_id)));
