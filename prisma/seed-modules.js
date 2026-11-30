/**
 * DEV ONLY: fills every module with linked demo activity around your account, so each screen in
 * the app and the admin console has something to show and test.
 *
 *   npm run db:seed:modules -- <you>        <you>: the phone number, email or user ID you sign in with
 *
 * Needs the demo members (`npm run db:seed:demo -- --near <you>`) and the running API (`npm run dev`).
 *
 * How it works
 * • Demo members act through the running API, as `npm run demo` does: likes, matches, messages,
 *   reports, appeals, selfies, purchases and invites go through the real rules, encryption,
 *   notifications and realtime delivery. Each session is revoked straight after.
 * • Staff decisions (verification, enforcement, refunds, support replies) call the same services the
 *   admin console uses, as the first super administrator.
 * • Your side is never signed in as. What you "did" (a like, replies in two chats, one block and one
 *   report) is written as data, with messages sealed by the app's own encryption.
 * • Only seeded demo members (@example.test) are ever acted as. Re-running adds only what is missing.
 */
import { DEMO_EMAIL_DOMAIN, findAccount } from './demo-support.js'; // first: refuses production
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import ngeohash from 'ngeohash';
import { env } from '../src/config/env.js';
import { prisma } from '../src/common/prisma.js';
import { redis } from '../src/common/redis.js';
import { sealText } from '../src/common/crypto.js';
import { issueSession, revokeSession } from '../src/modules/auth/auth.service.js';
import { candidateWhere } from '../src/modules/discovery/discovery.service.js';
import { cellDistanceKm } from '../src/modules/discovery/geo.js';
import { messageContext } from '../src/modules/chat/message.codec.js';
import { blockUser, createReport } from '../src/modules/safety/safety.service.js';
import { createTicket, setTicketStatus, staffReply } from '../src/modules/support/support.service.js';
import { decide as decideVerification } from '../src/modules/verification/verification.service.js';
import { requestRefund } from '../src/modules/billing/billing.service.js';
import { assignCity, cityCenterGeohash, createCohortCode, memberInvite } from '../src/modules/growth/growth.service.js';
import { issueEnforcement } from '../src/modules/admin/enforcement.service.js';
import { ROLES } from '../src/modules/admin/permissions.js';
import { notify } from '../src/modules/notifications/notifications.service.js';
import { closeQueue } from '../src/jobs/queue.js';
import { devPurchaseToken } from '../src/providers/billing/devBilling.js';
import { localStorage } from '../src/providers/storage/localStorage.js';
import { portraitSvg, seededRandom } from './demo-art.js';

class Stop extends Error {}

const HOUR = 3_600_000;
const ago = (hours) => new Date(Date.now() - hours * HOUR);
const demoWhere = { email: { endsWith: DEMO_EMAIL_DOMAIN } };
const results = [];

/** One line per module in the summary; a failing module is reported and the others still run. */
async function section(name, fn) {
  try {
    const note = await fn();
    results.push({ name, ok: true, note: note ?? 'done' });
  } catch (err) {
    results.push({ name, ok: false, note: err instanceof Stop ? err.message : (err.stack ?? String(err)) });
  }
}

// ───────────────────────────────────────────── acting as a demo member

/** Runs `fn(call)` with a short-lived session for a demo member; the session is revoked afterwards. */
async function asMember(member, fn) {
  if (!member.email?.endsWith(DEMO_EMAIL_DOMAIN)) throw new Error('Refusing to act as a non-demo account');
  const session = await issueSession(member.user_id, { deviceId: 'demo-tools', deviceName: 'Demo tools (development)', platform: 'dev' });
  const call = async (method, path, body, { idempotencyKey } = {}) => {
    const res = await fetch(`${env.PUBLIC_BASE_URL}/api/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Stop(`${member.profile?.display_name ?? member.user_id}: ${method} ${path} → ${json.error?.message ?? `HTTP ${res.status}`}`);
    return json.data;
  };
  try {
    return await fn(call);
  } finally {
    await revokeSession(member.user_id, BigInt(jwt.decode(session.accessToken).sid), 'demo_tools');
  }
}

const name = (m) => m.profile.display_name;

/**
 * Local-storage upload links are built from the API's own PUBLIC_BASE_URL; send them to the API this
 * script talks to (they differ when a test server runs beside `npm run dev`). Cloud links are kept.
 */
function uploadTarget(url) {
  const u = new URL(url);
  return u.pathname.startsWith('/dev-storage/') ? `${env.PUBLIC_BASE_URL}${u.pathname}` : url;
}

async function demoJpeg(seed, gender) {
  return sharp(Buffer.from(portraitSvg(seededRandom(seed), { gender }))).jpeg({ quality: 82 }).toBuffer();
}

// ───────────────────────────────────────────── cast

/**
 * Splits the demo members into roles. Members who fit your preferences (and you theirs) become
 * your matches and admirers, so they show up for you; the rest fill the safety, staff and growth
 * queues. Roles follow the user ID order, so re-runs pick the same people.
 */
async function cast(you) {
  const youLiked = new Set((await prisma.tbl_user_like.findMany({ where: { actor_user_id: you.user_id } })).map((l) => l.actor_user_id + ':' + l.target_user_id));
  const include = { profile: true, preference: true, location_cell: true };
  const fits = (
    await prisma.tbl_user_master.findMany({ where: { AND: [candidateWhere(you), demoWhere] }, include, orderBy: { user_id: 'asc' } })
  ).filter((c) => cellDistanceKm(you.location_cell.geohash, c.location_cell.geohash) <= Math.min(you.preference.distance_km, c.preference.distance_km));
  // Demo members you're already matched with keep their roles, in the order the matches were made,
  // even if your Discover filters have changed since (they no longer need to "fit"). Then those you
  // liked, then everyone else who fits.
  const matchRows = await prisma.tbl_match_master.findMany({ where: { OR: [{ user_low_id: you.user_id }, { user_high_id: you.user_id }] }, orderBy: { match_id: 'asc' } });
  const matchedOrder = matchRows.map((m) => (m.user_low_id === you.user_id ? m.user_high_id : m.user_low_id));
  const matchedIds = new Set(matchedOrder);
  const matchedDemo = await prisma.tbl_user_master.findMany({ where: { ...demoWhere, user_id: { in: matchedOrder } }, include });
  const rank = new Map(matchedOrder.map((id, i) => [id, i]));
  matchedDemo.sort((a, b) => rank.get(a.user_id) - rank.get(b.user_id));
  const fresh = fits.filter((m) => !matchedIds.has(m.user_id));
  const likedByYou = (m) => youLiked.has(`${you.user_id}:${m.user_id}`);
  const pool = [...matchedDemo, ...fresh.filter(likedByYou), ...fresh.filter((m) => !likedByYou(m))];
  const matchers = pool.slice(0, 5);
  const admirers = pool.slice(5, 8);
  const used = new Set(pool.slice(0, 8).map((m) => m.user_id));
  const others = (await prisma.tbl_user_master.findMany({ where: { ...demoWhere, user_id: { notIn: [...used] } }, include, orderBy: { user_id: 'asc' } })).filter(
    (m) => m.account_status !== 'deleted',
  );
  return { matchers, admirers, others, all: [...pool, ...others] };
}

async function superAdmin() {
  const admin = await prisma.tbl_admin_user.findFirst({ where: { status: 'active' }, orderBy: { admin_id: 'asc' } });
  if (!admin) throw new Stop('No administrator found. Run `npm run db:seed` first.');
  return { admin, permissions: new Set(ROLES.super_admin.permissions) };
}

// ───────────────────────────────────────────── modules

/** Lifestyle details (languages, drinking, …) on every demo member, chosen through the API. */
async function lifestyle(members) {
  let added = 0;
  for (const m of members) {
    if (await prisma.tbl_user_lookup.count({ where: { user_id: m.user_id } })) continue;
    const rng = seededRandom(31_337 * Number(m.user_id));
    await asMember(m, async (call) => {
      const lists = await call('GET', '/lookups');
      const selections = {};
      for (const list of Array.isArray(lists) ? lists : (lists.items ?? lists.lists ?? [])) {
        if (!list.options?.length) continue;
        const shuffled = [...list.options].sort(() => rng() - 0.5);
        const count = list.selection === 'multi' ? Math.min(list.max ?? 1, 1 + Math.floor(rng() * 2)) : 1;
        selections[list.type] = shuffled.slice(0, count).map((o) => o.code);
      }
      await call('PUT', '/me/lookups', { selections });
    });
    added += 1;
  }
  return `${added} member(s) given lifestyle details`;
}

/** Launch cities (gating is left as it is), everyone placed in their city, invite codes. */
async function growth(you, cast_, admin) {
  const centre = you.location_cell ? ngeohash.decode(you.location_cell.geohash) : null;
  const cities = [
    // Your area opens first, so nothing you see changes if gating is ever switched on.
    ...(centre ? [{ name: 'Your area', state: 'Demo', lat: centre.latitude, lon: centre.longitude, status: 'open', radius: 45 }] : []),
    { name: 'Bengaluru', state: 'Karnataka', lat: 12.9716, lon: 77.5946, status: 'open', radius: 40 },
    { name: 'Mumbai', state: 'Maharashtra', lat: 19.076, lon: 72.8777, status: 'waitlist', radius: 40 },
    { name: 'Pune', state: 'Maharashtra', lat: 18.5204, lon: 73.8567, status: 'waitlist', radius: 30 },
    { name: 'Hyderabad', state: 'Telangana', lat: 17.385, lon: 78.4867, status: 'waitlist', radius: 35 },
  ];
  let created = 0;
  for (const c of cities) {
    const existing = await prisma.tbl_city_master.findFirst({ where: { name: c.name, state_name: c.state } });
    if (existing) continue;
    await prisma.tbl_city_master.create({
      data: {
        name: c.name,
        state_name: c.state,
        center_geohash: cityCenterGeohash(c.lat, c.lon),
        radius_km: c.radius,
        status: c.status,
        opened_at: c.status === 'open' ? ago(24 * 30) : null,
        launch_threshold: 500,
        created_by: admin.admin_id,
      },
    });
    created += 1;
  }
  for (const m of [you, ...cast_.all]) if (m.location_cell) await assignCity(m.user_id, m.location_cell.geohash);

  const yourCity = await prisma.tbl_city_waitlist.findUnique({ where: { user_id: you.user_id } });
  if (!(await prisma.tbl_invite_code.findUnique({ where: { code: 'DEMOLAUNCH' } }))) {
    await createCohortCode(admin, { code: 'DEMOLAUNCH', label: 'Demo launch cohort', maxUses: 200, cityId: yourCity?.city_id ?? null });
  }

  // Your personal invite, used by one demo member.
  const invite = await memberInvite(you.user_id);
  const redeemer = cast_.others[13];
  let redeemed = 'no member left to redeem your invite';
  if (redeemer) {
    if (!(await prisma.tbl_invite_redemption.findUnique({ where: { user_id: redeemer.user_id } }))) {
      await asMember(redeemer, (call) => call('POST', '/growth/invites/redeem', { code: invite.code }));
    }
    redeemed = `${name(redeemer)} joined with your invite ${invite.code}`;
  }
  return `${created} city/cities added; members placed in their city; ${redeemed}`;
}

/** Photo verification through the real selfie flow: approved, waiting for review and rejected. */
async function verification(cast_, admin) {
  const plan = [
    [cast_.matchers[0], 'approve'],
    [cast_.matchers[2], 'approve'],
    [cast_.admirers[0], 'approve'],
    [cast_.admirers[1], 'approve'],
    [cast_.others[0], 'pending'],
    [cast_.others[1], 'pending'],
    [cast_.others[2], 'reject'],
  ].filter(([m]) => m);
  const done = { approve: 0, pending: 0, reject: 0 };
  for (const [m, outcome] of plan) {
    const tried = await prisma.tbl_user_verification.count({ where: { user_id: m.user_id, status: { in: ['pending', 'approved', 'rejected'] } } });
    const fresh = await prisma.tbl_user_master.findUnique({ where: { user_id: m.user_id } });
    if (tried || fresh.photo_verified_at) continue;
    const selfie = await demoJpeg(9_001 * Number(m.user_id), m.profile.gender);
    const id = await asMember(m, async (call) => {
      const started = await call('POST', '/me/verification', { mimeType: 'image/jpeg', sizeBytes: selfie.length });
      const up = await fetch(uploadTarget(started.upload.url), { method: started.upload.method ?? 'PUT', headers: started.upload.headers, body: selfie });
      if (!up.ok) throw new Stop(`${name(m)}: selfie upload failed (HTTP ${up.status})`);
      const verificationId = started.verificationId ?? started.id;
      await call('POST', `/me/verification/${verificationId}/submit`);
      return verificationId;
    });
    if (outcome !== 'pending') await decideVerification(admin, BigInt(id), outcome === 'approve' ? { decision: 'approve' } : { decision: 'reject', reason: 'face_not_visible' });
    done[outcome] += 1;
  }
  return `${done.approve} verified, ${done.pending} waiting for review, ${done.reject} rejected`;
}

/** Store purchases on the dev billing platform, a running Boost and a refund awaiting approval. */
async function billing(cast_, admin) {
  const plan = [
    [cast_.admirers[1], 'zuneio.premium.monthly'],
    [cast_.matchers[0], 'zuneio.gold.monthly'],
    [cast_.others[0], 'zuneio.superlike.5'],
    [cast_.others[2], 'zuneio.boost.5'],
  ].filter(([m]) => m);
  let bought = 0;
  for (const [m, sku] of plan) {
    if (await prisma.tbl_payment_transaction.count({ where: { user_id: m.user_id } })) continue;
    await asMember(m, async (call) => {
      await call('POST', '/purchases/verify', { platform: 'dev', productId: sku, purchaseToken: devPurchaseToken(sku) });
      if (sku.startsWith('zuneio.boost')) await call('POST', '/me/boosts');
    });
    bought += 1;
  }
  let refund = 'no refund';
  const buyer = cast_.others[0];
  if (buyer) {
    const t = await prisma.tbl_payment_transaction.findFirst({ where: { user_id: buyer.user_id, status: 'completed' }, orderBy: { transaction_id: 'asc' } });
    if (t && !(await prisma.tbl_refund_request.count({ where: { transaction_id: t.transaction_id } }))) {
      await requestRefund(admin, t.transaction_id, 'Demo: member says the Super Likes were bought by mistake');
    }
    refund = 'refund request waiting for approval';
  }
  return `${bought} purchase(s); ${refund}`;
}

/** Matches (through real mutual likes) and people who like you. */
async function likesAndMatches(you, cast_) {
  const out = { matches: 0, admirers: 0 };
  for (const [i, m] of cast_.matchers.entries()) {
    // Your half of the match, as data (you are never signed in as).
    await prisma.tbl_user_like.upsert({
      where: { actor_user_id_target_user_id: { actor_user_id: you.user_id, target_user_id: m.user_id } },
      create: { actor_user_id: you.user_id, target_user_id: m.user_id, action_type: 'like', created_date: ago(30 + i) },
      update: {},
    });
    if (await prisma.tbl_user_like.findUnique({ where: { actor_user_id_target_user_id: { actor_user_id: m.user_id, target_user_id: you.user_id } } })) continue;
    // Their like completes the match through the real discovery service.
    const r = await asMember(m, (call) => call('POST', '/discovery/action', { targetUserId: you.user_id.toString(), action: i === 3 ? 'super_like' : 'like' }));
    if (r.matched) out.matches += 1;
  }
  for (const [i, m] of cast_.admirers.entries()) {
    if (await prisma.tbl_user_like.findUnique({ where: { actor_user_id_target_user_id: { actor_user_id: m.user_id, target_user_id: you.user_id } } })) continue;
    await asMember(m, (call) => call('POST', '/discovery/action', { targetUserId: you.user_id.toString(), action: i === 1 ? 'super_like' : 'like' }));
    out.admirers += 1;
  }
  return `${out.matches} new match(es), ${out.admirers} new like(s) for you`;
}

async function conversationWith(you, member) {
  const [low, high] = you.user_id < member.user_id ? [you.user_id, member.user_id] : [member.user_id, you.user_id];
  return prisma.tbl_match_master.findUnique({ where: { user_low_id_user_high_id: { user_low_id: low, user_high_id: high } }, include: { conversation: true } });
}

/** Writes an earlier exchange directly (sealed like the app does), oldest first. */
async function writeHistory(conversationId, lines) {
  let last;
  for (const { from, text, at, read } of lines) {
    last = await prisma.tbl_message.create({
      data: {
        conversation_id: conversationId,
        sender_user_id: from,
        body_enc: sealText(text, messageContext(conversationId)),
        created_date: at,
        delivered_at: at,
        read_at: read ? new Date(at.getTime() + 5 * 60_000) : null,
      },
    });
  }
  if (last) await prisma.tbl_conversation.update({ where: { conversation_id: conversationId }, data: { last_message_at: last.created_date } });
}

/** Five chats in different states: an ongoing one, an unread opener, a fresh match, a muted chat and a flagged message. */
async function chats(you, cast_) {
  const [m0, m1, m2, m3, m4] = cast_.matchers;
  const notes = [];
  const id = () => crypto.randomBytes(12).toString('base64url');

  if (m0) {
    const match = await conversationWith(you, m0);
    const c = match?.conversation;
    if (c && !(await prisma.tbl_message.count({ where: { conversation_id: c.conversation_id } }))) {
      await prisma.tbl_match_master.update({ where: { match_id: match.match_id }, data: { matched_at: ago(50) } });
      const me = you.user_id;
      const them = m0.user_id;
      await writeHistory(c.conversation_id, [
        { from: them, text: `Hi! I saw you like ${'travelling'} too. Where was your last trip?`, at: ago(48), read: true },
        { from: me, text: 'Hey! Rishikesh last month – rafting and way too much chai. You?', at: ago(47.5), read: true },
        { from: them, text: 'Ha, same chai problem here. I went to Jaipur for the lit fest.', at: ago(47), read: true },
        { from: me, text: 'That sounds amazing. Any book recommendations from it?', at: ago(46), read: true },
        { from: them, text: 'Loads! I’ll bring a list if we grab coffee sometime 😊', at: ago(26), read: true },
        { from: me, text: 'Deal. Saturday afternoon work for you?', at: ago(25), read: true },
      ]);
      // And a new one now, through the API: arrives unread, with a notification.
      await asMember(m0, (call) =>
        call('POST', `/conversations/${c.conversation_id}/messages`, { body: 'Saturday works! There’s a nice café near the park – 4 pm?', clientMessageId: id() }),
      );
      notes.push(`${name(m0)}: ongoing chat with a new unread message`);
    }
  }
  if (m1) {
    const c = (await conversationWith(you, m1))?.conversation;
    if (c && !(await prisma.tbl_message.count({ where: { conversation_id: c.conversation_id } }))) {
      await asMember(m1, (call) => call('POST', `/conversations/${c.conversation_id}/messages`, { body: 'Hi! Your profile made me smile. What are you up to this weekend?', clientMessageId: id() }));
      notes.push(`${name(m1)}: sent you an opener`);
    }
  }
  if (m2) notes.push(`${name(m2)}: new match, no messages yet`);
  if (m3) {
    const c = (await conversationWith(you, m3))?.conversation;
    if (c && !(await prisma.tbl_message.count({ where: { conversation_id: c.conversation_id } }))) {
      await writeHistory(c.conversation_id, [
        { from: m3.user_id, text: 'Hello! Coffee or chai?', at: ago(20), read: true },
        { from: you.user_id, text: 'Chai, always. You?', at: ago(19), read: true },
        { from: m3.user_id, text: 'Filter coffee loyalist, sorry 😄', at: ago(18), read: false },
      ]);
      await prisma.tbl_conversation.update({ where: { conversation_id: c.conversation_id }, data: { muted_user_ids: { set: [you.user_id] } } });
      notes.push(`${name(m3)}: short chat, muted by you`);
    }
  }
  if (m4) {
    const c = (await conversationWith(you, m4))?.conversation;
    if (c && !(await prisma.tbl_message.count({ where: { conversation_id: c.conversation_id } }))) {
      // Asks to move off the app with a number: the chat safety check flags it.
      await asMember(m4, (call) =>
        call('POST', `/conversations/${c.conversation_id}/messages`, { body: 'Let’s talk on WhatsApp instead, my number is 98765 43210', clientMessageId: id() }),
      );
      notes.push(`${name(m4)}: a message flagged by the safety check`);
    }
  }
  return notes.length ? notes.join('; ') : 'already in place';
}

/**
 * Call history in three chats (FR-MSG-15): a video call you had, a voice call you missed (with its
 * notice) and one you placed that wasn't answered. Written as call records and their chat entries,
 * as the app leaves them; a live call needs two phones.
 */
async function calls(you, cast_) {
  const [, m1, m2, m3] = cast_.matchers;
  const notes = [];
  // Seeded calls have no device (session 0); once yours exist, this section is done.
  if (await prisma.tbl_call.count({ where: { caller_session_id: 0n, OR: [{ caller_user_id: you.user_id }, { callee_user_id: you.user_id }] } })) return 'already in place';
  const record = async (member, { callerId, media, status, endReason, at, seconds, unreadForYou }) => {
    const c = (await conversationWith(you, member))?.conversation;
    if (!c || (await prisma.tbl_call.count({ where: { conversation_id: c.conversation_id } }))) return false;
    const calleeId = callerId === you.user_id ? member.user_id : you.user_id;
    const answeredAt = seconds == null ? null : at;
    const endedAt = new Date(at.getTime() + (seconds ?? 30) * 1000);
    const call = await prisma.tbl_call.create({
      data: {
        conversation_id: c.conversation_id,
        caller_user_id: callerId,
        callee_user_id: calleeId,
        media,
        status,
        caller_session_id: 0n, // a past call: no device holds it any more
        caller_seen_at: endedAt,
        callee_seen_at: answeredAt ? endedAt : null,
        answered_at: answeredAt,
        ended_at: endedAt,
        ended_by: status === 'ended' ? callerId : null,
        end_reason: endReason,
        created_date: at,
      },
    });
    const seen = !unreadForYou;
    const entry = await prisma.tbl_message.create({
      data: {
        conversation_id: c.conversation_id,
        sender_user_id: callerId,
        body_enc: sealText(media === 'video' ? 'Video call' : 'Voice call', messageContext(c.conversation_id)),
        call_id: call.call_id,
        created_date: endedAt,
        delivered_at: seen ? endedAt : null,
        read_at: seen ? endedAt : null,
      },
    });
    if (entry.created_date > c.last_message_at) {
      await prisma.tbl_conversation.update({ where: { conversation_id: c.conversation_id }, data: { last_message_at: entry.created_date } });
    }
    return true;
  };

  if (m3 && (await record(m3, { callerId: you.user_id, media: 'video', status: 'ended', endReason: 'hangup', at: ago(2), seconds: 252 }))) {
    notes.push(`a 4-minute video call with ${name(m3)}`);
  }
  if (m1 && (await record(m1, { callerId: m1.user_id, media: 'audio', status: 'missed', endReason: 'no_answer', at: new Date(Date.now() - 60_000), unreadForYou: true }))) {
    const c = (await conversationWith(you, m1)).conversation;
    await notify(you.user_id, { category: 'message', title: 'Missed call', body: 'You missed a call from a match.', deepLink: `zuneio://chat/${c.conversation_id}`, replaceUnread: true });
    notes.push(`a missed voice call from ${name(m1)}`);
  }
  if (m2 && (await record(m2, { callerId: you.user_id, media: 'audio', status: 'missed', endReason: 'no_answer', at: ago(1) }))) {
    notes.push(`your unanswered call to ${name(m2)}`);
  }
  return notes.length ? notes.join('; ') : 'already in place';
}

/** Blocks, reports (yours and between demo members), moderation cases, enforcement and an appeal. */
async function safety(you, cast_, staff) {
  const { admin, permissions } = staff;
  const o = cast_.others;
  const notes = [];

  // You blocked one member, and reported the flagged message.
  if (o[12]) {
    await blockUser(you.user_id, o[12].user_id);
    notes.push(`you blocked ${name(o[12])}`);
  }
  const flagged = cast_.matchers[4];
  if (flagged) {
    const msg = await prisma.tbl_message.findFirst({ where: { sender_user_id: flagged.user_id, safety_flags: { isEmpty: false } }, orderBy: { message_id: 'desc' } });
    if (msg) {
      await createReport(
        you.user_id,
        { reportedUserId: flagged.user_id, contentType: 'message', contentRef: msg.message_id.toString(), reasonCode: 'scam', details: 'Asked to move to WhatsApp straight away.' },
        `seed-you-${flagged.user_id}`,
      );
      notes.push(`you reported ${name(flagged)}'s message`);
    }
  }

  // Reports between demo members, through the API (idempotency keys make re-runs no-ops).
  const reports = [
    [o[4], o[3], 'harassment', 'Kept messaging after I said no.'],
    [o[5], o[3], 'harassment', 'Rude and threatening messages.'],
    [o[4], o[6], 'scam', 'Asked me for money for a “medical emergency”.'],
    [o[5], o[7], 'spam', 'Sends the same link to everyone.'],
  ].filter(([a, b]) => a && b);
  for (const [reporter, reported, reasonCode, details] of reports) {
    await asMember(reporter, (call) =>
      call('POST', '/reports', { reportedUserId: reported.user_id.toString(), contentType: 'profile', reasonCode, details }, { idempotencyKey: `seed-${reporter.user_id}-${reported.user_id}` }),
    );
  }
  notes.push(`${reports.length} member report(s)`);

  const has = (m, type) => prisma.tbl_enforcement_action.count({ where: { user_id: m.user_id, action_type: type } });
  const openCase = (m) => prisma.tbl_moderation_case.findFirst({ where: { subject_user_id: m.user_id }, orderBy: { case_id: 'desc' } });

  // Scam case → a 72-hour restriction, which the member appeals (warnings can't be appealed).
  if (o[6] && !(await has(o[6], 'temporary_restriction'))) {
    const kase = await openCase(o[6]);
    const action = await issueEnforcement({
      admin,
      permissions,
      userId: o[6].user_id,
      actionType: 'temporary_restriction',
      reasonCode: 'scam',
      notes: 'Demo: asked a match for money',
      durationHours: 72,
      caseId: kase?.case_id,
    });
    if (kase) {
      await prisma.tbl_moderation_case.update({
        where: { case_id: kase.case_id },
        data: { status: 'actioned', decision: 'temporary_restriction', resolved_by: admin.admin_id, resolved_at: new Date() },
      });
    }
    await asMember(o[6], (call) =>
      call('POST', '/moderation/appeals', { actionId: action.action_id.toString(), statement: 'That was a misunderstanding – I was sharing a fundraiser for my cousin, not asking for money for myself.' }),
    );
    notes.push(`${name(o[6])} restricted for 72 h and appealed`);
  }
  // Spam case assigned to staff and in review.
  if (o[7]) {
    const kase = await openCase(o[7]);
    if (kase?.status === 'open') await prisma.tbl_moderation_case.update({ where: { case_id: kase.case_id }, data: { status: 'in_review', assigned_admin_id: admin.admin_id } });
  }
  if (o[8] && !(await has(o[8], 'warning'))) {
    await issueEnforcement({ admin, permissions, userId: o[8].user_id, actionType: 'warning', reasonCode: 'harassment', notes: 'Demo: first warning' });
    notes.push(`${name(o[8])} warned`);
  }
  if (o[9] && !(await has(o[9], 'permanent_ban'))) {
    await issueEnforcement({ admin, permissions, userId: o[9].user_id, actionType: 'permanent_ban', reasonCode: 'fake_profile', notes: 'Demo: ban waiting for a second approver' });
    notes.push(`ban for ${name(o[9])} waiting for approval`);
  }
  // A new photo in the review queue.
  const reviewee = o[3];
  if (reviewee && !(await prisma.tbl_profile_media.count({ where: { user_id: reviewee.user_id, moderation_status: 'pending_review' } }))) {
    const jpeg = await demoJpeg(4_242 * Number(reviewee.user_id), reviewee.profile.gender);
    const key = `media/demo/${crypto.randomUUID()}.jpg`;
    await localStorage.write(key, jpeg);
    const order = await prisma.tbl_profile_media.count({ where: { user_id: reviewee.user_id, is_deleted: false } });
    await prisma.tbl_profile_media.create({
      data: {
        user_id: reviewee.user_id,
        quarantine_key: `quarantine/demo/${crypto.randomUUID()}`,
        public_key: key,
        mime_type: 'image/jpeg',
        size_bytes: jpeg.length,
        width: 800,
        height: 1000,
        display_order: order,
        moderation_status: 'pending_review',
      },
    });
    notes.push(`a photo from ${name(reviewee)} waiting for review`);
  }
  return notes.join('; ');
}

/** Your support requests in three states, plus two from members for the staff queue. */
async function support(you, cast_, admin) {
  const subjects = new Set((await prisma.tbl_support_ticket.findMany({ where: { user_id: you.user_id }, select: { subject: true } })).map((t) => t.subject));
  const mine = [
    {
      category: 'help',
      subject: 'Photo upload keeps failing',
      message: 'When I add a second photo it spins for a while and then says something went wrong.',
      then: (t) => staffReply(admin, t, { body: 'Sorry about that! Could you tell us your phone model and whether it happens on Wi-Fi and mobile data?' }),
    },
    {
      category: 'billing',
      subject: 'When does Premium renew?',
      message: 'I want to know the date my Premium plan renews and how to cancel it if I need to.',
      then: async (t) => {
        await staffReply(admin, t, { body: 'It renews on the date shown under Profile → Premium. You can cancel from the store’s subscription page at any time.' });
        await setTicketStatus(admin, t, { status: 'resolved', resolution: 'Explained renewal and cancellation.' });
      },
    },
    { category: 'feedback', subject: 'Love the new Discover screen', message: 'The new cards look great. Could we have more filters, like verified profiles only?' },
  ];
  let created = 0;
  for (const t of mine) {
    if (subjects.has(t.subject)) continue;
    const ticket = await createTicket(you, t);
    if (t.then) await t.then(BigInt(ticket.ticketId ?? ticket.id));
    created += 1;
  }
  const theirs = [
    [cast_.others[11], 'account', 'Can’t change my phone number', 'I got a new SIM and want to move my account to the new number.'],
    [cast_.others[8], 'safety', 'Why did I get a warning?', 'I got a warning about my messages but I don’t know which one. Can you tell me?'],
  ].filter(([m]) => m);
  for (const [m, category, subject, message] of theirs) {
    if (await prisma.tbl_support_ticket.count({ where: { user_id: m.user_id, subject } })) continue;
    await asMember(m, (call) => call('POST', '/support/tickets', { category, subject, message }));
    created += 1;
  }
  return `${created} ticket(s) opened`;
}

/** Account and data-rights activity: a paused account and a data export request. */
async function account(cast_) {
  const notes = [];
  const pauser = cast_.others[10];
  if (pauser) {
    const fresh = await prisma.tbl_user_master.findUnique({ where: { user_id: pauser.user_id } });
    if (fresh.account_status === 'active') await asMember(pauser, (call) => call('POST', '/me/account/deactivate'));
    notes.push(`${name(pauser)} paused their account`);
  }
  const exporter = cast_.others[11];
  if (exporter) {
    if (!(await prisma.tbl_data_export.count({ where: { user_id: exporter.user_id } }))) await asMember(exporter, (call) => call('POST', '/me/account/exports'));
    notes.push(`${name(exporter)} asked for a copy of their data`);
  }
  return notes.join('; ') || 'not enough members';
}

/** A couple of account and safety notices, on top of those the activity above sent. */
async function notices(you) {
  const wanted = [
    { category: 'account', title: 'Your photo was approved', body: 'Your new photo is now on your profile.', deepLink: 'zuneio://profile' },
    { category: 'safety', title: 'Stay safe on Zuneio', body: 'Keep chats in the app until you know someone. Never send money to a match.', deepLink: 'zuneio://safety' },
  ];
  let sent = 0;
  for (const n of wanted) {
    if (await prisma.tbl_notification.count({ where: { user_id: you.user_id, title: n.title } })) continue;
    await notify(you.user_id, n);
    sent += 1;
  }
  return `${sent} notice(s); you have ${await prisma.tbl_notification.count({ where: { user_id: you.user_id } })} notifications in all`;
}

// ───────────────────────────────────────────── main

async function main() {
  const ref = process.argv[2];
  if (!ref) throw new Stop('Usage: npm run db:seed:modules -- <you>   (the phone number, email or user ID you sign in with)');
  const live = await fetch(`${env.PUBLIC_BASE_URL}/health/live`).catch(() => null);
  if (!live?.ok) throw new Stop(`The API is not reachable at ${env.PUBLIC_BASE_URL}. Start it with \`npm run dev\`.`);

  const you = await findAccount(prisma, ref);
  if (!you) throw new Stop('No member found. Use the phone number, email or user ID you sign in with.');
  if (you.email?.endsWith(DEMO_EMAIL_DOMAIN)) throw new Stop('That is a demo member. Pass your own account.');
  if (!you.discovery_eligible || !you.location_cell) throw new Stop('Your profile is not visible in discovery yet (finish onboarding, share your location and get a photo approved).');
  if (!(await prisma.tbl_user_master.count({ where: demoWhere }))) throw new Stop('No demo members yet. Run `npm run db:seed:demo -- --near <you>` first.');

  const staff = await superAdmin();
  const members = await cast(you);
  if (members.matchers.length < 5 || members.admirers.length < 3) {
    console.warn(`Only ${members.matchers.length + members.admirers.length} demo members fit your preferences (8 wanted); some chats or likes are skipped.`);
  }

  await section('Profiles · lifestyle details', () => lifestyle(members.all));
  await section('Growth · cities and invites', () => growth(you, members, staff.admin));
  await section('Verification', () => verification(members, staff.admin));
  await section('Billing', () => billing(members, staff.admin));
  await section('Discovery · likes and matches', () => likesAndMatches(you, members));
  await section('Chat', () => chats(you, members));
  await section('Calls', () => calls(you, members));
  await section('Safety · reports, cases, enforcement, appeals', () => safety(you, members, staff));
  await section('Support', () => support(you, members, staff.admin));
  await section('Account · data rights', () => account(members));
  await section('Notifications', () => notices(you));

  for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}: ${r.note}`);
  const failed = results.filter((r) => !r.ok).length;
  if (failed) {
    process.exitCode = 1;
    console.log(`\n${failed} module(s) failed; the rest were seeded. Fix the cause and run again – finished parts are skipped.`);
  } else {
    console.log('\nOpen the app as yourself: Discover, Likes, Chats, Notifications, Safety centre and Help all have activity. The admin console has queues to work.');
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Stop ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    // Notices hand their push to the job queue on the next tick; let that happen, then close it.
    await new Promise((resolve) => setImmediate(resolve));
    await closeQueue().catch(() => {});
    await prisma.$disconnect();
    redis.disconnect();
  });
