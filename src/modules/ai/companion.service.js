import { badRequest, forbidden } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { requireFeature } from '../billing/billing.service.js';
import { ACTIVITY_LABEL } from '../chat/chat.dates.js';
import { myCalendar } from '../pair/calendar.service.js';
import { cleanLines, start, suggest, withoutContacts } from './ai.service.js';
import { coach } from './coach.js';
import { coachFacts } from './coach.service.js';
import { companionPrompt } from './prompts.js';
import { answerFor, findTopic, suggestedTopics, topicOf } from './rules/companion.js';

/**
 * The dating companion: one page with what to do next, what is coming up, and answers to questions. It brings
 * together the profile coach, the calendar and a library of ready answers (rules/companion.js). What members ask
 * is never stored, and staff see only how many questions there were.
 */
const SOON_MS = 3 * 86_400_000;
const TIPS = 3;

async function allowed(user) {
  const s = await getSettings();
  if (s['ai.enabled'] !== 1 || s['ai.companion_enabled'] !== 1) throw forbidden('COMPANION_OFF', 'The companion isn’t available at the moment');
  await requireFeature(user.user_id, 'companion');
  await consume(`ai:companion:${user.user_id}`, 60, 3600);
  return s;
}

/** Shown with a date that is coming up. */
const PREP = ['Tell a friend who, where and when.', 'Get there and back on your own.', 'Leave whenever you like.'];
const CALL_PREP = ['Sit where there’s light on your face.', 'Keep anything that shows your address out of view.', 'You can hang up whenever you like.'];

export async function companion(user, now = new Date()) {
  await allowed(user);
  const [facts, coming] = await Promise.all([coachFacts(user.user_id, now), myCalendar(user, { limit: 5 }, now)]);
  const next = coming.items.find((i) => i.kind === 'date' && new Date(i.startsAt).getTime() < now.getTime() + SOON_MS) ?? null;
  const { tips, goingWell } = coach(facts, { limit: TIPS });
  return {
    tips,
    goingWell,
    date: next && { ...next, prep: next.title === ACTIVITY_LABEL.video ? CALL_PREP : PREP },
    topics: suggestedTopics(facts, { dateSoon: Boolean(next) }),
  };
}

const nothing = (facts) => ({ source: 'rules', topic: null, title: null, urgent: false, answer: ['I don’t have a good answer for that one. Try asking it another way, or pick one of these.'], steps: [], actions: [], related: suggestedTopics(facts, { limit: 4 }) });

/**
 * One answer: to a ready question (`topic`), or to something they typed. A typed question goes to the AI provider
 * only when it is set up, the member agreed, and the question isn't one of the urgent ones.
 */
export async function askCompanion(user, { topic: key, question }, provider) {
  const found = key ? null : findTopic(question);
  // Before the switch, the plan and the limits: someone in trouble gets an answer.
  if (found?.urgent) return { source: 'rules', ...answerFor(found), related: [] };
  await allowed(user);
  const userId = user.user_id;
  const facts = await coachFacts(userId);
  if (key) {
    const topic = topicOf(key);
    if (!topic) throw badRequest('VALIDATION_FAILED', 'Pick one of the questions');
    return { source: 'rules', ...answerFor(topic, facts), related: [] };
  }

  const settings = await start(userId);
  return suggest(
    {
      userId,
      feature: 'companion',
      subjects: [userId],
      settings,
      // Numbers about their own profile only: no names, no messages.
      ai: companionPrompt({ question: withoutContacts(question), facts: { photos: facts.photos, promptsAnswered: facts.prompts, hasBio: facts.bioLength > 0, openChats: facts.openChats } }),
      accept: (o) => {
        const answer = cleanLines(o.answer, 500, 3);
        return answer.length ? { topic: found?.key ?? null, title: null, urgent: false, answer, steps: cleanLines(o.steps, 220, 3), actions: found?.actions ?? [], related: [] } : null;
      },
      rules: () => (found ? { ...answerFor(found, facts), related: [] } : nothing(facts)),
    },
    provider,
  );
}
