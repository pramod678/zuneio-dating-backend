import { SCALES } from './personality.js';

/**
 * Compatibility between two members, worked out here from what both chose to share: interests, the dating
 * quiz, what they're looking for, everyday habits and languages. No AI model is involved, so the same two
 * profiles always give the same score, and every point can be explained.
 *
 * Never used, not even indirectly: gender, age, looks, location, income, education, job, religion, caste,
 * ethnicity, health or politics. Details a member hid (FR-PROF-08) are left out, because a score that moved
 * with them would give them away. Languages only ever add to a score: not sharing one is simply not counted.
 *
 * Parts one of the two hasn't filled in are left out and the rest re-weighted. With too little to go on
 * there is no score at all, rather than a made-up one.
 */
export const WEIGHTS = { interests: 30, personality: 30, goals: 20, lifestyle: 12, languages: 8 };
const MIN_WEIGHT = 45;

export const PART_LABELS = {
  interests: 'Interests',
  personality: 'How you date',
  goals: 'What you’re looking for',
  lifestyle: 'Everyday habits',
  languages: 'Languages',
};

export const HIGH = 65;
export const LOW = 35;

// Ordered lists: the further apart two answers are, the lower the score. A value an admin added later has
// no place in the order, so it only counts when both members chose the same one.
export const HABITS = {
  drinking: ['never', 'rarely', 'socially', 'often'],
  smoking: ['never', 'quitting', 'socially', 'regularly'],
  exercise: ['never', 'sometimes', 'often', 'daily'],
};

const SAME_GOAL = {
  dating: 'You’re both open to dating',
  long_term: 'You both want something long-term',
  friendship: 'You’re both looking for friendship',
};

const clamp = (n, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, n));
const listNames = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

function interestsPart(a, b) {
  if (!a.interests.length || !b.interests.length) return null;
  const theirs = new Set(b.interests.map((i) => i.id));
  const shared = a.interests.filter((i) => theirs.has(i.id));
  // Four in common is a full score; someone with only two interests isn't held to four.
  const overlap = shared.length / Math.min(a.interests.length, b.interests.length, 4);
  const mineCats = new Set(a.interests.map((i) => i.category));
  const theirCats = new Set(b.interests.map((i) => i.category));
  const similar = [...mineCats].filter((c) => theirCats.has(c)).length / Math.min(mineCats.size, theirCats.size);
  return {
    score: clamp(15 + 70 * Math.min(1, overlap) + 15 * similar),
    detail: shared.length ? `${shared.length} in common` : 'Different interests',
    reasons: shared.length ? [`You both like ${listNames(shared.slice(0, 3).map((i) => i.name))}`] : [],
  };
}

/** How alike two members' quiz scales are: { score, detail, reasons, talkAbout }, or null unless both took it. */
export function personalityFit(mine, theirs) {
  if (!mine || !theirs) return null;
  const scales = Object.keys(SCALES).filter((s) => Number.isFinite(mine[s]) && Number.isFinite(theirs[s]));
  if (!scales.length) return null;
  const gaps = scales.map((s) => ({ s, gap: Math.abs(mine[s] - theirs[s]) })).sort((x, y) => x.gap - y.gap);
  const reasons = [];
  for (const { s } of gaps) {
    if (mine[s] >= HIGH && theirs[s] >= HIGH) reasons.push(SCALES[s].high);
    else if (mine[s] <= LOW && theirs[s] <= LOW) reasons.push(SCALES[s].low);
  }
  const alike = gaps.filter((g) => g.gap <= 25).length;
  return {
    score: clamp(100 - gaps.reduce((sum, g) => sum + g.gap, 0) / gaps.length),
    detail: `Alike on ${alike} of ${scales.length}`,
    reasons: reasons.slice(0, 2),
    talkAbout: gaps.filter((g) => g.gap >= 50).reverse().slice(0, 2).map((g) => SCALES[g.s].differ),
  };
}

function goalsPart(a, b) {
  if (!a.intent || !b.intent) return null;
  if (a.intent === b.intent) {
    const reason = SAME_GOAL[a.intent];
    return reason ? { score: 100, detail: 'The same', reasons: [reason] } : { score: 60, detail: 'Both open', reasons: [] };
  }
  const pair = new Set([a.intent, b.intent]);
  if (pair.has('dating') && pair.has('long_term')) return { score: 65, detail: 'Close', reasons: [], talkAbout: ['What each of you hopes this becomes'] };
  if (pair.has('other')) return { score: 50, detail: 'Worth asking', reasons: [], talkAbout: ['What each of you is looking for'] };
  return { score: 20, detail: 'Different', reasons: [], talkAbout: ['What each of you is looking for'] };
}

function lifestylePart(a, b) {
  const scores = [];
  const reasons = [];
  for (const [type, order] of Object.entries(HABITS)) {
    const mine = a.habits[type];
    const theirs = b.habits[type];
    if (!mine || !theirs) continue;
    const i = order.indexOf(mine);
    const j = order.indexOf(theirs);
    if (mine === theirs) scores.push(100);
    else if (i >= 0 && j >= 0) scores.push(100 * (1 - Math.abs(i - j) / (order.length - 1)));
  }
  if (!scores.length) return null;
  const same = scores.filter((s) => s === 100).length;
  if (same >= 2) reasons.push('Your everyday habits are alike');
  return { score: clamp(scores.reduce((x, y) => x + y, 0) / scores.length), detail: same ? `${same} the same` : 'A little different', reasons };
}

function languagesPart(a, b) {
  const theirs = new Set(b.languages.map((l) => l.code));
  const shared = a.languages.filter((l) => theirs.has(l.code));
  if (!shared.length) return null;
  const names = shared.slice(0, 2).map((l) => l.label);
  return { score: 100, detail: listNames(names), reasons: shared.length > 1 ? [`You both speak ${listNames(names)}`] : [] };
}

export function labelFor(score) {
  if (score >= 80) return 'Lots in common';
  if (score >= 60) return 'Good common ground';
  if (score >= 40) return 'Some common ground';
  return 'Quite different';
}

/**
 * `a` and `b`: { interests: [{ id, name, category }], traits: { scale: 0-100 } | null, intent, habits: { type: code },
 * languages: [{ code, label }] }. Returns { score, label, parts, reasons, talkAbout }; `score` and `label` are null
 * when the two profiles share too little information.
 */
export function compatibility(a, b, { withWeights = false } = {}) {
  const found = {
    interests: interestsPart(a, b),
    personality: personalityFit(a.traits, b.traits),
    goals: goalsPart(a, b),
    lifestyle: lifestylePart(a, b),
    languages: languagesPart(a, b),
  };
  const parts = Object.entries(found).filter(([, p]) => p);
  const weight = parts.reduce((sum, [key]) => sum + WEIGHTS[key], 0);
  const view = {
    parts: parts.map(([key, p]) => ({ key, label: PART_LABELS[key], score: Math.round(p.score), detail: p.detail, ...(withWeights ? { weight: Math.round((WEIGHTS[key] / weight) * 100) } : {}) })),
    reasons: parts.flatMap(([, p]) => p.reasons).slice(0, 5),
    talkAbout: [...new Set(parts.flatMap(([, p]) => p.talkAbout ?? []))].slice(0, 3),
  };
  // Languages alone, or with one other small part, say too little.
  if (weight - (found.languages ? WEIGHTS.languages : 0) < MIN_WEIGHT) return { score: null, label: null, ...view };
  const score = Math.round(parts.reduce((sum, [key, p]) => sum + p.score * WEIGHTS[key], 0) / weight);
  return { score, label: labelFor(score), ...view };
}
