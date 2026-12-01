import { prisma } from './prisma.js';

/**
 * Runtime tunables. Defaults apply until an admin overrides a key in tbl_app_setting.
 * All values are starting values for testing, not approved commitments (SRS "Important assumptions").
 */
export const SETTING_DEFAULTS = {
  'discovery.min_approved_photos': 1,
  'discovery.max_photos': 6,
  'discovery.page_size': 20,
  'discovery.pass_cooldown_days': 14,
  'discovery.profile_fetch_per_hour': 120,
  // SRS §3.3: ranking changes ship behind a rollout. Share of members (0–100) ranked with the v2
  // signals (shared prompts, same intent, response rate, likes received); 0 is the kill switch.
  'discovery.ranking_v2_percent': 100,
  'likes.free_daily_limit': 50,
  'likes.free_daily_super_likes': 1,
  'likes.burst_per_minute': 30,
  'reports.daily_cap': 10,
  'media.daily_upload_limit': 20,
  'media.max_bytes': 10 * 1024 * 1024,
  'otp.per_identifier_per_hour': 5,
  'otp.per_ip_per_hour': 30,
  'otp.resend_cooldown_seconds': 30,
  'otp.ttl_seconds': 300,
  'otp.max_attempts': 5,
  'admin.login_per_ip_per_15min': 20,
  'underage.block_days': 30,
  // Chat (SRS §7.2: per-user burst and per-conversation limits, stricter for new accounts).
  'messages.max_length': 1000,
  'messages.burst_per_minute': 20,
  'messages.per_conversation_per_minute': 10,
  'messages.new_account_days': 7,
  'messages.new_account_burst_per_minute': 8,
  'messages.send_block_minutes': 10,
  'messages.duplicate_conversation_limit': 5,
  // FR-SAFE-10: payment or code requests in this many messages within 24 hours open a case.
  'scam.escalation_threshold': 3,
  'appeals.window_days': 30,
  'appeals.sla_business_days': 3,
  // FR-NOTIF-06: one push per conversation per cooldown; likes are capped per hour.
  'notifications.message_push_cooldown_seconds': 120,
  'notifications.like_pushes_per_hour': 3,
  'break_glass.max_minutes': 60,
  // Account and data rights (FR-ACC-02/03/05). India IT Rules 2021: grievances acknowledged within
  // 24 hours and resolved within 15 days. Other values are starting points for legal review.
  'account.deletion_grace_days': 14,
  'account.export_link_days': 7,
  'account.exports_per_day': 1,
  'retention.ban_evasion_days': 1825,
  'support.tickets_per_day': 5,
  'support.default_resolution_days': 7,
  'support.data_request_days': 30,
  'support.grievance_resolution_days': 15,
  'support.grievance_ack_hours': 24,
  // Growth (FR-GRO-01/02). Gating 1 = only open cities and invited members use Discover.
  'growth.city_gating_enabled': 0,
  'growth.member_invites': 3,
  // Photo verification (FR-PROF-09).
  'verification.attempts_per_day': 3,
  'verification.challenge_minutes': 10,
  // Subscriptions and boosts (FR-MON). Free-tier allowances stay under likes.*.
  'billing.boost_minutes': 30,
  'billing.monthly_credit_valid_days': 30,
  // Refunds at or above this amount (major currency units) need a second approver.
  'billing.refund_four_eyes_amount': 1000,
  // Photos, voice notes and GIFs in chat (FR-MSG-13/14). Photos and voice notes unlock once the other
  // member has replied (1), so nobody receives media from someone they never answered.
  'messages.media_after_reply': 1,
  'messages.attachments_per_day': 60,
  'messages.voice_max_seconds': 120,
  'messages.voice_max_bytes': 3 * 1024 * 1024,
  'messages.gifs_enabled': 1,
  // Message actions. "Delete for everyone" works for this long after sending (minutes; 0 = never).
  'messages.unsend_window_minutes': 48 * 60,
  // Chats one forward can go to at once.
  'messages.forward_max_chats': 5,
  // 1 = members may forward photos and voice notes they received; 0 (default) protects the sender's privacy:
  // only your own photos and voice notes can be forwarded. Received text and GIFs can always be forwarded.
  'messages.forward_received_media': 0,
  // Voice and video calls (FR-MSG-15). 0 turns calls off everywhere (kill switch).
  'calls.enabled': 1,
  'calls.ring_seconds': 40,
  // Apps send a heartbeat every calls.heartbeat_seconds; a call silent for calls.stale_seconds is ended.
  'calls.heartbeat_seconds': 15,
  'calls.stale_seconds': 50,
  'calls.starts_per_hour': 20,
  // Unanswered calls to the same member in an hour before further calls to them are refused.
  'calls.unanswered_per_member_per_hour': 3,
};

let cache = null;
let cachedAt = 0;
const TTL_MS = 30_000;

export async function getSettings() {
  if (cache && Date.now() - cachedAt < TTL_MS) return cache;
  const rows = await prisma.tbl_app_setting.findMany();
  cache = { ...SETTING_DEFAULTS, ...Object.fromEntries(rows.map((r) => [r.setting_key, r.value])) };
  cachedAt = Date.now();
  return cache;
}

export async function setting(key) {
  return (await getSettings())[key];
}

export function invalidateSettings() {
  cache = null;
}
