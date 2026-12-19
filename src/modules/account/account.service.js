import crypto from 'node:crypto';
import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, notFound, tooMany } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { audit } from '../../common/audit.js';
import { logger } from '../../common/logger.js';
import { errorReporter, storage } from '../../providers/index.js';
import { enqueue } from '../../jobs/queue.js';
import { disconnectSession } from '../../realtime/socket.js';
import { announceClosed } from '../chat/chat.events.js';
import { decryptBody } from '../chat/message.codec.js';
import { callsForExport, endCallsForUser } from '../calls/calls.service.js';
import { recomputeEligibility } from '../profiles/profile.helpers.js';
import { ownLifestyle } from '../masters/lookups.service.js';
import { notify } from '../notifications/notifications.service.js';
import { noteText } from '../discovery/likeNotes.js';
import { filterForExport } from '../chat/messageFilter.js';
import { scheduledForExport } from '../chat/scheduledMessages.service.js';
import { collectionsForExport } from '../matches/collections.service.js';
import { checkinForExport } from '../safety/dateCheckin.service.js';
import { forgetPair, pairForExport } from '../pair/pair.service.js';
import { tripView } from '../travel/travel.service.js';
import { blurKeyOf } from '../privacy/photoBlur.js';
import { privacyForExport } from '../privacy/privacy.service.js';
import { contactView } from '../safety/trustedContact.js';
import { vouchRecord } from '../vouches/vouches.service.js';
import { storyRecord } from '../stories/stories.service.js';
import { communityForExport, forgetCommunity } from '../community/community.data.js';
import { forgetGroups, groupsForExport, leaveAllGroups } from '../groups/groups.service.js';
import { leaveVoiceRooms } from '../groups/voice.service.js';
import { consumeOtp, identifierField, normalizeIdentifier, requestOtp, riskSubject } from '../auth/auth.service.js';

const DAY_MS = 86_400_000;
const fmtDate = (d) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });

export function maskIdentifier(channel, value) {
  if (!value) return null;
  if (channel === 'phone') return `${value.slice(0, 3)}••••••${value.slice(-2)}`;
  const [name, domain] = value.split('@');
  return `${name.slice(0, 1)}•••@${domain}`;
}

/** The identifier used to re-confirm identity: phone first, else email. */
function ownIdentifier(user) {
  if (user.phone_e164) return { channel: 'phone', identifier: user.phone_e164 };
  if (user.email) return { channel: 'email', identifier: user.email };
  throw badRequest('ACCOUNT_NO_IDENTIFIER', 'Add a phone number or email to your account first');
}

/** Sends a one-time code to the member's own phone (or email) before a sensitive change. */
export async function sendReauthCode(user, ip) {
  const own = ownIdentifier(user);
  const sent = await requestOtp({ ...own, ip });
  return { channel: own.channel, destination: maskIdentifier(own.channel, own.identifier), ...sent };
}

const confirmIdentity = (user, code) => consumeOtp({ ...ownIdentifier(user), code });

// ─────────────────────────────────────────────── Status: deactivate / reactivate (FR-ACC-07)

export async function deactivate(user, req) {
  if (user.account_status !== 'active') throw conflict('ACCOUNT_NOT_ACTIVE', 'Only an active account can be deactivated');
  await prisma.tbl_user_master.update({ where: { user_id: user.user_id }, data: { account_status: 'deactivated', discovery_eligible: false } });
  await endCallsForUser(user.user_id, 'closed');
  await leaveVoiceRooms(user.user_id);
  await audit({ actorType: 'user', actorId: user.user_id, action: 'user.deactivated', req });
}

export async function reactivate(user, req) {
  if (user.account_status !== 'deactivated') throw conflict('ACCOUNT_NOT_DEACTIVATED', 'This account is not deactivated');
  await prisma.tbl_user_master.update({ where: { user_id: user.user_id }, data: { account_status: 'active' } });
  await recomputeEligibility(user.user_id);
  await audit({ actorType: 'user', actorId: user.user_id, action: 'user.reactivated', req });
}

// ─────────────────────────────────────────────── Deletion with a grace period (FR-ACC-02)

export const deletionView = (r) =>
  r && {
    requestId: r.request_id.toString(),
    status: r.status,
    reason: r.reason,
    requestedAt: r.created_date,
    dueAt: r.due_at,
    cancelledAt: r.cancelled_at,
    completedAt: r.completed_at,
  };

export const pendingDeletion = (userId) => prisma.tbl_user_deletion_request.findFirst({ where: { user_id: userId, status: 'pending' } });

export async function requestDeletion(user, { code, reason }, req) {
  if (user.account_status === 'deletion_pending' || (await pendingDeletion(user.user_id))) {
    throw conflict('ACCOUNT_DELETION_PENDING', 'Your account is already scheduled for deletion');
  }
  await confirmIdentity(user, code);
  const s = await getSettings();
  const dueAt = new Date(Date.now() + s['account.deletion_grace_days'] * DAY_MS);
  const others = await prisma.tbl_user_session.findMany({
    where: { user_id: user.user_id, revoked_at: null, session_id: { not: req.sessionId } },
    select: { session_id: true },
  });

  const request = await prisma.$transaction(async (tx) => {
    const r = await tx.tbl_user_deletion_request.create({
      data: { user_id: user.user_id, reason: reason ?? null, previous_status: user.account_status, due_at: dueAt },
    });
    await tx.tbl_user_master.update({ where: { user_id: user.user_id }, data: { account_status: 'deletion_pending', discovery_eligible: false } });
    // Other devices are signed out; this one stays signed in so the member can cancel.
    await tx.tbl_user_session.updateMany({
      where: { session_id: { in: others.map((o) => o.session_id) } },
      data: { revoked_at: new Date(), revoked_reason: 'deletion_requested' },
    });
    await audit(
      { actorType: 'user', actorId: user.user_id, action: 'user.deletion_requested', objectType: 'deletion_request', objectId: r.request_id, metadata: { dueAt: dueAt.toISOString() }, req },
      tx,
    );
    return r;
  });
  others.forEach((o) => disconnectSession(o.session_id));
  await endCallsForUser(user.user_id, 'closed');
  await leaveVoiceRooms(user.user_id);
  await notify(user.user_id, {
    category: 'account',
    title: 'Account deletion scheduled',
    body: `Your account will be deleted on ${fmtDate(dueAt)}. You can cancel until then in Settings.`,
    deepLink: 'zuneio://account',
  });
  return deletionView(request);
}

export async function cancelDeletion(user, req) {
  const r = await pendingDeletion(user.user_id);
  if (!r) throw notFound('ACCOUNT_NO_DELETION', 'No deletion is scheduled for this account');
  await prisma.$transaction(async (tx) => {
    // The sweep claims requests the same way, so a cancel and a completion can never both win.
    const won = await tx.tbl_user_deletion_request.updateMany({
      where: { request_id: r.request_id, status: 'pending' },
      data: { status: 'cancelled', cancelled_at: new Date() },
    });
    if (!won.count) throw conflict('ACCOUNT_DELETION_FINISHED', 'This deletion has already been completed');
    await tx.tbl_user_master.update({ where: { user_id: user.user_id }, data: { account_status: r.previous_status } });
    await audit({ actorType: 'user', actorId: user.user_id, action: 'user.deletion_cancelled', objectType: 'deletion_request', objectId: r.request_id, req }, tx);
  });
  await recomputeEligibility(user.user_id);
}

/**
 * Erases an account whose grace period has ended (SRS §6.3 retention): profile, photos, matches,
 * messages the member wrote, likes, sessions, device tokens, consents and exports. Kept: the
 * anonymised user row (so reports, moderation cases, enforcement and the audit chain stay intact),
 * reports others made with their sealed evidence copies, and support tickets for their retention
 * period. A banned member's phone and email are kept only as keyed hashes so they cannot rejoin.
 */
export async function completeDeletion(requestId) {
  const s = await getSettings();
  const now = new Date();
  const due = await prisma.tbl_user_deletion_request.findFirst({ where: { request_id: requestId, status: 'pending', legal_hold: false, due_at: { lte: now } } });
  if (!due) return false;
  // The others in their groups are told as if they had left.
  await leaveAllGroups(due.user_id);
  const result = await prisma.$transaction(
    async (tx) => {
      const claimed = await tx.tbl_user_deletion_request.updateMany({
        where: { request_id: requestId, status: 'pending', legal_hold: false, due_at: { lte: now } },
        data: { status: 'completed', completed_at: now },
      });
      if (!claimed.count) return null;
      const { user_id: uid } = await tx.tbl_user_deletion_request.findUnique({ where: { request_id: requestId } });
      const user = await tx.tbl_user_master.findUnique({ where: { user_id: uid } });

      const [media, exports, selfies, matches, chatFiles, videos, stories, clubPosts] = await Promise.all([
        tx.tbl_profile_media.findMany({ where: { user_id: uid }, select: { user_id: true, quarantine_key: true, public_key: true } }),
        tx.tbl_data_export.findMany({ where: { user_id: uid, storage_key: { not: null } }, select: { storage_key: true } }),
        tx.tbl_user_verification.findMany({ where: { user_id: uid, selfie_key: { not: null } }, select: { selfie_key: true } }),
        tx.tbl_match_master.findMany({ where: { status: 'active', OR: [{ user_low_id: uid }, { user_high_id: uid }] }, select: { match_id: true } }),
        tx.tbl_message_attachment.findMany({ where: { uploader_user_id: uid }, select: { quarantine_key: true, storage_key: true } }),
        tx.tbl_chat_video.findMany({ where: { uploader_user_id: uid }, select: { quarantine_key: true, storage_key: true } }),
        tx.tbl_story.findMany({ where: { user_id: uid }, select: { quarantine_key: true, storage_key: true } }),
        tx.tbl_club_post.findMany({ where: { user_id: uid }, select: { quarantine_key: true, storage_key: true } }),
      ]);
      const matchIds = matches.map((m) => m.match_id);
      await tx.tbl_match_master.updateMany({ where: { match_id: { in: matchIds } }, data: { status: 'unmatched', unmatched_at: now, unmatched_by: uid } });
      await tx.tbl_conversation.updateMany({ where: { match_id: { in: matchIds } }, data: { is_open: false, closed_at: now } });

      const mine = { user_id: uid };
      await tx.tbl_message.deleteMany({ where: { sender_user_id: uid } });
      // Photos and voice notes they sent (copies attached to reports stay as evidence), and their reactions.
      await tx.tbl_message_attachment.deleteMany({ where: { uploader_user_id: uid } });
      await tx.tbl_chat_video.deleteMany({ where: { uploader_user_id: uid } });
      await tx.tbl_story.deleteMany({ where: mine });
      await tx.tbl_story_view.deleteMany({ where: { viewer_user_id: uid } });
      await tx.tbl_message_reaction.deleteMany({ where: mine });
      // Call records name both members; the other member's chat keeps a plain "Voice call" entry.
      await tx.tbl_call.deleteMany({ where: { OR: [{ caller_user_id: uid }, { callee_user_id: uid }] } });
      await tx.tbl_profile_media.deleteMany({ where: mine });
      await tx.tbl_user_interest.deleteMany({ where: mine });
      await tx.tbl_user_prompt_answer.deleteMany({ where: mine });
      await tx.tbl_user_lookup.deleteMany({ where: mine });
      await tx.tbl_user_preference_lookup.deleteMany({ where: mine });
      await tx.tbl_user_location_cell.deleteMany({ where: mine });
      await tx.tbl_user_travel.deleteMany({ where: mine });
      await tx.tbl_reward_entry.deleteMany({ where: mine });
      await tx.tbl_scheduled_message.deleteMany({ where: { sender_user_id: uid } });
      await tx.tbl_message_filter.deleteMany({ where: mine });
      await tx.tbl_match_collection.deleteMany({ where: mine });
      await tx.tbl_boost_schedule.deleteMany({ where: mine });
      await tx.tbl_privacy_setting.deleteMany({ where: mine });
      await tx.tbl_profile_theme.deleteMany({ where: mine });
      await tx.tbl_friend_vouch.deleteMany({ where: mine });
      await tx.tbl_mystery_pick.deleteMany({ where: { OR: [mine, { other_user_id: uid }] } });
      // What was spent on each gift stays for the totals, without who sent it.
      await tx.tbl_gift_sent.updateMany({ where: { sender_user_id: uid }, data: { sender_user_id: null } });
      await tx.tbl_profile_visit.deleteMany({ where: { OR: [{ owner_user_id: uid }, { viewer_user_id: uid }] } });
      await forgetPair(tx, uid);
      await forgetGroups(tx, uid);
      await forgetCommunity(tx, uid);
      await tx.tbl_city_waitlist.deleteMany({ where: mine });
      // Only the outcome would remain, and the account is going: verification rows go too.
      await tx.tbl_user_verification.deleteMany({ where: mine });
      // Unused credits and boosts go; transactions and subscriptions stay as financial records (tax, refunds).
      await tx.tbl_user_boost.deleteMany({ where: mine });
      await tx.tbl_profile_spotlight.deleteMany({ where: mine });
      await tx.tbl_user_credit.deleteMany({ where: mine });
      // A personal invite code stops working; codes others redeemed keep their redemption rows.
      await tx.tbl_invite_code.updateMany({ where: { owner_user_id: uid }, data: { is_activated: false, owner_user_id: null } });
      // The quiz and "more / less like this" go; usage rows keep only counts and cost.
      await tx.tbl_user_personality.deleteMany({ where: mine });
      await tx.tbl_recommendation_feedback.deleteMany({ where: { OR: [{ actor_user_id: uid }, { target_user_id: uid }] } });
      await tx.tbl_ai_usage.updateMany({ where: mine, data: { user_id: null } });
      await tx.tbl_date_checkin.deleteMany({ where: mine });
      await tx.tbl_trusted_contact.deleteMany({ where: mine });
      await tx.tbl_user_like.deleteMany({ where: { OR: [{ actor_user_id: uid }, { target_user_id: uid }] } });
      await tx.tbl_user_pass_history.deleteMany({ where: { OR: [{ actor_user_id: uid }, { target_user_id: uid }] } });
      await tx.tbl_user_block.deleteMany({ where: { blocker_user_id: uid } });
      await tx.tbl_notification.deleteMany({ where: mine });
      await tx.tbl_notification_preference.deleteMany({ where: mine });
      await tx.tbl_device_token.deleteMany({ where: mine });
      await tx.tbl_user_visibility_setting.deleteMany({ where: mine });
      await tx.tbl_consent_record.deleteMany({ where: mine });
      await tx.tbl_data_export.deleteMany({ where: mine });
      await tx.tbl_user_session.deleteMany({ where: mine });
      const identifiers = [user.phone_e164, user.email].filter(Boolean);
      if (identifiers.length) await tx.tbl_otp_request.deleteMany({ where: { identifier: { in: identifiers } } });
      await tx.tbl_user_preference.deleteMany({ where: mine });
      await tx.tbl_user_profile.deleteMany({ where: mine });

      if (user.banned_at && identifiers.length) {
        await tx.tbl_risk_signal.createMany({
          data: identifiers.map((id) => ({
            subject_hash: riskSubject(id),
            signal_type: 'banned_identifier',
            retain_until: new Date(now.getTime() + s['retention.ban_evasion_days'] * DAY_MS),
          })),
        });
      }
      await tx.tbl_user_master.update({
        where: { user_id: uid },
        data: { phone_e164: null, email: null, account_status: 'deleted', is_deleted: true, discovery_eligible: false, photo_verified_at: null, deleted_by: uid, last_active_at: null },
      });
      await audit({ actorType: 'system', action: 'user.deleted', objectType: 'user', objectId: uid, metadata: { requestId: requestId.toString() } }, tx);
      return { uid, matchIds, keys: [...media.flatMap((m) => [m.quarantine_key, m.public_key, m.public_key && blurKeyOf(m)]), ...[...chatFiles, ...videos, ...stories, ...clubPosts].flatMap((f) => [f.quarantine_key, f.storage_key]), ...exports.map((e) => e.storage_key), ...selfies.flatMap((v) => [v.selfie_key, `${v.selfie_key}.jpg`])].filter(Boolean) };
    },
    { timeout: 30_000 },
  );
  if (!result) return false;
  // Files go after the database commit; a failure is logged and leaves an orphan, never a half-deleted account.
  for (const key of result.keys) await storage.remove(key).catch((err) => logger.error({ err }, 'could not remove a deleted member’s file'));
  for (const matchId of result.matchIds) await announceClosed(matchId).catch(() => {});
  return true;
}

/** Scheduled every few minutes by the worker: due deletions, then expired export files. */
export async function sweepAccounts(now = new Date()) {
  const due = await prisma.tbl_user_deletion_request.findMany({
    where: { status: 'pending', legal_hold: false, due_at: { lte: now } },
    orderBy: { due_at: 'asc' },
    take: 50,
  });
  let deleted = 0;
  for (const r of due) {
    try {
      if (await completeDeletion(r.request_id)) deleted++;
    } catch (err) {
      errorReporter.capture(err, { kind: 'account_deletion', requestId: r.request_id.toString() });
    }
  }
  const expired = await prisma.tbl_data_export.findMany({ where: { status: 'ready', expires_at: { lte: now } } });
  for (const e of expired) {
    if (e.storage_key) await storage.remove(e.storage_key).catch((err) => logger.error({ err }, 'could not remove an expired export'));
    await prisma.tbl_data_export.update({ where: { export_id: e.export_id }, data: { status: 'expired', storage_key: null } });
  }
  return { deleted, exportsExpired: expired.length };
}

// ─────────────────────────────────────────────── Data export (FR-ACC-03)

export const exportView = (e) => ({
  exportId: e.export_id.toString(),
  status: e.status,
  requestedAt: e.created_date,
  readyAt: e.completed_at,
  expiresAt: e.expires_at,
  sizeBytes: e.size_bytes,
});

export async function listExports(userId) {
  const rows = await prisma.tbl_data_export.findMany({ where: { user_id: userId }, orderBy: { export_id: 'desc' }, take: 10 });
  return rows.map(exportView);
}

export async function requestExport(user, req) {
  const s = await getSettings();
  const recent = await prisma.tbl_data_export.count({
    where: { user_id: user.user_id, status: { not: 'failed' }, created_date: { gte: new Date(Date.now() - DAY_MS) } },
  });
  if (recent >= s['account.exports_per_day']) {
    throw tooMany('ACCOUNT_EXPORT_LIMIT', 'You can request a copy of your data once a day. Your latest one is listed below.');
  }
  const e = await prisma.tbl_data_export.create({ data: { user_id: user.user_id } });
  await audit({ actorType: 'user', actorId: user.user_id, action: 'user.export_requested', objectType: 'data_export', objectId: e.export_id, req });
  await enqueue('account.export', { exportId: e.export_id.toString() });
  return exportView(await prisma.tbl_data_export.findUnique({ where: { export_id: e.export_id } }));
}

/** Short-lived signed link to the file; the export itself stays downloadable until it expires. */
export async function exportDownloadUrl(userId, exportId, req) {
  const e = await prisma.tbl_data_export.findFirst({ where: { export_id: exportId, user_id: userId } });
  if (!e) throw notFound();
  if (e.status !== 'ready' || !e.storage_key || e.expires_at <= new Date()) {
    throw conflict('ACCOUNT_EXPORT_NOT_READY', e.status === 'pending' ? 'Your data is still being prepared' : 'This download has expired. Request a new copy.');
  }
  await prisma.tbl_data_export.update({ where: { export_id: e.export_id }, data: { downloaded_at: new Date() } });
  await audit({ actorType: 'user', actorId: userId, action: 'user.export_downloaded', objectType: 'data_export', objectId: e.export_id, req });
  const ttl = 15 * 60;
  return {
    url: storage.createDownloadUrl(e.storage_key, ttl, { contentType: 'application/json', fileName: `zuneio-data-${e.created_date.toISOString().slice(0, 10)}.json` }),
    expiresInSeconds: ttl,
  };
}

/** Background job: builds the JSON file. Idempotent; a failed build can simply be requested again. */
export async function buildExport(exportId) {
  const e = await prisma.tbl_data_export.findUnique({ where: { export_id: exportId } });
  if (!e || e.status !== 'pending') return;
  try {
    const s = await getSettings();
    const data = await collectPersonalData(e.user_id);
    const buf = Buffer.from(JSON.stringify(data, null, 2));
    const key = `exports/${e.user_id}/${crypto.randomUUID()}.json`;
    await storage.write(key, buf);
    const now = new Date();
    await prisma.tbl_data_export.update({
      where: { export_id: exportId },
      data: { status: 'ready', storage_key: key, size_bytes: buf.length, completed_at: now, expires_at: new Date(now.getTime() + s['account.export_link_days'] * DAY_MS) },
    });
    await notify(e.user_id, { category: 'account', title: 'Your data is ready', body: 'Download your copy from Settings before the link expires.', deepLink: 'zuneio://account/data' });
  } catch (err) {
    await prisma.tbl_data_export.update({ where: { export_id: exportId }, data: { status: 'failed', error: 'build_failed' } });
    errorReporter.capture(err, { kind: 'data_export', exportId: exportId.toString() });
  }
}

/**
 * Everything Zuneio holds about the member, in plain JSON. Other members appear only as IDs and
 * dates: their names, photos and messages are their own data. Messages the member wrote are
 * decrypted for them.
 */
export async function collectPersonalData(userId) {
  const u = await prisma.tbl_user_master.findUnique({
    where: { user_id: userId },
    include: {
      profile: true,
      preference: true,
      visibility: true,
      notification_pref: true,
      interests: { include: { interest: true } },
      lookups: { include: { lookup: true } },
      preference_lookups: { include: { lookup: true } },
      prompt_answers: { include: { prompt: true }, orderBy: { display_order: 'asc' } },
      media: { where: { is_deleted: false }, orderBy: { display_order: 'asc' } },
      consents: { orderBy: { consent_id: 'asc' } },
      sessions: { orderBy: { session_id: 'asc' } },
      likes_sent: { orderBy: { like_id: 'asc' } },
      passes_sent: { orderBy: { pass_id: 'asc' } },
      blocks_made: { orderBy: { block_id: 'asc' } },
      reports_made: { orderBy: { report_id: 'asc' } },
      enforcement_actions: { orderBy: { action_id: 'asc' } },
      appeals: { orderBy: { appeal_id: 'asc' } },
      notifications: { orderBy: { notification_id: 'desc' }, take: 200 },
      deletion_requests: { orderBy: { request_id: 'asc' } },
      support_tickets: { include: { messages: { orderBy: { message_id: 'asc' } } }, orderBy: { ticket_id: 'asc' } },
      verifications: { orderBy: { verification_id: 'asc' } },
      subscriptions: { include: { plan: true }, orderBy: { subscription_id: 'asc' } },
      transactions: { include: { product: true }, orderBy: { transaction_id: 'asc' } },
      personality: true,
      feedback_given: { orderBy: { feedback_id: 'asc' } },
      ai_usage: { orderBy: { usage_id: 'desc' }, take: 1000 },
      trusted_contact: true,
      date_checkins: { orderBy: { checkin_id: 'asc' } },
      travel: true,
      reward_entries: { orderBy: { entry_id: 'asc' } },
      scheduled_messages: { orderBy: { scheduled_id: 'asc' } },
      message_filter: true,
      match_collections: { include: { items: true }, orderBy: { collection_id: 'asc' } },
      boost_schedules: { orderBy: { schedule_id: 'asc' } },
      privacy_setting: true,
      profile_theme: true,
      vouches: { orderBy: { vouch_id: 'asc' } },
      stories: { where: { status: 'live' }, orderBy: { story_id: 'asc' } },
      mystery_picks: { orderBy: { pick_id: 'asc' } },
      spotlights: { orderBy: { spotlight_id: 'asc' } },
      gifts_sent: { include: { gift: { select: { name: true } } }, orderBy: { sent_id: 'asc' } },
      visits_made: { orderBy: { visit_day: 'asc' }, take: 5000 },
    },
  });
  const matches = await prisma.tbl_match_master.findMany({
    where: { OR: [{ user_low_id: userId }, { user_high_id: userId }] },
    include: { conversation: true },
    orderBy: { match_id: 'asc' },
  });
  const sent = await prisma.tbl_message.findMany({ where: { sender_user_id: userId, is_deleted: false, call_id: null }, orderBy: { message_id: 'asc' } });
  const calls = await callsForExport(userId);
  const pair = await pairForExport(userId);
  const groups = await groupsForExport(userId);
  const community = await communityForExport(userId);
  const other = (m) => (m.user_low_id === userId ? m.user_high_id : m.user_low_id);
  const p = u.profile;

  return {
    format: 'zuneio-personal-data',
    version: 1,
    generatedAt: new Date(),
    about:
      'Your Zuneio data. Other members appear only as member IDs, because their names, photos and messages belong to them. Photos are listed here; save the image files from the app if you want them.',
    account: {
      memberId: u.user_id.toString(),
      phone: u.phone_e164,
      email: u.email,
      status: u.account_status,
      ageAssurance: u.age_assurance_status,
      ageConfirmedAt: u.age_confirmed_at,
      joinedAt: u.created_date,
      lastActiveAt: u.last_active_at,
    },
    profile: p && {
      displayName: p.display_name,
      dateOfBirth: p.date_of_birth.toISOString().slice(0, 10),
      gender: p.gender,
      pronouns: p.pronouns,
      bio: p.bio,
      education: p.education,
      profession: p.profession,
      discoveryPaused: p.discovery_paused,
      hiddenFields: u.visibility?.hidden_fields ?? [],
    },
    interests: u.interests.map((i) => i.interest.name),
    lifestyle: Object.fromEntries(Object.entries(ownLifestyle(u.lookups)).map(([type, values]) => [type, values.map((v) => v.label)])),
    prompts: u.prompt_answers.map((a) => ({ prompt: a.prompt.prompt_text, answer: a.answer_text, review: a.moderation_status })),
    photos: u.media.map((m) => ({ photoId: m.media_id.toString(), review: m.moderation_status, uploadedAt: m.created_date, width: m.width, height: m.height })),
    preferences: u.preference && {
      intent: u.preference.intent,
      ageRange: [u.preference.age_min, u.preference.age_max],
      distanceKm: u.preference.distance_km,
      genders: u.preference.gender_preferences,
      intents: u.preference.intent_preferences,
      readReceipts: u.preference.read_receipts_enabled,
      activeStatus: u.preference.show_active_status,
      advancedFilters: {
        verifiedOnly: u.preference.verified_only,
        activeWithinDays: u.preference.active_within_days,
        lifestyle: u.preference_lookups.map((l) => ({ list: l.lookup_type, value: l.lookup.label })),
      },
    },
    notificationSettings: u.notification_pref && {
      matches: u.notification_pref.matches,
      messages: u.notification_pref.messages,
      likes: u.notification_pref.likes,
      quietHours: u.notification_pref.quiet_hours_enabled
        ? { startMinute: u.notification_pref.quiet_start_minute, endMinute: u.notification_pref.quiet_end_minute, timezone: u.notification_pref.timezone }
        : null,
    },
    consents: u.consents.map((c) => ({ purpose: c.purpose, granted: c.granted, noticeVersion: c.notice_version, at: c.created_date })),
    sessions: u.sessions.map((s) => ({ device: s.device_name, platform: s.platform, ipAddress: s.ip_address, startedAt: s.created_date, lastActiveAt: s.last_activity_at, endedAt: s.revoked_at })),
    likesSent: u.likes_sent.map((l) => ({ memberId: l.target_user_id.toString(), type: l.action_type, at: l.created_date, note: noteText(l), likedItem: l.liked_item ?? null })),
    datingQuiz: u.personality && { answers: u.personality.answers, result: u.personality.traits, at: u.personality.updated_date },
    suggestionFeedback: u.feedback_given.map((f) => ({ memberId: f.target_user_id.toString(), rating: f.rating, at: f.updated_date })),
    // What was asked for and when. The ideas themselves are never stored.
    ideasRequested: u.ai_usage.map((r) => ({ feature: r.feature, madeBy: r.engine, at: r.created_date })),
    trip: tripView(u.travel),
    rewardPoints: u.reward_entries.map((r) => ({ for: r.entry_key.replace(/^invite:.*/, 'invited a friend'), points: r.points, at: r.created_date })),
    scheduledMessages: scheduledForExport(u.scheduled_messages),
    messageFilter: filterForExport(u.message_filter),
    matchCollections: collectionsForExport(u.match_collections),
    scheduledBoosts: u.boost_schedules.map((b) => ({ startAt: b.start_at, status: b.status })),
    privacyChoices: privacyForExport(u.privacy_setting),
    profileTheme: u.profile_theme?.theme_key ?? null,
    wordsFromFriends: u.vouches.map(vouchRecord),
    // Only those still up: a story and its photo are deleted when it is over.
    stories: u.stories.map(storyRecord),
    // Who it was isn't said, as in the app.
    mysteryMatches: u.mystery_picks.map((x) => ({ day: x.pick_day.toISOString().slice(0, 10), answer: x.choice })),
    spotlights: u.spotlights.map((x) => ({ startedAt: x.started_at, endedAt: x.ends_at })),
    giftsSent: u.gifts_sent.map((g) => ({ gift: g.gift.name, credits: g.cost, at: g.created_date })),
    // Profiles this member opened. Who opened theirs is those members' own data; the app shows what they agreed to share.
    profilesOpened: u.visits_made.map((v) => ({ memberId: v.owner_user_id.toString(), day: v.visit_day.toISOString().slice(0, 10), shared: v.shared })),
    sharedWithMatches: pair,
    friendsAndGroups: groups,
    clubsAndEvents: community,
    safetyContact: contactView(u.trusted_contact),
    dateCheckins: u.date_checkins.map(checkinForExport),
    passes: u.passes_sent.map((x) => ({ memberId: x.target_user_id.toString(), at: x.created_date })),
    matches: matches.map((m) => ({ matchId: m.match_id.toString(), memberId: other(m).toString(), status: m.status, matchedAt: m.matched_at, endedAt: m.unmatched_at })),
    // Photos and voice notes are listed by kind; their files can be saved from the chat.
    messagesSent: sent.map((m) => ({ conversationId: m.conversation_id.toString(), sentAt: m.created_date, kind: m.kind, text: decryptBody(m) || null, ...(m.gif?.url ? { gif: m.gif.url } : {}) })),
    // Who called whom, when and for how long. Calls themselves are never recorded.
    calls,
    blocked: u.blocks_made.map((b) => ({ memberId: b.blocked_user_id.toString(), at: b.created_date })),
    reportsMade: u.reports_made.map((r) => ({ reference: r.reference_code, memberId: r.reported_user_id.toString(), reason: r.reason_code, details: r.details, at: r.created_date })),
    enforcement: u.enforcement_actions
      .filter((a) => a.approval_status === 'approved')
      .map((a) => ({ type: a.action_type, reason: a.reason_code, from: a.starts_at, until: a.ends_at, revokedAt: a.revoked_at })),
    appeals: u.appeals.map((a) => ({ reference: a.reference_code, statement: a.statement, status: a.status, submittedAt: a.created_date, decidedAt: a.decided_at, decision: a.decision_notes })),
    notifications: u.notifications.map((n) => ({ title: n.title, body: n.body, at: n.created_date, readAt: n.read_at })),
    supportRequests: u.support_tickets.map((t) => ({
      reference: t.ticket_ref,
      category: t.category,
      subject: t.subject,
      status: t.status,
      openedAt: t.created_date,
      resolvedAt: t.resolved_at,
      messages: t.messages.map((m) => ({ from: m.author_type === 'user' ? 'you' : 'Zuneio support', text: m.body, at: m.created_date })),
    })),
    deletionRequests: u.deletion_requests.map((r) => ({ status: r.status, requestedAt: r.created_date, dueAt: r.due_at, cancelledAt: r.cancelled_at })),
    subscriptions: u.subscriptions.map((x) => ({ plan: x.plan.name, store: x.platform, status: x.status, startedAt: x.started_at, expiresAt: x.expires_at, renews: x.will_renew })),
    purchases: u.transactions.map((t) => ({ product: t.product.store_product_id, store: t.platform, kind: t.kind, status: t.status, at: t.purchased_at })),
    // Selfies are deleted after each decision. What stays is the outcome and, while the badge lasts, a face template.
    photoVerification: u.verifications.map((v) => ({ status: v.status, faceTemplateKept: Boolean(v.provider_ref?.includes('"template"')), pose: v.pose_code, submittedAt: v.submitted_at, decidedAt: v.decided_at, reason: v.decision_reason })),
  };
}

// ─────────────────────────────────────────────── Phone and email (FR-ACC-01)

/** Code to the NEW phone or email. Whether it is taken is only said after the code proves possession. */
export async function sendIdentifierCode(user, { channel, identifier }, ip) {
  const value = normalizeIdentifier(channel, identifier);
  if (user[identifierField(channel)] === value) throw badRequest('ACCOUNT_SAME_IDENTIFIER', `That is already your ${channel === 'phone' ? 'phone number' : 'email'}`);
  const sent = await requestOtp({ channel, identifier: value, ip });
  return { channel, destination: maskIdentifier(channel, value), ...sent };
}

export async function changeIdentifier(user, { channel, identifier, code }, req) {
  const value = normalizeIdentifier(channel, identifier);
  await consumeOtp({ channel, identifier: value, code });
  const field = identifierField(channel);
  const taken = await prisma.tbl_user_master.findUnique({ where: { [field]: value } });
  if (taken && taken.user_id !== user.user_id) throw conflict('ACCOUNT_IDENTIFIER_IN_USE', `That ${channel === 'phone' ? 'phone number' : 'email'} is used by another account`);
  const others = await prisma.tbl_user_session.findMany({
    where: { user_id: user.user_id, revoked_at: null, session_id: { not: req.sessionId } },
    select: { session_id: true },
  });
  await prisma.$transaction(async (tx) => {
    await tx.tbl_user_master.update({ where: { user_id: user.user_id }, data: { [field]: value, updated_by: user.user_id } });
    // A new sign-in identifier ends other sessions, in case the change was not the owner's.
    await tx.tbl_user_session.updateMany({ where: { session_id: { in: others.map((o) => o.session_id) } }, data: { revoked_at: new Date(), revoked_reason: 'identifier_changed' } });
    await audit({ actorType: 'user', actorId: user.user_id, action: 'user.identifier_changed', metadata: { channel, added: !user[field] }, req }, tx);
  });
  others.forEach((o) => disconnectSession(o.session_id));
  await notify(user.user_id, {
    category: 'account',
    title: channel === 'phone' ? 'Phone number changed' : 'Email changed',
    body: 'If you didn’t make this change, contact support from the app right away.',
    deepLink: 'zuneio://account',
  });
}
