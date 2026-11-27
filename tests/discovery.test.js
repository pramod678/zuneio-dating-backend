import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import exifReader from 'sharp';
import { api, onboardedMember, prisma, testJpeg, uploadPhoto, registerMember } from './helpers.js';
import { storage } from '../src/providers/index.js';
import { responseStats, scoreCandidate } from '../src/modules/discovery/discovery.service.js';
import { invalidateSettings } from '../src/common/settings.js';

// Far from the demo/Bengaluru members so each test controls its own pool.
const cell = (lat, lon) => ({ latitude: lat, longitude: lon });

describe('Discovery eligibility (FR-DISC-01, QA §13)', () => {
  it('a profile cannot enter discovery until its photo is approved', async () => {
    const loc = cell(26.9124, 75.7873); // Jaipur
    const viewer = await onboardedMember({ location: loc });
    const pending = await onboardedMember({ location: loc, approve: false });

    const feed = await viewer.api.get('/api/v1/discovery').expect(200);
    assert.ok(!feed.body.data.items.some((p) => p.userId === pending.userId));

    const own = await pending.api.get('/api/v1/discovery').expect(200);
    assert.equal(own.body.data.state, 'awaiting_photo_review');
  });

  it('respects mutual gender preferences', async () => {
    const loc = cell(21.1458, 79.0882); // Nagpur
    const woman = await onboardedMember({ gender: 'woman', genderPreferences: ['man'], location: loc });
    const otherWoman = await onboardedMember({ gender: 'woman', genderPreferences: ['man'], location: loc });
    const man = await onboardedMember({ gender: 'man', genderPreferences: ['woman'], location: loc });

    const ids = (await woman.api.get('/api/v1/discovery')).body.data.items.map((p) => p.userId);
    assert.ok(ids.includes(man.userId));
    assert.ok(!ids.includes(otherWoman.userId));
  });

  it('never returns coordinates, geohashes, DOB or contact details (FR-DISC-05, FR-MSG-06)', async () => {
    const loc = cell(15.2993, 74.124); // Goa
    const a = await onboardedMember({ location: loc });
    await onboardedMember({ location: loc });
    const feed = await a.api.get('/api/v1/discovery').expect(200);
    assert.ok(feed.body.data.items.length > 0);
    const raw = JSON.stringify(feed.body);
    for (const leak of ['latitude', 'longitude', 'geohash', 'date_of_birth', 'dateOfBirth', 'phone', 'email', '"+91']) {
      assert.ok(!raw.includes(leak), `response leaked ${leak}`);
    }
    assert.match(feed.body.data.items[0].distanceBand, /Nearby|Within \d+ km/);
  });
});

describe('Matching (FR-DISC-02/03, QA §13.1 "Mutual match")', () => {
  it('creates exactly one match and conversation, even when both like at the same time', async () => {
    const loc = cell(23.0225, 72.5714); // Ahmedabad
    const a = await onboardedMember({ location: loc });
    const b = await onboardedMember({ location: loc });

    const [ra, rb] = await Promise.all([
      a.api.post('/api/v1/discovery/action').send({ targetUserId: b.userId, action: 'like' }),
      b.api.post('/api/v1/discovery/action').send({ targetUserId: a.userId, action: 'like' }),
    ]);
    assert.equal(ra.status, 200);
    assert.equal(rb.status, 200);
    assert.ok(ra.body.data.matched || rb.body.data.matched);

    const [low, high] = [BigInt(a.userId), BigInt(b.userId)].sort((x, y) => (x < y ? -1 : 1));
    assert.equal(await prisma.tbl_match_master.count({ where: { user_low_id: low, user_high_id: high } }), 1);
    const match = await prisma.tbl_match_master.findFirst({ where: { user_low_id: low, user_high_id: high }, include: { conversation: true } });
    assert.ok(match.conversation);

    // Duplicate like is idempotent.
    const again = await a.api.post('/api/v1/discovery/action').send({ targetUserId: b.userId, action: 'like' });
    assert.equal(again.status, 200);
    assert.equal(await prisma.tbl_user_like.count({ where: { actor_user_id: BigInt(a.userId), target_user_id: BigInt(b.userId) } }), 1);

    const notes = await prisma.tbl_notification.count({ where: { category: 'match', user_id: { in: [low, high] } } });
    assert.equal(notes, 2);
  });

  it('QA §13.1 "Block after match": the blocked user gets not-found everywhere', async () => {
    const loc = cell(22.5726, 88.3639); // Kolkata
    const a = await onboardedMember({ location: loc });
    const b = await onboardedMember({ location: loc });
    await a.api.post('/api/v1/discovery/action').send({ targetUserId: b.userId, action: 'like' }).expect(200);
    const m = await b.api.post('/api/v1/discovery/action').send({ targetUserId: a.userId, action: 'like' }).expect(200);
    assert.equal(m.body.data.matched, true);

    await a.api.post(`/api/v1/users/${b.userId}/block`).send().expect(200);

    const profile = await b.api.get(`/api/v1/users/${a.userId}/profile`);
    assert.equal(profile.status, 404);
    const missing = await b.api.get(`/api/v1/users/999999999/profile`);
    assert.deepEqual(profile.body.error, missing.body.error); // indistinguishable from a missing user

    const like = await b.api.post('/api/v1/discovery/action').send({ targetUserId: a.userId, action: 'like' });
    assert.equal(like.status, 404);

    const matches = await b.api.get('/api/v1/matches').expect(200);
    assert.ok(!matches.body.data.items.some((x) => x.user.userId === a.userId));
    const feed = await b.api.get('/api/v1/discovery').expect(200);
    assert.ok(!feed.body.data.items.some((p) => p.userId === a.userId));
  });

  it('unmatch removes the match from both lists', async () => {
    const loc = cell(17.385, 78.4867); // Hyderabad
    const a = await onboardedMember({ location: loc });
    const b = await onboardedMember({ location: loc });
    await a.api.post('/api/v1/discovery/action').send({ targetUserId: b.userId, action: 'like' });
    const r = await b.api.post('/api/v1/discovery/action').send({ targetUserId: a.userId, action: 'like' });
    await a.api.post(`/api/v1/matches/${r.body.data.match.matchId}/unmatch`).send().expect(200);
    assert.equal((await b.api.get('/api/v1/matches')).body.data.items.length, 0);
  });

  it('an onboarding member cannot use discovery', async () => {
    const m = await registerMember();
    const r = await api(m.accessToken).get('/api/v1/discovery');
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'PROFILE_INCOMPLETE');
  });
});

describe('Ranking signals (FR-DISC-06, SRS §3.3 ranking approach)', () => {
  const now = new Date('2026-11-25T12:00:00Z');
  // Idle for 10 days, no bio, one photo: no points except the signals under test.
  const candidate = (id, over = {}) => ({
    user_id: BigInt(id),
    last_active_at: new Date(now.getTime() - 10 * 86_400_000),
    profile: { bio: null },
    preference: { intent: 'dating' },
    interests: [],
    prompt_answers: [],
    _count: { media: 1 },
    ...over,
  });
  const context = (over = {}) => ({
    now,
    v2: true,
    intent: 'long_term',
    interestIds: new Set(),
    promptIds: new Set(),
    superLikers: new Set(),
    likers: new Set(),
    responses: new Map(),
    ...over,
  });
  const sunday = { prompt_id: 7n, prompt: { prompt_text: 'A perfect Sunday is…' } };

  it('moves up people who liked you or usually reply, without saying so', (t) => {
    t.mock.method(Math, 'random', () => 0);
    const base = scoreCandidate(candidate(1), context());
    const liked = scoreCandidate(candidate(1), context({ likers: new Set([1n]) }));
    const replies = scoreCandidate(candidate(1), context({ responses: new Map([[1n, { received: 5, replied: 4 }]]) }));
    const rarelyReplies = scoreCandidate(candidate(1), context({ responses: new Map([[1n, { received: 5, replied: 1 }]]) }));
    const tooLittleHistory = scoreCandidate(candidate(1), context({ responses: new Map([[1n, { received: 2, replied: 2 }]]) }));
    assert.ok(liked.score > base.score);
    assert.ok(replies.score > base.score);
    assert.equal(rarelyReplies.score, base.score);
    assert.equal(tooLittleHistory.score, base.score);
    for (const r of [liked, replies]) assert.deepEqual(r.reasons, []);
  });

  it('gives at most three factual reasons, strongest first', (t) => {
    t.mock.method(Math, 'random', () => 0);
    const hiking = { interest_id: 1n, interest: { name: 'Hiking' } };
    const r = scoreCandidate(
      candidate(2, { last_active_at: now, preference: { intent: 'long_term' }, interests: [hiking], prompt_answers: [sunday] }),
      context({ interestIds: new Set([1n]), promptIds: new Set([7n]), superLikers: new Set([2n]) }),
    );
    assert.deepEqual(r.reasons, ['They super liked you', 'You both like Hiking', 'You both want something long-term']);
  });

  it('uses the earlier signals only for members outside the rollout', (t) => {
    t.mock.method(Math, 'random', () => 0);
    const c = candidate(3, { preference: { intent: 'long_term' }, prompt_answers: [sunday] });
    const on = scoreCandidate(c, context({ promptIds: new Set([7n]), likers: new Set([3n]) }));
    const off = scoreCandidate(c, context({ v2: false, promptIds: new Set([7n]), likers: new Set([3n]) }));
    assert.deepEqual(on.reasons, ['You both want something long-term', 'You both answered “A perfect Sunday is…”']);
    assert.deepEqual(off.reasons, []);
    assert.ok(on.score > off.score);
  });

  it('explains shared intent and prompts in the feed; the rollout setting switches them off', async () => {
    const loc = cell(25.3176, 82.9739); // Varanasi
    const viewer = await onboardedMember({ intent: 'long_term', location: loc });
    const other = await onboardedMember({ intent: 'long_term', location: loc });
    const prompts = (await viewer.api.get('/api/v1/prompts').expect(200)).body.data;
    for (const m of [viewer, other]) {
      await m.api.put('/api/v1/me/prompts').send({ answers: [{ promptId: prompts[0].id, answer: 'A synthetic answer.' }] }).expect(200);
    }
    const reasonsFor = async () => (await viewer.api.get('/api/v1/discovery').expect(200)).body.data.items.find((p) => p.userId === other.userId).whyYouSeeThis;

    const on = await reasonsFor();
    assert.ok(on.includes('You both want something long-term'), JSON.stringify(on));
    assert.ok(on.includes(`You both answered “${prompts[0].text}”`), JSON.stringify(on));

    const key = 'discovery.ranking_v2_percent';
    await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value: 0 }, update: { value: 0 } });
    invalidateSettings();
    try {
      const off = await reasonsFor();
      assert.ok(!off.includes('You both want something long-term'), JSON.stringify(off));
    } finally {
      await prisma.tbl_app_setting.delete({ where: { setting_key: key } });
      invalidateSettings();
    }
  });

  it('measures replies from message senders only (response rate)', async () => {
    const loc = cell(9.9312, 76.2673); // Kochi
    const a = await onboardedMember({ location: loc });
    const others = [];
    for (let i = 0; i < 3; i += 1) others.push(await onboardedMember({ location: loc }));
    for (const [i, b] of others.entries()) {
      await a.api.post('/api/v1/discovery/action').send({ targetUserId: b.userId, action: 'like' }).expect(200);
      const r = await b.api.post('/api/v1/discovery/action').send({ targetUserId: a.userId, action: 'like' }).expect(200);
      const conversationId = r.body.data.match.conversationId;
      await b.api.post(`/api/v1/conversations/${conversationId}/messages`).send({ body: 'Hello there!' }).expect(201);
      if (i < 2) await a.api.post(`/api/v1/conversations/${conversationId}/messages`).send({ body: 'Hi, nice to meet you.' }).expect(201);
    }
    const stats = await responseStats([a, ...others].map((m) => BigInt(m.userId)));
    assert.deepEqual(stats.get(BigInt(a.userId)), { received: 3, replied: 2 });
    assert.deepEqual(stats.get(BigInt(others[0].userId)), { received: 1, replied: 1 });
    assert.equal(stats.has(BigInt(others[2].userId)), false); // nobody wrote to them yet
  });
});

describe('Media pipeline (SRS §5.3)', () => {
  it('strips EXIF/GPS metadata before an image is published', async () => {
    const m = await registerMember();
    const withGps = await testJpeg({ exif: { IFD0: { Copyright: 'secret-owner' }, IFD3: { GPSLatitudeRef: 'N' } } });
    assert.ok((await exifReader(withGps).metadata()).exif, 'fixture should carry EXIF');

    const photo = await uploadPhoto(m.accessToken, withGps);
    assert.equal(photo.status, 'pending_review'); // manual moderation provider → human review
    const row = await prisma.tbl_profile_media.findUnique({ where: { media_id: BigInt(photo.mediaId) } });
    const published = await storage.read(row.public_key);
    const meta = await exifReader(published).metadata();
    assert.equal(meta.exif, undefined);
    assert.ok(!published.includes(Buffer.from('secret-owner')));
  });

  it('rejects files that are not really images', async () => {
    const m = await registerMember();
    const photo = await uploadPhoto(m.accessToken, Buffer.from('this is not a jpeg, just text pretending'));
    assert.equal(photo.status, 'rejected');
  });
});
