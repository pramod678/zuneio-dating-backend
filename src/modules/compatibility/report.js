import { dateIdeas } from '../ai/rules/dates.js';
import { list, lower } from '../ai/rules/text.js';
import { compatibility, HABITS, HIGH, LOW, PART_LABELS } from './compatibility.js';
import { SCALES } from './personality.js';

/**
 * The full report behind a score: the same parts, each spelled out line by line, plus things to ask and do.
 * It uses exactly what compatibility() uses and nothing more, and says only how two people compare: never an
 * answer, or which of the two it was. What one of them hid or left out is "not compared", without saying who.
 *
 * A point's `tone`: same, close, differ, or new (something the other one could show you).
 */
const point = (tone, text) => ({ tone, text });
const HABIT_LABELS = { drinking: 'Drinking', smoking: 'Smoking', exercise: 'Exercise' };

function interestPoints(a, b) {
  const mine = new Set(a.interests.map((i) => i.id));
  const shared = b.interests.filter((i) => mine.has(i.id));
  const theirs = b.interests.filter((i) => !mine.has(i.id));
  const categories = new Set(a.interests.map((i) => i.category));
  const kinds = [...new Set(theirs.filter((i) => i.category && categories.has(i.category)).map((i) => i.category))].filter((c) => !shared.some((i) => i.category === c));
  return [
    ...(shared.length ? [point('same', `You both like ${list(shared.map((i) => i.name))}`)] : []),
    ...(kinds.length ? [point('close', `You’re both into the same kind of thing: ${lower(list(kinds.slice(0, 2)))}`)] : []),
    ...(theirs.length ? [point('new', `They’re also into ${list(theirs.slice(0, 5).map((i) => i.name))}`)] : []),
  ];
}

function personalityPoints(a, b) {
  return Object.entries(SCALES)
    .filter(([s]) => Number.isFinite(a.traits[s]) && Number.isFinite(b.traits[s]))
    .map(([s, scale]) => {
      const [mine, theirs] = [a.traits[s], b.traits[s]];
      const gap = Math.abs(mine - theirs);
      const alike = gap <= 25 ? 'same' : 'close';
      if (mine >= HIGH && theirs >= HIGH) return point(alike, scale.high);
      if (mine <= LOW && theirs <= LOW) return point(alike, scale.low);
      if (gap <= 25) return point('same', `${scale.label}: much the same`);
      return gap < 50 ? point('close', `${scale.label}: a little different`) : point('differ', `${scale.label}: quite different`);
    });
}

const GOAL_POINTS = { 100: ['same', 'You’re looking for the same thing'], 65: ['close', 'One of you is open to dating, the other wants something long-term'] };
const goalPoints = (score) => {
  const [tone, text] = GOAL_POINTS[score] ?? (score >= 50 ? ['close', 'What you’re looking for isn’t clear yet, so ask'] : ['differ', 'You’re looking for different things right now']);
  return [point(tone, text)];
};

function habitPoints(a, b) {
  return Object.entries(HABITS).flatMap(([type, order]) => {
    const [mine, theirs] = [a.habits[type], b.habits[type]];
    if (!mine || !theirs) return [];
    if (mine === theirs) return [point('same', `${HABIT_LABELS[type]}: the same`)];
    const [i, j] = [order.indexOf(mine), order.indexOf(theirs)];
    return [i >= 0 && j >= 0 && Math.abs(i - j) === 1 ? point('close', `${HABIT_LABELS[type]}: a little different`) : point('differ', `${HABIT_LABELS[type]}: quite different`)];
  });
}

function languagePoints(a, b) {
  const mine = new Set(a.languages.map((l) => l.code));
  const shared = b.languages.filter((l) => mine.has(l.code)).map((l) => l.label);
  return shared.length ? [point('same', `You both speak ${list(shared)}`)] : [];
}

/** Why a part is missing, and where the member can add their half. Says nothing about the other one's half. */
const MISSING = {
  interests: { mine: (a) => a.interests.length > 0, add: 'Pick your interests', action: 'interests', wait: 'Counts once you’ve both picked interests' },
  personality: { mine: (a) => Boolean(a.traits), add: 'Take the two-minute quiz', action: 'quiz', wait: 'Counts once you’ve both taken the quiz' },
  goals: { mine: (a) => Boolean(a.intent), add: 'Say what you’re looking for', action: 'intent', wait: 'Counts once you’ve both said what you’re looking for' },
  lifestyle: { mine: (a) => Object.values(a.habits).some(Boolean), add: 'Add your everyday habits', action: 'lifestyle', wait: 'Counts once you both show the same habits' },
};

/** Questions worth asking: first where they differ most, then about what they share. */
function starters(a, b) {
  const asks =
    a.traits && b.traits
      ? Object.entries(SCALES)
          .map(([s, scale]) => ({ ask: scale.ask, gap: Math.abs(a.traits[s] - b.traits[s]) }))
          .filter((x) => x.gap >= 40)
          .sort((x, y) => y.gap - x.gap)
          .slice(0, 2)
          .map((x) => x.ask)
      : [];
  const mine = new Set(a.interests.map((i) => i.id));
  const shared = b.interests.filter((i) => mine.has(i.id)).map((i) => `We both like ${lower(i.name)}. What got you into it?`);
  const theirs = b.interests.filter((i) => !mine.has(i.id)).map((i) => `I’d love to know more about ${lower(i.name)}. Where should a beginner start?`);
  const goal = a.intent && b.intent && a.intent !== b.intent ? ['What are you hoping to find on here?'] : [];
  return [...new Set([...goal, ...asks, ...shared.slice(0, 2), ...theirs.slice(0, 2)])].slice(0, 4);
}

/** `a` is the member reading it, `b` the other one; both as compatibility() takes them. */
export function report(a, b) {
  const base = compatibility(a, b, { withWeights: true });
  const points = {
    interests: () => interestPoints(a, b),
    personality: () => personalityPoints(a, b),
    goals: () => goalPoints(base.parts.find((p) => p.key === 'goals').score),
    lifestyle: () => habitPoints(a, b),
    languages: () => languagePoints(a, b),
  };
  const have = new Set(base.parts.map((p) => p.key));
  return {
    score: base.score,
    label: base.label,
    parts: base.parts.map((p) => ({ ...p, points: points[p.key]() })),
    missing: Object.entries(MISSING)
      .filter(([key]) => !have.has(key))
      .map(([key, m]) => (m.mine(a) ? { key, label: PART_LABELS[key], text: m.wait, action: null } : { key, label: PART_LABELS[key], text: m.add, action: m.action })),
    starters: starters(a, b),
    // The same every time for the same two people, like the rest of the report.
    dates: a.interests.length || b.interests.length ? dateIdeas({ a: a.interests, b: b.interests }, { count: 3, random: () => 0.5 }) : [],
  };
}
