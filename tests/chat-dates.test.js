import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchedPair, prisma } from './helpers.js';

const inHours = (h) => new Date(Date.now() + h * 3_600_000).toISOString();
const propose = (member, conversationId, body) => member.api.post(`/api/v1/conversations/${conversationId}/dates`).send(body);
const inboxItem = async (member, conversationId) =>
  (await member.api.get('/api/v1/conversations').expect(200)).body.data.items.find((c) => c.conversationId === conversationId);

describe('Plan a date', () => {
  it('sends a date card, stores the place encrypted, and the invitee accepts it', async () => {
    const { a, b, conversationId } = await matchedPair();
    const sent = (await propose(a, conversationId, { activity: 'coffee', startsAt: inHours(48), place: 'Third Wave, Indiranagar', note: 'My treat' }).expect(201)).body.data.message;
    assert.equal(sent.kind, 'date');
    assert.equal(sent.body, null);
    assert.equal(sent.date.activity, 'coffee');
    assert.equal(sent.date.place, 'Third Wave, Indiranagar');
    assert.equal(sent.date.status, 'proposed');

    const row = await prisma.tbl_date_plan.findUnique({ where: { plan_id: BigInt(sent.date.planId) } });
    assert.ok(!row.details_enc.includes('Indiranagar'), 'place must not be stored in clear');

    assert.equal((await inboxItem(b, conversationId)).lastMessage.preview, '📅 Date idea: Coffee');

    // Only the invitee answers.
    await a.api.post(`/api/v1/conversations/${conversationId}/dates/${sent.date.planId}/respond`).send({ response: 'accept' }).expect(400);
    const answered = (await b.api.post(`/api/v1/conversations/${conversationId}/dates/${sent.date.planId}/respond`).send({ response: 'accept' }).expect(200)).body.data;
    assert.equal(answered.date.status, 'accepted');
    await b.api.post(`/api/v1/conversations/${conversationId}/dates/${sent.date.planId}/respond`).send({ response: 'decline' }).expect(409);

    const history = (await a.api.get(`/api/v1/conversations/${conversationId}/messages`).expect(200)).body.data.items;
    assert.equal(history[0].date.status, 'accepted');
    assert.equal((await inboxItem(a, conversationId)).lastMessage.preview, '📅 Date planned: Coffee');

    // Either member can call off an accepted date.
    const off = (await b.api.post(`/api/v1/conversations/${conversationId}/dates/${sent.date.planId}/cancel`).expect(200)).body.data;
    assert.equal(off.date.status, 'cancelled');
  });

  it('suggesting another time replaces the pending plan', async () => {
    const { a, b, conversationId } = await matchedPair();
    const first = (await propose(a, conversationId, { activity: 'drinks', startsAt: inHours(24) }).expect(201)).body.data.message;
    // The proposer can't "counter" their own plan.
    await propose(a, conversationId, { activity: 'drinks', startsAt: inHours(30), replacesPlanId: first.date.planId }).expect(400);
    const counter = (await propose(b, conversationId, { activity: 'dinner', startsAt: inHours(50), replacesPlanId: first.date.planId }).expect(201)).body.data.message;
    assert.equal(counter.date.status, 'proposed');
    const old = await prisma.tbl_date_plan.findUnique({ where: { plan_id: BigInt(first.date.planId) } });
    assert.equal(old.status, 'countered');
    // The countered plan can no longer be accepted.
    await b.api.post(`/api/v1/conversations/${conversationId}/dates/${first.date.planId}/respond`).send({ response: 'accept' }).expect(409);
  });

  it('rejects past or far-off times, and date cards cannot be forwarded', async () => {
    const { a, conversationId } = await matchedPair();
    assert.equal((await propose(a, conversationId, { activity: 'walk', startsAt: inHours(-1) })).body.error.code, 'DATE_IN_PAST');
    assert.equal((await propose(a, conversationId, { activity: 'walk', startsAt: inHours(24 * 100) })).body.error.code, 'DATE_TOO_FAR');
    await propose(a, conversationId, { activity: 'picnic', startsAt: inHours(24) }).expect(400);
    const sent = (await propose(a, conversationId, { activity: 'walk', startsAt: inHours(24) }).expect(201)).body.data.message;
    const other = await matchedPair();
    const fwd = await a.api.post(`/api/v1/conversations/${conversationId}/messages/${sent.messageId}/forward`).send({ conversationIds: [other.conversationId] });
    assert.equal(fwd.status, 400);
  });
});

describe('Active now', () => {
  it('shows a member as active while the app is open, and hides it when either turns it off', async () => {
    const { a, b, conversationId } = await matchedPair();
    assert.equal((await inboxItem(a, conversationId)).activeNow, false);
    await b.api.put('/api/v1/presence').send({ active: true }).expect(200);
    assert.equal((await inboxItem(a, conversationId)).activeNow, true);
    assert.equal((await a.api.get(`/api/v1/conversations/${conversationId}/messages`).expect(200)).body.data.conversation.activeNow, true);

    // Reciprocal: A hiding their own status also hides B's from A.
    await a.api.put('/api/v1/notifications/settings').send({ activeStatus: false }).expect(200);
    assert.equal((await inboxItem(a, conversationId)).activeNow, false);
    await a.api.put('/api/v1/notifications/settings').send({ activeStatus: true }).expect(200);
    assert.equal((await a.api.get('/api/v1/notifications/settings').expect(200)).body.data.activeStatus, true);

    await b.api.put('/api/v1/presence').send({ active: false }).expect(200);
    assert.equal((await inboxItem(a, conversationId)).activeNow, false);
  });
});

describe('Date reminders', () => {
  it('reminds both members once, about an hour before an accepted date', async () => {
    const { a, b, conversationId } = await matchedPair();
    const { datesSweep } = await import('../src/modules/chat/chat.dates.js');
    const sent = (await propose(a, conversationId, { activity: 'coffee', startsAt: inHours(3) }).expect(201)).body.data.message;
    await b.api.post(`/api/v1/conversations/${conversationId}/dates/${sent.date.planId}/respond`).send({ response: 'accept' }).expect(200);

    // Too early: three hours out.
    await datesSweep(new Date());
    const reminders = (member) => prisma.tbl_notification.count({ where: { user_id: BigInt(member.userId), title: 'Your date is coming up' } });
    assert.equal(await reminders(a), 0);

    // Two and a half hours later it's within the hour; a second run sends nothing more.
    const later = new Date(Date.now() + 2.5 * 3_600_000);
    await datesSweep(later);
    await datesSweep(later);
    assert.equal(await reminders(a), 1);
    assert.equal(await reminders(b), 1);
  });
});
