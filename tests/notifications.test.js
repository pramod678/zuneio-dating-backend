import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchedPair, onboardedMember, prisma, waitFor } from './helpers.js';
import { inQuietHours, notify } from '../src/modules/notifications/notifications.service.js';

const clock = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const utcMinute = () => new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
const addDevice = (member) => member.api.post('/api/v1/me/device-tokens').send({ token: `test-device-${member.userId}-token`, platform: 'android' }).expect(200);
const settledState = async (where) => (await waitFor(async () => {
  const n = await prisma.tbl_notification.findFirst({ where, orderBy: { notification_id: 'desc' } });
  return n && !['queued', 'sending'].includes(n.delivery_state) && n;
})).delivery_state;

describe('Notifications (FR-NOTIF-01–06)', () => {
  it('has clear defaults and validates settings', async () => {
    const m = await onboardedMember();
    const s = (await m.api.get('/api/v1/notifications/settings').expect(200)).body.data;
    assert.deepEqual(s.categories, { matches: true, messages: true, likes: true });
    assert.deepEqual(s.quietHours, { enabled: false, start: '22:00', end: '07:00', timezone: 'Asia/Kolkata' });
    assert.deepEqual(s.alwaysOn, ['safety', 'account']);
    assert.equal((await m.api.put('/api/v1/notifications/settings').send({ quietHours: { timezone: 'Mars/Olympus' } })).status, 400);
    assert.equal((await m.api.put('/api/v1/notifications/settings').send({ quietHours: { start: '25:00' } })).status, 400);
  });

  it('quiet hours hold pushes back but keep the in-app notice; safety notices always go out', async () => {
    const { a, b, conversationId } = await matchedPair();
    await addDevice(b);
    const now = utcMinute();
    await b.api
      .put('/api/v1/notifications/settings')
      .send({ quietHours: { enabled: true, start: clock((now + 1380) % 1440), end: clock((now + 60) % 1440), timezone: 'UTC' } })
      .expect(200);
    await a.api.post(`/api/v1/conversations/${conversationId}/messages`).send({ body: 'Late night hello' }).expect(201);
    assert.equal(await settledState({ user_id: BigInt(b.userId), category: 'message' }), 'quiet_hours');

    await notify(b.userId, { category: 'safety', title: 'Account notice', body: 'Test safety notice', deepLink: 'zuneio://safety/status' });
    assert.equal(await settledState({ user_id: BigInt(b.userId), category: 'safety' }), 'sent');
  });

  it('switched-off categories are not pushed, and message notices do not stack', async () => {
    const { a, b, conversationId } = await matchedPair();
    await addDevice(b);
    await b.api.put('/api/v1/notifications/settings').send({ categories: { messages: false } }).expect(200);
    await a.api.post(`/api/v1/conversations/${conversationId}/messages`).send({ body: 'first' }).expect(201);
    await a.api.post(`/api/v1/conversations/${conversationId}/messages`).send({ body: 'second' }).expect(201);
    const where = { user_id: BigInt(b.userId), deep_link: `zuneio://chat/${conversationId}` };
    assert.equal(await settledState(where), 'muted');
    assert.equal(await prisma.tbl_notification.count({ where: { ...where, read_at: null } }), 1);

    const list = (await b.api.get('/api/v1/notifications').expect(200)).body.data;
    assert.ok(list.unread >= 1);
    await b.api.post('/api/v1/notifications/read-all').send().expect(200);
    assert.equal((await b.api.get('/api/v1/notifications').expect(200)).body.data.unread, 0);
  });

  it('quiet hours wrap past midnight in the member time zone', () => {
    const pref = { quiet_hours_enabled: true, quiet_start_minute: 22 * 60, quiet_end_minute: 7 * 60, timezone: 'Asia/Kolkata' };
    assert.equal(inQuietHours(pref, new Date('2026-11-24T18:00:00Z')), true); // 23:30 IST
    assert.equal(inQuietHours(pref, new Date('2026-11-24T01:00:00Z')), true); // 06:30 IST
    assert.equal(inQuietHours(pref, new Date('2026-11-24T06:30:00Z')), false); // 12:00 IST
    assert.equal(inQuietHours({ ...pref, quiet_hours_enabled: false }, new Date('2026-11-24T18:00:00Z')), false);
  });
});
