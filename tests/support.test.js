import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adminAgent, api, onboardedMember, prisma } from './helpers.js';

const S = '/api/v1/support';

describe('Support and grievances (FR-ACC-05/06)', () => {
  it('a grievance gets a reference, an acknowledgement deadline and staff replies the member can read', async () => {
    const m = await onboardedMember();
    const meta = (await m.api.get(`${S}/meta`).expect(200)).body.data;
    assert.ok(meta.categories.some((c) => c.key === 'grievance'));
    assert.ok(meta.grievanceOfficer.name);

    const short = await m.api.post(`${S}/tickets`).send({ category: 'grievance', subject: 'Hi', message: 'short' });
    assert.equal(short.status, 400);

    const t = (await m.api.post(`${S}/tickets`).send({ category: 'grievance', subject: 'My report was ignored', message: 'I reported a fake profile last week and it is still visible.' }).expect(201)).body.data;
    assert.match(t.reference, /^ZN-\d{6}$/);
    assert.equal(t.messages.length, 1);
    assert.equal(t.messages[0].from, 'member');
    const row = await prisma.tbl_support_ticket.findUnique({ where: { ticket_id: BigInt(t.ticketId) } });
    assert.ok(row.ack_due_at - row.created_date <= 24 * 3_600_000 + 1000);
    assert.ok(row.due_at - row.created_date >= 15 * 86_400_000 - 1000);

    const mod = await adminAgent('moderator');
    assert.equal((await mod.get('/admin/v1/support/tickets')).status, 403);
    const agent = await adminAgent('support_agent');
    const queue = (await agent.get('/admin/v1/support/tickets?category=grievance').expect(200)).body.data;
    const item = queue.items.find((i) => i.ticketId === t.ticketId);
    assert.equal(item.firstResponseAt, null);
    assert.equal(queue.openByCategory.grievance >= 1, true);

    await agent.post(`/admin/v1/support/tickets/${t.ticketId}/assign`).send({}).expect(200);
    await agent.post(`/admin/v1/support/tickets/${t.ticketId}/reply`).send({ body: 'Thanks, we are looking into it and will update you within 2 days.' }).expect(200);
    const detail = (await agent.get(`/admin/v1/support/tickets/${t.ticketId}`).expect(200)).body.data;
    assert.equal(detail.status, 'waiting_on_member');
    assert.ok(detail.firstResponseAt);
    assert.equal(detail.messages[1].from, 'staff');

    const seen = (await m.api.get(`${S}/tickets/${t.ticketId}`).expect(200)).body.data;
    assert.equal(seen.messages[1].from, 'support');
    assert.equal(seen.messages[1].staffName, undefined, 'staff are not named to members');
    const notice = await prisma.tbl_notification.findFirst({ where: { user_id: BigInt(m.userId), deep_link: `zuneio://support/${t.ticketId}` } });
    assert.ok(notice);

    const noResolution = await agent.post(`/admin/v1/support/tickets/${t.ticketId}/status`).send({ status: 'resolved' });
    assert.equal(noResolution.status, 400);
    await agent.post(`/admin/v1/support/tickets/${t.ticketId}/status`).send({ status: 'resolved', resolution: 'Profile removed after review.' }).expect(200);
    // A member reply reopens a resolved request; closing ends it.
    const reopened = (await m.api.post(`${S}/tickets/${t.ticketId}/messages`).send({ message: 'Thank you, but there is another one.' }).expect(200)).body.data;
    assert.equal(reopened.status, 'in_progress');
    await m.api.post(`${S}/tickets/${t.ticketId}/close`).send().expect(200);
    const closed = await m.api.post(`${S}/tickets/${t.ticketId}/messages`).send({ message: 'One more thing' });
    assert.equal(closed.status, 409);

    const other = await onboardedMember();
    assert.equal((await other.api.get(`${S}/tickets/${t.ticketId}`)).status, 404);
  });

  it('help articles are public and managed in Master data', async () => {
    const articles = (await api().get('/api/v1/help/articles').expect(200)).body.data;
    assert.ok(articles.length >= 5);
    assert.ok(articles.some((a) => a.title === 'How do I delete my account?'));
    const admin = await adminAgent('administrator');
    const list = (await admin.get('/admin/v1/masters/help_articles').expect(200)).body.data;
    assert.ok(list.items.length >= 5);
    const created = (await admin.post('/admin/v1/masters/help_articles').send({ title: 'Can I use Zuneio abroad?', category: 'Help', body: 'Yes. Discover shows people near wherever you are.' }).expect(201)).body.data;
    assert.ok((await api().get('/api/v1/help/articles').expect(200)).body.data.some((a) => a.id === created.id));
  });

  it('suspended members can still reach support and their data rights', async () => {
    const m = await onboardedMember();
    await prisma.tbl_user_master.update({ where: { user_id: BigInt(m.userId) }, data: { suspended_until: new Date(Date.now() + 86_400_000) } });
    assert.equal((await m.api.get('/api/v1/me')).status, 403);
    await m.api.post(`${S}/tickets`).send({ category: 'account', subject: 'Why am I suspended?', message: 'I would like to understand my suspension.' }).expect(201);
    await m.api.get('/api/v1/me/account/consents').expect(200);
    await m.api.post('/api/v1/me/account/exports').send().expect(202);
  });
});
