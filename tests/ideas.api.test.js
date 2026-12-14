import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { invalidateSettings } from '../src/common/settings.js';
import { dateSuggestions, messageIdeas, writeBio } from '../src/modules/ai/ai.service.js';
import { collectPersonalData, completeDeletion } from '../src/modules/account/account.service.js';
import { storage } from '../src/providers/index.js';
import { QUESTIONS } from '../src/modules/compatibility/personality.js';
import { clearLimits, match, member, prisma } from './setup/app.js';

beforeEach(clearLimits);
const grant = (m) => prisma.tbl_consent_record.create({ data: { user_id: m.id, purpose: 'ai_assistant', notice_version: 'test', granted: true, evidence: {} } });
const usageOf = (m) => prisma.tbl_ai_usage.findMany({ where: { user_id: m.id }, orderBy: { usage_id: 'asc' } });

/** Stands in for Claude: records what it was asked and answers with `output` (or throws it). */
function provider(output) {
  const calls = [];
  return {
    calls,
    name: 'claude',
    model: 'claude-opus-5-5',
    generate: async (ai) => {
      calls.push(ai);
      if (output instanceof Error) throw output;
      return { output, model: 'claude-opus-5-5', inputTokens: 400, outputTokens: 60, costMicros: 2800 };
    },
  };
}
async function settings(values, run) {
  for (const [setting_key, value] of Object.entries(values)) await prisma.tbl_app_setting.upsert({ where: { setting_key }, create: { setting_key, value }, update: { value } });
  invalidateSettings();
  try {
    await run();
  } finally {
    await prisma.tbl_app_setting.deleteMany({ where: { setting_key: { in: Object.keys(values) } } });
    invalidateSettings();
  }
}

test('bio ideas: built in, not saved to the profile, and need something to go on', async () => {
  const m = await member({ interests: ['Coffee', 'Books'], bio: 'Old bio' });
  const res = (await m.post('/ai/bio', { tone: 'playful' }).expect(200)).body.data;
  assert.equal(res.source, 'rules');
  assert.equal(res.suggestions.length, 3);
  assert.equal((await prisma.tbl_user_profile.findUnique({ where: { user_id: m.id } })).bio, 'Old bio');
  const bare = await member();
  assert.equal((await bare.post('/ai/bio', {}).expect(400)).body.error.code, 'AI_NEEDS_DETAILS');
  assert.equal((await bare.post('/ai/bio', { note: 'New in town' }).expect(200)).body.data.suggestions.length, 1);
  await m.post('/ai/bio', { tone: 'rude' }).expect(400);
});

test('chat ideas: openers first, replies once they write, and only inside your own open match', async () => {
  const a = await member({ interests: ['Coffee', 'Yoga'] });
  const b = await member({ interests: ['Coffee'] });
  const stranger = await member();
  const { matchId, say } = await match(a, b);
  const ask = async (who) => (await who.post(`/ai/matches/${matchId}/messages`).expect(200)).body.data;
  assert.equal((await ask(a)).kind, 'opener');
  await say(b, 'Want to grab a coffee on Saturday?');
  assert.equal((await ask(a)).kind, 'reply');
  // For the one who wrote it, nobody has answered yet.
  assert.equal((await ask(b)).kind, 'opener');
  await stranger.post(`/ai/matches/${matchId}/messages`).expect(404);
  await stranger.post(`/ai/matches/${matchId}/dates`).expect(404);

  const dates = (await a.post(`/ai/matches/${matchId}/dates`).expect(200)).body.data;
  assert.equal(dates.ideas.length, 4);
  assert.match(dates.safety, /public/);
  await prisma.tbl_match_master.update({ where: { match_id: matchId }, data: { status: 'unmatched' } });
  await a.post(`/ai/matches/${matchId}/messages`).expect(404);
});

test('a request for money gets ways to say no, even after a harmless follow-up', async () => {
  const a = await member();
  const b = await member();
  const { matchId, say } = await match(a, b);
  await say(b, 'Can you send me money?', { safety_flags: ['payment_request'] });
  await say(b, 'please?');
  const { suggestions } = (await a.post(`/ai/matches/${matchId}/messages`).expect(200)).body.data;
  assert.ok(suggestions.some((s) => /never do with people|keep things here|comfortable/.test(s)), suggestions.join(' | '));
});

test('the paid model is used only when everyone whose words are sent has agreed', async () => {
  const a = await member({ name: 'Asha Secretname', interests: ['Coffee'], profession: 'Nurse' });
  const b = await member({ name: 'Ravi Hiddenname', interests: ['Coffee'], bio: 'Call me on +91 98765 43210' });
  const { matchId, say } = await match(a, b);
  await say(b, 'Hi, write to me at ravi@example.com');
  const claude = provider({ suggestions: ['Hey, how was your week?'] });
  assert.equal((await messageIdeas(a.id, matchId, claude)).source, 'rules');
  await grant(a);
  assert.equal((await messageIdeas(a.id, matchId, claude)).source, 'rules');
  assert.equal(claude.calls.length, 0, 'nothing may leave the server before both agreed');
  await grant(b);
  const res = await messageIdeas(a.id, matchId, claude);
  assert.deepEqual([res.source, res.suggestions], ['ai', ['Hey, how was your week?']]);
  const sent = JSON.stringify(claude.calls);
  for (const secret of ['Secretname', 'Hiddenname', 'ravi@example.com', '98765', a.email, 'te7ud2', '1995']) assert.ok(!sent.includes(secret), secret);

  const opener = await match(a, await (async () => { const c = await member({ interests: ['Coffee'], bio: 'Call me on +91 98765 43210' }); await grant(c); return c; })());
  await messageIdeas(a.id, opener.matchId, claude);
  assert.ok(!JSON.stringify(claude.calls.at(-1)).includes('98765'));

  const rows = await usageOf(a);
  assert.deepEqual(rows.map((r) => r.engine), ['rules', 'rules', 'claude', 'claude']);
  assert.equal(rows[2].cost_micros, 2800);
});

test('bio ideas need only the member’s own consent', async () => {
  const a = await member({ interests: ['Coffee'] });
  await grant(a);
  const res = await writeBio(a.id, { tone: 'warm', note: '' }, provider({ suggestions: ['Coffee first.', 'See www.example.com'] }));
  assert.deepEqual([res.source, res.suggestions], ['ai', ['Coffee first.']]);
});

test('an error, a refusal or an unusable answer falls back to the built-in ideas', async () => {
  const a = await member({ interests: ['Coffee'] });
  const b = await member({ interests: ['Coffee'] });
  const { matchId } = await match(a, b);
  await grant(a);
  await grant(b);
  for (const [output, status] of [
    [new Error('network down'), 'failed'],
    [Object.assign(new Error('declined'), { usage: { model: 'claude-opus-5-5', inputTokens: 9, outputTokens: 0, costMicros: 36 } }), 'refused'],
    [{ ideas: [{ title: 'Pay me on paytm', activity: 'coffee', tip: 'Go', why: 'Why' }] }, 'failed'],
  ]) {
    const res = await dateSuggestions(a.id, matchId, provider(output));
    assert.equal(res.source, 'rules');
    assert.equal(res.ideas.length, 4);
    const rows = await usageOf(a);
    assert.deepEqual(rows.slice(-2).map((r) => [r.engine, r.status]), [['claude', status], ['rules', 'ok']]);
  }
});

test('limits: the daily allowance, the monthly budget and the switch', async () => {
  const a = await member({ interests: ['Coffee'] });
  await grant(a);
  const claude = provider({ suggestions: ['Coffee first.'] });
  await settings({ 'ai.monthly_budget_usd': 0 }, async () => {
    assert.equal((await writeBio(a.id, { tone: 'warm', note: '' }, claude)).source, 'rules');
    assert.equal(claude.calls.length, 0);
  });
  await clearLimits();
  await settings({ 'ai.daily_requests': 2 }, async () => {
    await a.post('/ai/bio', {}).expect(200);
    await a.post('/ai/bio', {}).expect(200);
    assert.equal((await a.post('/ai/bio', {}).expect(429)).body.error.code, 'AI_DAILY_LIMIT');
  });
  await settings({ 'ai.enabled': 0 }, async () => {
    assert.equal((await a.post('/ai/bio', {}).expect(403)).body.error.code, 'AI_OFF');
    await a.get('/ai/coach').expect(403);
    assert.equal((await a.get('/config')).body.data.features.ideas, false);
  });
});

test('the consent is offered only while a provider is connected', async () => {
  const a = await member();
  const centre = (await a.get('/me/account/consents').expect(200)).body.data;
  assert.ok(!centre.optional.some((c) => c.purpose === 'ai_assistant'));
});

test('coach counts the member’s own chats', async () => {
  const a = await member({ interests: ['Coffee'] });
  const [b, c, d] = [await member(), await member(), await member()];
  const old = new Date(Date.now() - 2 * 86_400_000);
  await match(a, b);
  const waiting = await match(a, c);
  await waiting.say(c, 'Hello?', { created_date: old });
  const strong = await match(a, d);
  for (let i = 0; i < 22; i++) await strong.say(i % 2 ? a : d, `Message ${i}`);
  const { tips } = (await a.get('/ai/coach').expect(200)).body.data;
  const all = Object.fromEntries(tips.map((t) => [t.key, t.title]));
  assert.equal(tips.length, 5);
  assert.equal(all.waiting, 'Someone is waiting for your reply');
  const { coachFor } = await import('../src/modules/ai/coach.service.js');
  assert.ok(await coachFor(a.id));
  // Answering clears it.
  await waiting.say(a, 'Hi!');
  assert.ok(!(await a.get('/ai/coach')).body.data.tips.some((t) => t.key === 'waiting'));
});

test('photo tips: only your own approved photos, cached, and a broken file is skipped', async (t) => {
  const a = await member();
  const b = await member();
  const dark = await sharp({ create: { width: 900, height: 1200, channels: 3, background: { r: 12, g: 12, b: 12 } } }).jpeg().toBuffer();
  const read = t.mock.method(storage, 'read', async (key) => {
    if (key.includes('broken')) throw new Error('missing');
    return dark;
  });
  const photo = (m, name, status = 'approved') => prisma.tbl_profile_media.create({ data: { user_id: m.id, quarantine_key: `q/${m.id}/${name}`, public_key: `media/${m.id}/${name}`, mime_type: 'image/jpeg', size_bytes: 1, moderation_status: status } });
  const mine = await photo(a, 'one');
  await photo(a, 'broken');
  await photo(a, 'rejected', 'rejected');
  await photo(b, 'theirs');
  const report = (await a.get('/ai/photos').expect(200)).body.data;
  assert.deepEqual(report.photos.map((p) => p.mediaId), [mine.media_id.toString()]);
  assert.ok(report.photos[0].tips.some((x) => x.key === 'dark'));
  const before = read.mock.callCount();
  await a.get('/ai/photos').expect(200);
  assert.equal(read.mock.callCount() - before, 1, 'only the broken one is tried again');
});

test('export includes the new data; deletion removes it and keeps usage anonymous', async () => {
  const a = await member({ interests: ['Coffee'] });
  const b = await member();
  await a.put('/me/personality', { answers: Object.fromEntries(QUESTIONS.map((q) => [q.key, 3])) }).expect(200);
  await a.put(`/users/${b.id}/feedback`, { rating: 'more' }).expect(200);
  await b.put(`/users/${a.id}/feedback`, { rating: 'less' }).expect(200);
  await a.post('/ai/bio', {}).expect(200);
  const data = await collectPersonalData(a.id);
  assert.equal(Object.keys(data.datingQuiz.answers).length, QUESTIONS.length);
  assert.deepEqual(data.suggestionFeedback.map((f) => [f.memberId, f.rating]), [[b.id.toString(), 'more']]);
  assert.deepEqual(data.ideasRequested.map((i) => i.feature), ['bio']);

  const usage = (await usageOf(a))[0];
  const request = await prisma.tbl_user_deletion_request.create({ data: { user_id: a.id, previous_status: 'active', due_at: new Date(Date.now() - 1000) } });
  assert.equal(await completeDeletion(request.request_id), true);
  assert.equal(await prisma.tbl_user_personality.count({ where: { user_id: a.id } }), 0);
  assert.equal(await prisma.tbl_recommendation_feedback.count({ where: { OR: [{ actor_user_id: a.id }, { target_user_id: a.id }] } }), 0);
  assert.equal((await prisma.tbl_ai_usage.findUnique({ where: { usage_id: usage.usage_id } })).user_id, null);
});
