import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adminAgent, matchedPair, prisma } from './helpers.js';

describe('Break-glass message access (SRS §4)', () => {
  it('needs the permission, an open case, a reason and a time limit, and audits every read', async () => {
    const { a, b, conversationId } = await matchedPair();
    await a.api.post(`/api/v1/conversations/${conversationId}/messages`).send({ body: 'Send me your bank details' }).expect(201);
    await b.api.post('/api/v1/reports').send({ reportedUserId: a.userId, contentType: 'profile', reasonCode: 'scam' }).expect(201);
    const kase = await prisma.tbl_moderation_case.findFirst({ where: { subject_user_id: BigInt(a.userId) }, orderBy: { case_id: 'desc' } });
    const base = `/admin/v1/moderation/cases/${kase.case_id}`;

    const moderator = await adminAgent('moderator');
    assert.equal((await moderator.post(`${base}/break-glass`).send({ reason: 'Checking scam report', minutes: 15 })).status, 403);
    const support = await adminAgent('support_agent');
    assert.equal((await support.get(`${base}/conversations`)).status, 403);

    const lead = await adminAgent('ts_lead');
    assert.equal((await lead.get(`${base}/conversations`)).body.error.code, 'BREAK_GLASS_REQUIRED');
    assert.equal((await lead.post(`${base}/break-glass`).send({ reason: 'short', minutes: 15 })).status, 400);
    assert.equal((await lead.post(`${base}/break-glass`).send({ reason: 'Verifying the scam report', minutes: 600 })).status, 400);
    const grant = (await lead.post(`${base}/break-glass`).send({ reason: 'Verifying the scam report', minutes: 15 }).expect(201)).body.data;
    assert.ok(new Date(grant.expiresAt) > new Date());

    const convs = (await lead.get(`${base}/conversations`).expect(200)).body.data.items;
    assert.equal(convs[0].conversationId, conversationId);
    const msgs = (await lead.get(`${base}/conversations/${conversationId}/messages`).expect(200)).body.data.items;
    assert.equal(msgs[0].body, 'Send me your bank details');
    assert.equal(msgs[0].fromSubject, true);

    const audits = await prisma.tbl_audit_log.findMany({ where: { actor_id: BigInt(lead.adminId), action: { startsWith: 'messages.break_glass' } } });
    assert.deepEqual(audits.map((x) => x.action).sort(), ['messages.break_glass_opened', 'messages.break_glass_read']);
    assert.equal(audits.find((x) => x.action === 'messages.break_glass_opened').reason, 'Verifying the scam report');

    await lead.post(`${base}/action`).send({ decision: 'warning', reasonCode: 'scam' }).expect(200);
    assert.equal((await lead.get(`${base}/conversations`)).body.error.code, 'BREAK_GLASS_REQUIRED', 'access ends when the case closes');
    assert.equal((await lead.post(`${base}/break-glass`).send({ reason: 'Looking again after close', minutes: 15 })).body.error.code, 'CASE_NOT_OPEN');
  });
});
