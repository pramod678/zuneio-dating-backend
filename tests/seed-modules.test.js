import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { adminAgent, baseUrl, onboardedMember, prisma } from './helpers.js';

// Runs the development scripts as separate processes, against this suite's server and database.
const exec = promisify(execFile);
const script = (file, args, env = {}) => exec(process.execPath, [file, ...args], { env: { ...process.env, PUBLIC_BASE_URL: baseUrl, ...env } });
const KOHIMA = { latitude: 25.6747, longitude: 94.1086 }; // no other test uses this area
const demo = { email: { endsWith: '@example.test' } };

/** Row counts that a second run must leave unchanged. */
async function snapshot() {
  const [likes, matches, messages, reports, tickets, verifications, transactions, enforcements, appeals, cities, lookups, notifications, calls] = await Promise.all([
    prisma.tbl_user_like.count(),
    prisma.tbl_match_master.count(),
    prisma.tbl_message.count(),
    prisma.tbl_user_report.count(),
    prisma.tbl_support_ticket.count(),
    prisma.tbl_user_verification.count(),
    prisma.tbl_payment_transaction.count(),
    prisma.tbl_enforcement_action.count(),
    prisma.tbl_moderation_appeal.count(),
    prisma.tbl_city_master.count(),
    prisma.tbl_user_lookup.count(),
    prisma.tbl_notification.count(),
    prisma.tbl_call.count(),
  ]);
  return { likes, matches, messages, reports, tickets, verifications, transactions, enforcements, appeals, cities, lookups, notifications, calls };
}

describe('Module demo data (development only)', () => {
  it('fills every module around your account through the real API, and re-running adds nothing', async () => {
    await adminAgent('super_admin'); // staff decisions are made as the first active administrator
    const you = await onboardedMember({ gender: 'man', genderPreferences: ['woman'], location: KOHIMA });
    await script('prisma/seed-demo.js', ['--near', you.userId]);

    const run = await script('prisma/seed-modules.js', [you.userId]);
    assert.doesNotMatch(run.stdout, /✗/, run.stdout + run.stderr);
    for (const module of ['Profiles', 'Growth', 'Verification', 'Billing', 'Discovery', 'Chat', 'Calls', 'Safety', 'Support', 'Account', 'Notifications']) {
      assert.match(run.stdout, new RegExp(`✓ ${module}`), run.stdout);
    }
    const yourId = BigInt(you.userId);

    // ── What you see in the app (as yourself, through the API)
    const likes = (await you.api.get('/api/v1/discovery/likes-received').expect(200)).body.data;
    assert.equal(likes.count, 3, 'three people like you');
    const matches = (await you.api.get('/api/v1/matches').expect(200)).body.data.items;
    assert.equal(matches.length, 5);

    const inbox = (await you.api.get('/api/v1/conversations').expect(200)).body.data;
    assert.ok(inbox.items.length >= 5, 'new matches are listed with the chats');
    assert.ok(inbox.unreadTotal >= 2, 'the opener and the new message arrive unread');
    const withHistory = [];
    for (const c of inbox.items) {
      const items = (await you.api.get(`/api/v1/conversations/${c.conversationId}/messages`).expect(200)).body.data.items;
      if (items.length) withHistory.push(items.map((m) => m.body));
    }
    const bodies = withHistory.flat();
    assert.ok(bodies.includes('Saturday works! There’s a nice café near the park – 4 pm?'), 'messages decrypt in the app');
    assert.ok(bodies.includes('Deal. Saturday afternoon work for you?'), 'your side of the chat is readable too');
    assert.ok(withHistory.some((b) => b.length >= 7), 'one ongoing conversation');
    assert.ok(await prisma.tbl_message.count({ where: { safety_flags: { isEmpty: false }, conversation: { match: { OR: [{ user_low_id: yourId }, { user_high_id: yourId }] } } } }), 'a flagged message');
    assert.equal(await prisma.tbl_conversation.count({ where: { muted_user_ids: { has: yourId } } }), 1, 'one muted chat');

    // Call history shows in the chats, worded for you.
    const callEntries = withHistory.flat().filter((b) => /call/.test(b));
    assert.ok(callEntries.some((b) => /^Video call · 4:12$/.test(b)), callEntries.join(' | '));
    assert.ok(callEntries.includes('Missed voice call'));
    assert.ok(callEntries.includes('Voice call · No answer'));
    assert.equal(await prisma.tbl_call.count({ where: { OR: [{ caller_user_id: yourId }, { callee_user_id: yourId }] } }), 3);
    assert.equal((await you.api.get('/api/v1/calls/active').expect(200)).body.data.call, null, 'no call left ringing');

    const tickets = (await you.api.get('/api/v1/support/tickets').expect(200)).body.data;
    const ticketList = Array.isArray(tickets) ? tickets : tickets.items;
    assert.deepEqual(ticketList.map((t) => t.status).sort(), ['open', 'resolved', 'waiting_on_member']);
    assert.equal((await you.api.get('/api/v1/me/blocks').expect(200)).body.data.length ?? (await you.api.get('/api/v1/me/blocks')).body.data.items.length, 1);
    const invite = (await you.api.get('/api/v1/growth/invite').expect(200)).body.data;
    assert.equal(invite.used, 1, 'a demo member joined with your invite');
    const notifications = (await you.api.get('/api/v1/notifications').expect(200)).body.data.items;
    const categories = new Set(notifications.map((n) => n.category));
    for (const c of ['match', 'message', 'account', 'safety']) assert.ok(categories.has(c), `a ${c} notification`);

    // Verified badges reach your Discover feed and matches.
    assert.equal(await prisma.tbl_user_master.count({ where: { ...demo, photo_verified_at: { not: null } } }), 4);

    // ── Queues in the admin console
    assert.equal(await prisma.tbl_user_verification.count({ where: { user: demo, status: 'pending' } }), 2);
    assert.equal(await prisma.tbl_user_verification.count({ where: { user: demo, status: 'rejected' } }), 1);
    assert.ok((await prisma.tbl_moderation_case.count({ where: { subject: demo, status: { in: ['open', 'in_review', 'escalated'] } } })) >= 3);
    assert.equal(await prisma.tbl_moderation_appeal.count({ where: { user: demo, status: 'pending' } }), 1);
    assert.equal(await prisma.tbl_enforcement_action.count({ where: { user: demo, action_type: 'permanent_ban', approval_status: 'pending_approval' } }), 1);
    assert.equal(await prisma.tbl_enforcement_action.count({ where: { user: demo, action_type: 'temporary_restriction', appeal: { isNot: null } } }), 1, 'a restriction under appeal');
    assert.equal(await prisma.tbl_enforcement_action.count({ where: { user: demo, action_type: 'warning' } }), 1);
    assert.equal(await prisma.tbl_refund_request.count({ where: { status: 'pending', transaction: { user: demo } } }), 1);
    assert.ok((await prisma.tbl_payment_transaction.count({ where: { user: demo } })) >= 4);
    assert.equal(await prisma.tbl_user_subscription.count({ where: { user: demo, status: 'active' } }), 2);
    assert.equal(await prisma.tbl_user_boost.count({ where: { user: demo, ends_at: { gt: new Date() } } }), 1);
    assert.equal(await prisma.tbl_profile_media.count({ where: { user: demo, moderation_status: 'pending_review' } }), 1);
    assert.equal(await prisma.tbl_support_ticket.count({ where: { user: demo } }), 2);
    assert.equal(await prisma.tbl_data_export.count({ where: { user: demo } }), 1);
    assert.equal(await prisma.tbl_user_master.count({ where: { ...demo, account_status: 'deactivated' } }), 1);
    assert.ok((await prisma.tbl_city_master.count()) >= 5);
    assert.ok((await prisma.tbl_city_waitlist.findUnique({ where: { user_id: yourId }, include: { city: true } })).city.status === 'open', 'your area is an open city');
    const demoIds = (await prisma.tbl_user_master.findMany({ where: demo, select: { user_id: true } })).map((u) => u.user_id);
    const withLifestyle = await prisma.tbl_user_lookup.groupBy({ by: ['user_id'], where: { user_id: { in: demoIds } } });
    assert.equal(withLifestyle.length, demoIds.length, 'every demo member has lifestyle details');

    // ── Re-running is a no-op
    const before = await snapshot();
    const again = await script('prisma/seed-modules.js', [you.userId]);
    assert.doesNotMatch(again.stdout, /✗/, again.stdout + again.stderr);
    assert.deepEqual(await snapshot(), before);

    // The tool's sessions end with each action.
    assert.equal(await prisma.tbl_user_session.count({ where: { device_id: 'demo-tools', revoked_at: null } }), 0);
    // It never signs in as you.
    assert.equal(await prisma.tbl_user_session.count({ where: { user_id: yourId, device_id: 'demo-tools' } }), 0);
  });

  it('refuses to run in production', async () => {
    await assert.rejects(script('prisma/seed-modules.js', ['1'], { NODE_ENV: 'production' }), (err) => err.code === 1 && /development only/.test(err.stderr));
  });
});
