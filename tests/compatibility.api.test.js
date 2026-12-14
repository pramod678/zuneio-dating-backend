import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { QUESTIONS } from '../src/modules/compatibility/personality.js';
import { invalidateSettings } from '../src/common/settings.js';
import { clearLimits, match, member, prisma } from './setup/app.js';

beforeEach(clearLimits);
const answers = (value = 4) => Object.fromEntries(QUESTIONS.map((q) => [q.key, value]));
const withdraw = (m, purpose) => prisma.tbl_consent_record.create({ data: { user_id: m.id, purpose, notice_version: 'test', granted: false, evidence: {} } });
async function setting(key, value, run) {
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value }, update: { value } });
  invalidateSettings();
  try {
    await run();
  } finally {
    await prisma.tbl_app_setting.delete({ where: { setting_key: key } });
    invalidateSettings();
  }
}

test('quiz: read, save, change, delete; incomplete or invalid answers are refused', async () => {
  const m = await member();
  const empty = (await m.get('/me/personality').expect(200)).body.data;
  assert.equal(empty.questions.length, QUESTIONS.length);
  assert.equal(empty.answers, null);
  // The scale behind a statement isn't told: it would invite gaming the quiz.
  assert.deepEqual(Object.keys(empty.questions[0]), ['key', 'text']);

  const missing = answers();
  delete missing[QUESTIONS[0].key];
  assert.equal((await m.put('/me/personality', { answers: missing }).expect(400)).body.error.code, 'QUIZ_INCOMPLETE');
  await m.put('/me/personality', { answers: { ...answers(), [QUESTIONS[0].key]: 9 } }).expect(400);
  await m.put('/me/personality', { answers: { ...answers(), extra: 3 } }).expect(400);

  assert.deepEqual((await m.put('/me/personality', { answers: answers(5) }).expect(200)).body.data.answers, answers(5));
  assert.deepEqual((await m.put('/me/personality', { answers: answers(2) }).expect(200)).body.data.answers, answers(2));
  assert.equal((await m.del('/me/personality').expect(200)).body.data.answers, null);
  assert.equal(await prisma.tbl_user_personality.count({ where: { user_id: m.id } }), 0);
});

test('compatibility: same from both sides, explained, and never shows the other member’s answers', async () => {
  const a = await member({ interests: ['Coffee', 'Books', 'Yoga'] });
  const b = await member({ interests: ['Coffee', 'Books', 'Cricket'], gender: 'man' });
  await a.put('/me/personality', { answers: answers(5) }).expect(200);
  await b.put('/me/personality', { answers: answers(4) }).expect(200);
  const ab = (await a.get(`/users/${b.id}/compatibility`).expect(200)).body.data;
  const ba = (await b.get(`/users/${a.id}/compatibility`).expect(200)).body.data;
  assert.equal(ab.available, true);
  assert.ok(ab.score > 50);
  assert.equal(ab.score, ba.score);
  assert.ok(ab.reasons.some((r) => r.startsWith('You both like')));
  assert.equal(ab.quizDone, true);
  for (const word of ['answers', 'traits', 'dateOfBirth', 'gender']) assert.ok(!JSON.stringify(ab).includes(word), word);
});

test('compatibility: yourself, blocked, hidden and unknown members all look missing', async () => {
  const a = await member({ interests: ['Coffee'] });
  const blocked = await member({ interests: ['Coffee'] });
  const hidden = await member({ interests: ['Coffee'], eligible: false });
  await prisma.tbl_user_block.create({ data: { blocker_user_id: blocked.id, blocked_user_id: a.id } });
  for (const id of [a.id, blocked.id, hidden.id, 999_999_999n]) {
    await a.get(`/users/${id}/compatibility`).expect(404);
    await a.put(`/users/${id}/feedback`, { rating: 'more' }).expect(404);
  }
  assert.equal(await prisma.tbl_recommendation_feedback.count({ where: { actor_user_id: a.id } }), 0);
  // A match stays visible when the other member leaves Discover.
  await match(a, hidden);
  await a.get(`/users/${hidden.id}/compatibility`).expect(200);
});

test('compatibility: personalisation off or the switch off means no score', async () => {
  const a = await member({ interests: ['Coffee'] });
  const b = await member({ interests: ['Coffee'] });
  await withdraw(a, 'personalization');
  assert.deepEqual((await a.get(`/users/${b.id}/compatibility`).expect(200)).body.data, { available: false, reason: 'personalization_off' });
  await setting('compatibility.enabled', 0, async () => {
    assert.deepEqual((await b.get(`/users/${a.id}/compatibility`).expect(200)).body.data, { available: false, reason: 'off' });
    assert.equal((await b.get('/config').expect(200)).body.data.features.compatibility, false);
  });
});

test('feedback: more, less, and taking it back', async () => {
  const a = await member();
  const b = await member();
  const saved = () => prisma.tbl_recommendation_feedback.findMany({ where: { actor_user_id: a.id } });
  await a.put(`/users/${b.id}/feedback`, { rating: 'more' }).expect(200);
  await a.put(`/users/${b.id}/feedback`, { rating: 'less' }).expect(200);
  assert.deepEqual((await saved()).map((r) => r.rating), ['less']);
  assert.equal((await a.get(`/users/${b.id}/compatibility`)).body.data.feedback, 'less');
  // The other member never learns about it.
  assert.equal((await b.get(`/users/${a.id}/compatibility`)).body.data.feedback, null);
  await a.put(`/users/${b.id}/feedback`, { rating: null }).expect(200);
  assert.equal((await saved()).length, 0);
  await a.put(`/users/${b.id}/feedback`, { rating: 'never' }).expect(400);
});

test('Discover carries a score and keeps its reasons; without personalisation there is no score', async () => {
  const a = await member({ interests: ['Coffee', 'Books'], years: 41 });
  const b = await member({ interests: ['Coffee', 'Books'], years: 41 });
  await prisma.tbl_user_preference.updateMany({ where: { user_id: { in: [a.id, b.id] } }, data: { age_min: 40, age_max: 43 } });
  const item = async () => {
    const feed = (await a.get('/discovery').expect(200)).body.data;
    assert.equal(feed.state, 'ok', JSON.stringify(feed));
    return feed.items.find((i) => i.userId === b.id.toString());
  };
  const first = await item();
  assert.equal(typeof first.compatibility.score, 'number');
  assert.ok(first.whyYouSeeThis.includes('You both like Coffee and Books') || first.whyYouSeeThis.includes('You both like Books and Coffee'), first.whyYouSeeThis.join());
  assert.ok(first.whyYouSeeThis.includes('Active recently'));
  await withdraw(a, 'personalization');
  assert.equal((await item()).compatibility, null);
});

test('signed out: nothing is reachable', async () => {
  const { http } = await import('./setup/app.js');
  for (const path of ['/me/personality', '/users/1/compatibility', '/ai/coach', '/ai/photos']) await http.get(`/api/v1${path}`).expect(401);
});
