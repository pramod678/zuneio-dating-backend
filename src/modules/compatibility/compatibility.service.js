import { prisma, canonicalPair } from '../../common/prisma.js';
import { badRequest, forbidden, notFound } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { isGranted } from '../account/consents.service.js';
import { requireFeature } from '../billing/billing.service.js';
import { isBlockedEitherWay, scanRequired, visibleUserWhere } from '../discovery/discovery.service.js';
import { PUBLIC_PROFILE_INCLUDE } from '../profiles/profile.serializer.js';
import { compatibility } from './compatibility.js';
import { factsOf, traitsOf } from './facts.js';
import { ANSWER_MAX, ANSWER_MIN, QUESTIONS, QUIZ_VERSION, traitsFrom } from './personality.js';
import { report } from './report.js';
import { forgetTaste } from './taste.js';

/**
 * Another member's profile row, if `me` may open it: an active match, or someone visible in Discover now.
 * Blocked, hidden and missing members all look the same (SRS §7.3).
 */
export async function viewableMember(me, id) {
  if (id === me || (await isBlockedEitherWay(me, id))) throw notFound();
  const [low, high] = canonicalPair(me, id);
  const match = await prisma.tbl_match_master.findUnique({ where: { user_low_id_user_high_id: { user_low_id: low, user_high_id: high } } });
  const where =
    match?.status === 'active'
      ? { user_id: id, is_deleted: false, banned_at: null }
      : { user_id: id, ...visibleUserWhere(new Date(), { scanRequired: scanRequired(await getSettings()) }) };
  const user = await prisma.tbl_user_master.findFirst({ where, include: PUBLIC_PROFILE_INCLUDE });
  if (!user) throw notFound();
  return user;
}

/** Both profiles go through factsOf, so a detail either member hides is left out and the score is the same seen from either side. */
async function factsOfBoth(me, them) {
  const [mine, traits] = await Promise.all([prisma.tbl_user_master.findUnique({ where: { user_id: me }, include: PUBLIC_PROFILE_INCLUDE }), traitsOf([me, them.user_id])]);
  return { a: factsOf(mine, traits.get(me)), b: factsOf(them, traits.get(them.user_id)), quizDone: traits.has(me) };
}

/** The score with its breakdown. `available` is false when it is switched off or the member turned personalisation off. */
export async function compatibilityWith(me, id) {
  const s = await getSettings();
  const them = await viewableMember(me, id);
  if (s['compatibility.enabled'] !== 1) return { available: false, reason: 'off' };
  if (!(await isGranted(me, 'personalization'))) return { available: false, reason: 'personalization_off' };

  const [{ a, b, quizDone }, feedback] = await Promise.all([
    factsOfBoth(me, them),
    prisma.tbl_recommendation_feedback.findUnique({ where: { actor_user_id_target_user_id: { actor_user_id: me, target_user_id: id } } }),
  ]);
  return {
    available: true,
    ...compatibility(a, b),
    quizDone,
    feedback: feedback?.rating ?? null,
  };
}

/** The full report, for members whose plan includes it. The score itself is free for everyone. */
export async function reportWith(me, id) {
  const s = await getSettings();
  const them = await viewableMember(me, id);
  if (s['compatibility.enabled'] !== 1 || s['compatibility.report_enabled'] !== 1) throw forbidden('REPORT_OFF', 'Reports aren’t available at the moment');
  if (!(await isGranted(me, 'personalization'))) throw forbidden('PERSONALIZATION_OFF', 'Reports need personalised suggestions. You can switch them on under Privacy and consents.');
  await requireFeature(me, 'compatibilityReport', 'The full report is included with our paid plans. The score stays free.');
  const { a, b } = await factsOfBoth(me, them);
  return report(a, b);
}

export async function rateSuggestion(me, id, rating) {
  await viewableMember(me, id);
  const pair = { actor_user_id: me, target_user_id: id };
  if (rating === null) await prisma.tbl_recommendation_feedback.deleteMany({ where: pair });
  else await prisma.tbl_recommendation_feedback.upsert({ where: { actor_user_id_target_user_id: pair }, create: { ...pair, rating }, update: { rating } });
  await forgetTaste(me);
  return { feedback: rating };
}

// ─────────────────────────────────────────────── The quiz

const quizView = (row) => {
  const current = row?.quiz_version === QUIZ_VERSION;
  return {
    version: QUIZ_VERSION,
    scale: { min: ANSWER_MIN, max: ANSWER_MAX, minLabel: 'Not me', maxLabel: 'Very me' },
    questions: QUESTIONS.map((q) => ({ key: q.key, text: q.text })),
    answers: current ? row.answers : null,
    completedAt: current ? row.updated_date : null,
  };
};

export const quizFor = async (userId) => quizView(await prisma.tbl_user_personality.findUnique({ where: { user_id: userId } }));

export async function saveQuiz(userId, answers) {
  const keys = Object.keys(answers);
  if (keys.length !== QUESTIONS.length || QUESTIONS.some((q) => !(q.key in answers))) throw badRequest('QUIZ_INCOMPLETE', 'Answer every statement to finish the quiz');
  const data = { quiz_version: QUIZ_VERSION, answers, traits: traitsFrom(answers) };
  return quizView(await prisma.tbl_user_personality.upsert({ where: { user_id: userId }, create: { user_id: userId, ...data }, update: data }));
}

export async function clearQuiz(userId) {
  await prisma.tbl_user_personality.deleteMany({ where: { user_id: userId } });
  return quizView(null);
}
