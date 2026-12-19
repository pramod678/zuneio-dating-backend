import { Router } from 'express';
import { z } from 'zod';
import { forbidden } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { ok } from '../../common/response.js';
import { getSettings } from '../../common/settings.js';
import { idParam, parse } from '../../common/validate.js';
import { dateSuggestions, messageIdeas, writeBio } from './ai.service.js';
import { coachFor } from './coach.service.js';
import { askCompanion, companion } from './companion.service.js';
import { checkDraft } from './draft.service.js';
import { photoReport } from './photoTips.js';
import { TONES } from './rules/bios.js';

/** Writing help and ideas. Everything is a suggestion for the member who asked; nothing here sends or saves. */
export const aiRouter = Router();

aiRouter.post('/bio', async (req, res) => {
  const body = parse(z.object({ tone: z.enum(TONES).default('warm'), note: z.string().trim().max(200).default('') }), req.body ?? {});
  ok(res, await writeBio(req.user.user_id, body));
});

aiRouter.post('/matches/:matchId/messages', async (req, res) => ok(res, await messageIdeas(req.user.user_id, parse(idParam, req.params.matchId))));

aiRouter.post('/matches/:matchId/dates', async (req, res) => ok(res, await dateSuggestions(req.user.user_id, parse(idParam, req.params.matchId))));

/** Notes on a message before it is sent. The text isn't stored. */
aiRouter.post('/matches/:matchId/draft', async (req, res) => {
  const { text } = parse(z.object({ text: z.string().max(8000) }).strict(), req.body);
  ok(res, await checkDraft(req.user.user_id, parse(idParam, req.params.matchId), text));
});

aiRouter.get('/companion', async (req, res) => ok(res, await companion(req.user)));

aiRouter.post('/companion/ask', async (req, res) => {
  const body = parse(z.union([z.object({ topic: z.string().max(40) }).strict(), z.object({ question: z.string().trim().min(2).max(500) }).strict()]), req.body);
  ok(res, await askCompanion(req.user, body));
});

// Both of these are always worked out on this server, so they don't count towards the daily ideas.
async function tipsAllowed(me) {
  const s = await getSettings();
  if (s['ai.enabled'] !== 1) throw forbidden('AI_OFF', 'Tips are switched off at the moment');
  await consume(`ai:tips:${me}`, 60, 3600);
  return s;
}

aiRouter.get('/coach', async (req, res) => {
  await tipsAllowed(req.user.user_id);
  ok(res, await coachFor(req.user.user_id));
});

aiRouter.get('/photos', async (req, res) => {
  const s = await tipsAllowed(req.user.user_id);
  ok(res, await photoReport(req.user.user_id, { max: s['discovery.max_photos'] }));
});
