import { test } from 'node:test';
import assert from 'node:assert/strict';
import './setup/close.js';
import { compatibility, personalityFit } from '../src/modules/compatibility/compatibility.js';
import { QUESTIONS, SCALES, traitsFrom } from '../src/modules/compatibility/personality.js';
import { learnTaste, tasteMatch } from '../src/modules/compatibility/taste.js';
import { factsOf } from '../src/modules/compatibility/facts.js';

const interest = (id, category = 'Food') => ({ id, name: `Interest ${id}`, category });
const person = (over = {}) => ({ interests: [], traits: null, intent: null, habits: {}, languages: [], ...over });
const answers = (value) => Object.fromEntries(QUESTIONS.map((q) => [q.key, q.reverse ? 6 - value : value]));

test('quiz: every scale runs from 0 to 100 and reversed statements count the other way', () => {
  assert.deepEqual(new Set(Object.values(traitsFrom(answers(5)))), new Set([100]));
  assert.deepEqual(new Set(Object.values(traitsFrom(answers(1)))), new Set([0]));
  // Agreeing with everything, including opposites, is the middle and not an extreme.
  assert.deepEqual(new Set(Object.values(traitsFrom(Object.fromEntries(QUESTIONS.map((q) => [q.key, 5]))))), new Set([50]));
  for (const scale of Object.keys(SCALES)) assert.equal(QUESTIONS.filter((q) => q.scale === scale).length, 2);
});

test('the score is the same seen from either side', () => {
  const a = person({ interests: [interest(1), interest(2), interest(3, 'Sports')], traits: traitsFrom(answers(4)), intent: 'dating', habits: { smoking: 'never' }, languages: [{ code: 'en', label: 'English' }] });
  const b = person({ interests: [interest(2), interest(9, 'Culture')], traits: traitsFrom(answers(2)), intent: 'long_term', habits: { smoking: 'socially' }, languages: [{ code: 'en', label: 'English' }] });
  assert.equal(compatibility(a, b).score, compatibility(b, a).score);
});

test('very alike scores high, very different scores low, and both stay within 0-100', () => {
  const same = person({ interests: [1, 2, 3, 4].map((i) => interest(i)), traits: traitsFrom(answers(5)), intent: 'dating' });
  const other = person({ interests: [interest(8, 'Sports')], traits: traitsFrom(answers(1)), intent: 'friendship' });
  assert.equal(compatibility(same, same).score, 100);
  const far = compatibility(same, other);
  assert.ok(far.score >= 0 && far.score < 20, `got ${far.score}`);
  assert.ok(far.talkAbout.length > 0);
});

test('too little information gives no score instead of a made-up one', () => {
  const bare = person({ interests: [interest(1)] });
  assert.equal(compatibility(bare, bare).score, null);
  assert.equal(compatibility(person(), person()).score, null);
  // A shared language can't tip a thin profile into having a score.
  const thin = person({ interests: [interest(1)], habits: { smoking: 'never' }, languages: [{ code: 'hi', label: 'Hindi' }] });
  assert.equal(compatibility(thin, thin).score, null);
});

test('not sharing a language never lowers a score', () => {
  const a = person({ interests: [interest(1)], intent: 'dating' });
  const without = compatibility(a, a).score;
  const apart = compatibility({ ...a, languages: [{ code: 'hi', label: 'Hindi' }] }, { ...a, languages: [{ code: 'fr', label: 'French' }] }).score;
  assert.equal(apart, without);
});

test('personal characteristics are not inputs: changing them changes nothing', () => {
  const row = (over) => ({
    interests: [{ interest_id: 1n, interest: { name: 'Coffee', category: 'Food' } }],
    preference: { intent: 'dating' },
    visibility: { hidden_fields: [] },
    lookups: [],
    profile: { gender: 'woman', date_of_birth: new Date('1995-01-01'), education: 'MBA', profession: 'Doctor', ...over },
  });
  const me = factsOf(row({}));
  assert.deepEqual(factsOf(row({ gender: 'man', date_of_birth: new Date('1970-01-01'), education: null, profession: 'Driver' })), me);
});

test('hidden lifestyle details are left out', () => {
  const row = (hidden) => ({
    interests: [],
    preference: { intent: 'dating' },
    visibility: { hidden_fields: hidden },
    lookups: [
      { lookup_type: 'smoking', lookup: { code: 'never', label: 'Never', is_deleted: false } },
      { lookup_type: 'language', lookup: { code: 'en', label: 'English', is_deleted: false } },
    ],
  });
  assert.equal(factsOf(row([])).habits.smoking, 'never');
  assert.equal(factsOf(row(['lifestyle'])).habits.smoking, null);
  assert.deepEqual(factsOf(row(['lifestyle'])).languages, []);
});

test('personality needs both quizzes', () => {
  assert.equal(personalityFit(traitsFrom(answers(5)), null), null);
  assert.equal(personalityFit(null, traitsFrom(answers(5))), null);
});

test('taste is learned only from enough likes and passes', () => {
  const sets = (n, ids) => Array.from({ length: n }, () => ({ weight: 1, interestIds: ids }));
  assert.equal(learnTaste(sets(7, [1n]), sets(20, [2n])).size, 0);
  const taste = learnTaste(sets(20, [1n]), sets(20, [2n]));
  assert.ok(taste.get(1n) > 0.5);
  assert.ok(taste.get(2n) < -0.5);
  assert.equal(tasteMatch(taste, [1n]).top, 1n);
  assert.equal(tasteMatch(taste, [2n]).top, null);
  assert.equal(tasteMatch(new Map(), [1n]).value, 0);
});

test('an interest liked and passed equally teaches nothing', () => {
  const sets = Array.from({ length: 15 }, () => ({ weight: 1, interestIds: [5n] }));
  assert.equal(learnTaste(sets, sets).size, 0);
});
