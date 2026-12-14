import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateSettings } from '../src/common/settings.js';
import { sealText } from '../src/common/crypto.js';
import { messageContext } from '../src/modules/chat/message.codec.js';
import { collectPersonalData, completeDeletion } from '../src/modules/account/account.service.js';
import { checkinSweep } from '../src/modules/safety/dateCheckin.service.js';
import { planLine, plain } from '../src/modules/safety/safetyMail.js';
import { emailProvider } from '../src/providers/index.js';
import { clearLimits, http, match, member, prisma, staff } from './setup/app.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
let sent = [];
const deliver = async (m) => {
  sent.push(m);
};
beforeEach(async () => {
  await clearLimits();
  sent = [];
  emailProvider.send = deliver;
  await prisma.tbl_contact_opt_out.deleteMany();
  await prisma.tbl_date_checkin.deleteMany();
  await prisma.tbl_app_setting.upsert({ where: { setting_key: 'safety.checkin_enabled' }, create: { setting_key: 'safety.checkin_enabled', value: 1 }, update: { value: 1 } });
  invalidateSettings();
});

const inMinutes = (m) => new Date(Date.now() + m * MIN);
const pathIn = (mail) => new URL(/https?:\/\/\S+\/safety-contact\/\S+/.exec(mail.text)[0]).pathname;
const press = (path, answer) => http.post(path).type('form').send({ answer });
const notices = (m) => prisma.tbl_notification.findMany({ where: { user_id: m.id, category: 'safety' }, orderBy: { notification_id: 'asc' } });
let people = 0;

/** A date both said yes to, starting `startsIn` minutes from now. */
async function dated({ startsIn = 60, activity = 'coffee', place = 'Cafe Aroma', name = 'Asha', status = 'accepted' } = {}) {
  const [a, b] = [await member({ name }), await member({ name: 'Ravi' })];
  const m = await match(a, b);
  const ctx = messageContext(m.conversationId);
  const msg = await prisma.tbl_message.create({ data: { conversation_id: m.conversationId, sender_user_id: b.id, body_enc: sealText('', ctx), kind: 'date' } });
  const plan = await prisma.tbl_date_plan.create({
    data: { message_id: msg.message_id, activity, starts_at: inMinutes(startsIn), status, details_enc: sealText(JSON.stringify({ place, note: 'see you' }), `${ctx}:date`) },
  });
  return { a, b, m, planId: plan.plan_id, startsAt: plan.starts_at };
}
async function withContact(m, { answer = 'yes', name = 'Meera' } = {}) {
  const email = `friend${++people}.${process.pid}@example.test`;
  await m.put('/safety/contact', { name, email }).expect(200);
  const path = pathIn(sent.at(-1));
  if (answer) await press(path, answer).expect(200);
  return { email, path };
}
const checkin = (m, planId, dueAt) => m.put(`/safety/plans/${planId}/checkin`, { dueAt, utcOffsetMinutes: 330 });
/** Moves a check-in to a moment in its life without waiting. */
const age = (checkinId, data) => prisma.tbl_date_checkin.update({ where: { checkin_id: BigInt(checkinId) }, data });

test('a contact is asked once, and opening the link decides nothing', async () => {
  const m = await member({ name: 'Asha' });
  const { email, path } = await withContact(m, { answer: null });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, email);
  assert.match(sent[0].subject, /Asha/);
  const page = await http.get(path).expect(200);
  assert.match(page.text, /Will you be Asha’s safety contact/);
  assert.equal((await m.get('/safety/checkins')).body.data.contact.status, 'pending');
  await press(path, 'yes').expect(200);
  const { contact } = (await m.get('/safety/checkins')).body.data;
  assert.deepEqual([contact.name, contact.email, contact.status], ['Meera', email, 'confirmed']);
  assert.deepEqual((await notices(m)).map((n) => n.title), ['Your safety contact said yes']);
  // Fixing the name of someone who said yes keeps their yes and emails nobody.
  assert.equal((await m.put('/safety/contact', { name: 'Meera S', email })).body.data.status, 'confirmed');
  assert.equal(sent.length, 1);
  // Nothing readable is stored.
  const row = await prisma.tbl_trusted_contact.findUnique({ where: { user_id: m.id } });
  assert.ok(!JSON.stringify(row, (k, v) => (typeof v === 'bigint' ? String(v) : v)).includes(email));
  assert.ok(!JSON.stringify(row, (k, v) => (typeof v === 'bigint' ? String(v) : v)).includes(path.split('/').pop()));
});

test('"never email me again" holds for every member who adds the address', async () => {
  const [a, b] = [await member(), await member()];
  const { email, path } = await withContact(a);
  await press(path, 'stop').expect(200);
  assert.equal((await a.get('/safety/checkins')).body.data.contact.status, 'declined');
  const res = await b.put('/safety/contact', { name: 'Meera', email: email.toUpperCase() }).expect(400);
  assert.equal(res.body.error.code, 'CONTACT_UNAVAILABLE');
  assert.equal(sent.length, 1);
});

test('the same inbox can’t be filled by several accounts', async () => {
  const email = `busy.${process.pid}@example.test`;
  for (let i = 0; i < 4; i++) await (await member()).put('/safety/contact', { name: 'Meera', email }).expect(200);
  assert.equal((await (await member()).put('/safety/contact', { name: 'Meera', email }).expect(400)).body.error.code, 'CONTACT_UNAVAILABLE');
  assert.equal(sent.length, 4);
});

test('a replaced or unknown link says so, and own address or a failed email saves nothing', async () => {
  const m = await member();
  const { path } = await withContact(m, { answer: null });
  await m.del('/safety/contact').expect(200);
  await http.get(path).expect(404);
  await press(path, 'yes').expect(404);
  await http.get('/safety-contact/nope').expect(404);
  assert.equal((await m.put('/safety/contact', { name: 'Me', email: m.email }).expect(400)).body.error.code, 'CONTACT_SELF');
  emailProvider.send = async () => {
    throw new Error('mail server down');
  };
  assert.equal((await m.put('/safety/contact', { name: 'Meera', email: 'x@example.test' }).expect(400)).body.error.code, 'CONTACT_EMAIL_FAILED');
  assert.equal((await m.get('/safety/checkins')).body.data.contact, null);
});

test('names and places can’t carry links or markup into an email or the page', async () => {
  assert.equal(plain('Asha <b>x</b> https://evil.test/a evil.example/x www.a.b', 40), 'Asha b x /b');
  const m = await member({ name: 'Win at evil.com <i>' });
  const { path } = await withContact(m, { answer: null, name: 'A"><script>' });
  assert.ok(!/evil\.com|<script>/i.test(sent[0].subject + sent[0].text + sent[0].html));
  assert.ok(!/evil\.com|<script>/i.test((await http.get(path)).text));
});

test('times: only an accepted date in person, 30 minutes to 12 hours after it starts', async () => {
  const d = await dated();
  const after = (min) => new Date(d.startsAt.getTime() + min * MIN);
  await checkin(d.a, d.planId, after(10)).expect(400);
  await checkin(d.a, d.planId, after(13 * 60)).expect(400);
  const first = (await checkin(d.a, d.planId, after(120)).expect(200)).body.data;
  assert.deepEqual([first.status, first.activity, first.place, first.contactTold], ['scheduled', 'coffee', 'Cafe Aroma', false]);
  const again = (await checkin(d.a, d.planId, after(180)).expect(200)).body.data;
  assert.equal(again.checkinId, first.checkinId);
  assert.equal((await d.b.get('/safety/checkins')).body.data.checkins.length, 0); // the other member isn't told
  await checkin(await member(), d.planId, after(120)).expect(404);
  const video = await dated({ activity: 'video' });
  assert.equal((await checkin(video.a, video.planId, inMinutes(180)).expect(400)).body.error.code, 'CHECKIN_VIDEO');
  const waiting = await dated({ status: 'proposed' });
  await checkin(waiting.a, waiting.planId, inMinutes(180)).expect(404);
  await d.a.del(`/safety/checkins/${first.checkinId}`).expect(200);
  assert.equal((await d.a.get('/safety/checkins')).body.data.checkins.length, 0);
});

test('no answer: asked once, then the contact is emailed once, then told when all is well', async () => {
  const d = await dated();
  const { email } = await withContact(d.a);
  const { checkinId } = (await checkin(d.a, d.planId, inMinutes(120)).expect(200)).body.data;
  await checkinSweep();
  assert.equal(sent.length, 1); // only the invitation so far
  await age(checkinId, { due_at: inMinutes(-1) });
  await Promise.all([checkinSweep(), checkinSweep()]);
  assert.equal((await notices(d.a)).filter((n) => n.title === 'How did your date go?').length, 1);
  assert.equal((await d.a.get('/safety/checkins')).body.data.checkins[0].status, 'asked');
  assert.equal(sent.length, 1);
  await checkin(d.a, d.planId, inMinutes(240)).expect(409); // can't quietly postpone once asked

  await age(checkinId, { asked_at: inMinutes(-31) });
  await Promise.all([checkinSweep(), checkinSweep()]);
  await checkinSweep();
  assert.equal(sent.length, 2);
  const alert = sent[1];
  assert.equal(alert.to, email);
  assert.equal(alert.subject, 'Please check on Asha');
  assert.match(alert.text, /Coffee on .* at Cafe Aroma/);
  assert.ok(!alert.text.includes('Ravi')); // never the other member's name
  assert.ok(!alert.text.includes('see you')); // or their note
  assert.deepEqual((await d.a.get('/safety/checkins')).body.data.checkins.map((c) => [c.status, c.contactTold]), [['missed', true]]);

  assert.deepEqual((await d.a.post(`/safety/checkins/${checkinId}/answer`, { answer: 'safe' }).expect(200)).body.data, { status: 'safe', contactTold: true });
  assert.equal(sent[2].subject, 'Asha is safe');
  await d.a.post(`/safety/checkins/${checkinId}/answer`, { answer: 'safe' }).expect(200);
  assert.equal(sent.length, 3); // a second tap sends nothing
});

test('answering in time tells nobody', async () => {
  const d = await dated();
  await withContact(d.a);
  const { checkinId } = (await checkin(d.a, d.planId, inMinutes(120))).body.data;
  await age(checkinId, { due_at: inMinutes(-1) });
  await checkinSweep();
  await d.a.post(`/safety/checkins/${checkinId}/answer`, { answer: 'safe' }).expect(200);
  await checkinSweep(inMinutes(120));
  assert.equal(sent.length, 1);
  await (await member()).post(`/safety/checkins/${checkinId}/answer`, { answer: 'safe' }).expect(404);
});

test('"I need help" emails at once, and a failed email is retried until it goes', async () => {
  const d = await dated();
  await withContact(d.a);
  const { checkinId } = (await checkin(d.a, d.planId, inMinutes(120))).body.data;
  emailProvider.send = async () => {
    throw new Error('mail server down');
  };
  assert.deepEqual((await d.a.post(`/safety/checkins/${checkinId}/answer`, { answer: 'help' }).expect(200)).body.data, { status: 'help', contactTold: false });
  await checkinSweep();
  assert.equal((await d.a.get('/safety/checkins')).body.data.checkins[0].contactTold, false);
  emailProvider.send = deliver;
  await checkinSweep();
  assert.equal(sent.at(-1).subject, 'Asha asked for help');
  assert.equal((await d.a.get('/safety/checkins')).body.data.checkins[0].contactTold, true);
});

test('a contact who hasn’t said yes, or stopped, is never alerted', async () => {
  for (const answer of [null, 'no']) {
    const d = await dated();
    await withContact(d.a, { answer });
    const before = sent.length;
    const { checkinId } = (await checkin(d.a, d.planId, inMinutes(120))).body.data;
    assert.equal((await d.a.post(`/safety/checkins/${checkinId}/answer`, { answer: 'help' })).body.data.contactTold, false);
    await checkinSweep();
    assert.equal(sent.length, before);
  }
});

test('the other member can’t silence a check-in by calling off, unmatching or leaving', async () => {
  const d = await dated();
  await withContact(d.a);
  const { checkinId } = (await checkin(d.a, d.planId, inMinutes(120))).body.data;
  await checkin(d.b, d.planId, inMinutes(120)).expect(200);
  await d.b.post(`/conversations/${d.m.conversationId}/dates/${d.planId}/cancel`).expect(200);
  assert.equal((await d.b.get('/safety/checkins')).body.data.checkins.length, 0); // their own goes
  assert.deepEqual((await d.a.get('/safety/checkins')).body.data.checkins.map((c) => [c.status, c.calledOff]), [['scheduled', true]]);
  assert.ok((await notices(d.a)).some((n) => n.title === 'Your date was called off'));
  await prisma.tbl_message.deleteMany({ where: { conversation_id: d.m.conversationId } }); // what deleting the account does
  await age(checkinId, { status: 'asked', asked_at: inMinutes(-31), due_at: inMinutes(-40) });
  await checkinSweep();
  assert.match(sent.at(-1).text, /Cafe Aroma/);
});

test('switched off, or with nobody’s clock running: refused, and nothing is asked', async () => {
  const d = await dated();
  await prisma.tbl_app_setting.update({ where: { setting_key: 'safety.checkin_enabled' }, data: { value: 0 } });
  invalidateSettings();
  assert.equal((await d.a.get('/safety/checkins').expect(200)).body.data.available, false);
  assert.equal((await checkin(d.a, d.planId, inMinutes(120)).expect(403)).body.error.code, 'CHECKIN_OFF');
  await d.a.put('/safety/contact', { name: 'Meera', email: 'x@example.test' }).expect(403);
  assert.equal((await http.get('/api/v1/config')).body.data.features.dateCheckins, false);
});

test('export has the contact and check-ins; deletion and time remove them', async () => {
  const d = await dated();
  const { email, path } = await withContact(d.a);
  const { checkinId } = (await checkin(d.a, d.planId, inMinutes(120))).body.data;
  const data = await collectPersonalData(d.a.id);
  assert.equal(data.safetyContact.email, email);
  assert.deepEqual(data.dateCheckins.map((c) => [c.activity, c.place, c.status]), [['coffee', 'Cafe Aroma', 'scheduled']]);
  const r = await prisma.tbl_user_deletion_request.create({ data: { user_id: d.a.id, due_at: new Date(0), previous_status: 'active' } });
  await completeDeletion(r.request_id);
  assert.equal(await prisma.tbl_trusted_contact.count({ where: { user_id: d.a.id } }), 0);
  assert.equal(await prisma.tbl_date_checkin.count({ where: { checkin_id: BigInt(checkinId) } }), 0);
  await http.get(path).expect(404);

  const old = await dated();
  await withContact(old.a, { answer: null });
  await prisma.$executeRaw`UPDATE tbl_trusted_contact SET updated_date = now() - interval '31 days' WHERE user_id = ${old.a.id}`;
  await checkinSweep();
  assert.equal(await prisma.tbl_trusted_contact.count({ where: { user_id: old.a.id } }), 0);
});

test('the date in the email is in the member’s own time', () => {
  assert.equal(planLine({ activity: 'walk', startsAt: '2026-12-20T14:00:00Z', place: null, utcOffsetMinutes: 330 }).replace(/\s/g, ' '), 'A walk on Sun, 20 Dec, 7:30 pm (their local time)');
});

test('staff see totals, and whether alerts are stuck', async () => {
  const admin = await staff('moderator');
  const d = await dated();
  await withContact(d.a);
  const { checkinId } = (await checkin(d.a, d.planId, inMinutes(120))).body.data;
  await age(checkinId, { status: 'missed', due_at: inMinutes(-60) });
  await prisma.$executeRaw`UPDATE tbl_date_checkin SET updated_date = (now() at time zone 'utc') - interval '20 minutes' WHERE checkin_id = ${BigInt(checkinId)}`;
  const o = (await admin.get('/safety/checkins').expect(200)).body.data;
  assert.deepEqual([o.enabled, o.canEmail, o.checkins.missed, o.contactsNotTold], [true, true, 1, 1]);
  await checkinSweep();
  const after = (await admin.get('/safety/checkins')).body.data;
  assert.equal(after.contactsNotTold, 0);
  assert.ok(Date.now() - new Date(after.lastRunAt) < HOUR);
  assert.ok(!JSON.stringify(after).includes('Asha'));
  await (await staff('finance_operator')).get('/safety/checkins').expect(403);
});
