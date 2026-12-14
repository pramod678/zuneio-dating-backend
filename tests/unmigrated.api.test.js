import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { sealText } from '../src/common/crypto.js';
import { messageContext } from '../src/modules/chat/message.codec.js';
import { handlers } from '../src/jobs/handlers.js';
import { clearLimits, http, match, member, prisma } from './setup/app.js';

/**
 * The API deployed before its database migrations: what members already had keeps working. The tables are
 * renamed, not dropped, and renamed back afterwards.
 */
const TABLES = ['tbl_user_personality', 'tbl_recommendation_feedback', 'tbl_ai_usage', 'tbl_trusted_contact', 'tbl_contact_opt_out', 'tbl_date_checkin', 'tbl_user_travel', 'tbl_reward_entry'];
const rename = (from, to) => prisma.$executeRawUnsafe(`ALTER TABLE "${from}" RENAME TO "${to}"`);

before(async () => {
  await clearLimits();
  for (const t of TABLES) await rename(t, `${t}_away`);
});
after(async () => {
  for (const t of TABLES) await rename(`${t}_away`, t);
});

test('signed-in members can still use everything that was there before', async () => {
  const [a, b] = [await member({ name: 'Asha' }), await member({ name: 'Ravi' })];
  await http.get('/api/v1/config').expect(200);
  for (const path of ['/me', '/me/preview', '/growth/invite', '/discovery', '/discovery/likes-received', `/users/${b.id}/profile`, '/matches']) await a.get(path).expect(200);
  await a.put('/me/location', { latitude: 19.08, longitude: 72.88 }).expect(200);
  assert.match((await prisma.tbl_user_location_cell.findUnique({ where: { user_id: a.id } })).geohash, /^te7/);
  await a.put('/me/account/consents', { purpose: 'location', granted: false }).expect(200);
  assert.equal(await prisma.tbl_user_location_cell.count({ where: { user_id: a.id } }), 0);
});

test('calling off a date still works', async () => {
  const [a, b] = [await member(), await member()];
  const m = await match(a, b);
  const ctx = messageContext(m.conversationId);
  const msg = await prisma.tbl_message.create({ data: { conversation_id: m.conversationId, sender_user_id: b.id, body_enc: sealText('', ctx), kind: 'date' } });
  const plan = await prisma.tbl_date_plan.create({
    data: { message_id: msg.message_id, activity: 'coffee', starts_at: new Date(Date.now() + 3_600_000), status: 'accepted', details_enc: sealText(JSON.stringify({ place: 'Cafe', note: null }), `${ctx}:date`) },
  });
  await a.post(`/conversations/${m.conversationId}/dates/${plan.plan_id}/cancel`).expect(200);
  assert.equal((await prisma.tbl_date_plan.findUnique({ where: { plan_id: plan.plan_id } })).status, 'cancelled');
});

test('the scheduled sweeps wait quietly', async () => {
  await handlers['checkins.sweep']({});
  await handlers['travel.sweep']({});
});
