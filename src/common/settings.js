import { prisma } from './prisma.js';

/**
 * Runtime tunables. Defaults apply until an admin overrides a key in tbl_app_setting.
 * All values are starting values for testing, not approved commitments (SRS "Important assumptions").
 */
export const SETTING_DEFAULTS = {
  'discovery.min_approved_photos': 1,
  'discovery.max_photos': 6,
  // New members fill every photo slot (discovery.max_photos) before they can finish signing up: 1 = on.
  // 0 = discovery.min_approved_photos is enough. Only sign-up checks this, so nobody who has already joined
  // is hidden or blocked when it, or the number of slots, changes.
  'discovery.require_all_photos': 1,
  'discovery.page_size': 20,
  'discovery.pass_cooldown_days': 14,
  'discovery.profile_fetch_per_hour': 120,
  // SRS §3.3: ranking changes ship behind a rollout. Share of members (0–100) ranked with the v2
  // signals (shared prompts, same intent, response rate, likes received); 0 is the kill switch.
  'discovery.ranking_v2_percent': 100,
  // v3 adds the dating quiz and what the member has liked before, on top of v2. 0 is its kill switch.
  'discovery.ranking_v3_percent': 100,
  // Compatibility score on profiles and cards: 1 = shown, 0 = hidden.
  'compatibility.enabled': 1,
  // Writing help and ideas (bio, openers, replies, dates, profile tips). 0 turns all of it off.
  'ai.enabled': 1,
  // Requests one member can make in a day, across all of those.
  'ai.daily_requests': 40,
  // With AI_PROVIDER=anthropic: once the month's estimated cost reaches this many US dollars, the free
  // built-in ideas are used until next month. 0 = never call the paid model.
  'ai.monthly_budget_usd': 20,
  // "Check on me after this date": 1 = on. Off until staff have tried it with a real contact, because it emails
  // people outside the app and only works while the server is awake and EMAIL_PROVIDER can send.
  'safety.checkin_enabled': 0,
  // How long a member has to answer "are you safe?" before their contact is told.
  'safety.checkin_grace_minutes': 30,
  // Points for coming by each day: 1 = on. Off until you decide to give Super Likes and Boosts away for them.
  'rewards.enabled': 0,
  // What a Super Like and a Boost cost in points. Seven days in a row earn 90 points, plus badges.
  'rewards.super_like_points': 100,
  'rewards.boost_points': 400,
  // Points for each invited friend who settles in, and for the friend. 0 = none.
  'rewards.invite_points': 200,
  'rewards.invite_friend_points': 50,
  // Friends a member can earn for in 30 days; more wait for the next month.
  'rewards.invite_monthly_max': 20,
  'likes.free_daily_limit': 50,
  'likes.free_daily_super_likes': 1,
  'likes.burst_per_minute': 30,
  'reports.daily_cap': 10,
  'media.daily_upload_limit': 20,
  'media.max_bytes': 10 * 1024 * 1024,
  // Photos that pass the automatic checks go live without waiting for staff:
  // 0 = off (staff review every photo); 1 = when the content check (MODERATION_PROVIDER=local) finds
  // nothing; 2 = when the file checks pass, even without a content check (staff can remove it afterwards).
  // A photo the content check rejects is never approved; one it flags waits for staff in modes 0 and 1.
  'media.auto_approve_mode': 1,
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
  // On-phone face check before a selfie is sent (Apple Vision / Google ML Kit). Staff still decide.
  'verification.face_check_enabled': 1,
  // Selfie step in onboarding: 0 = not shown, 1 = shown and skippable, 2 = required before finishing.
  'verification.onboarding_mode': 1,
  // The face's width as a percentage of the photo's shorter side, and how far the head may turn left or right.
  'verification.min_face_percent': 20,
  'verification.max_face_turn_degrees': 25,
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
  // Field lengths and choices. Enforced by the API and sent to the app in GET /config.
  'profile.name_max': 30,
  'profile.pronouns_max': 30,
  'profile.bio_max': 500,
  'profile.education_max': 100,
  'profile.profession_max': 100,
  'profile.interests_max': 10,
  'profile.prompts_max': 3,
  'profile.prompt_answer_max': 200,
  'preferences.age_max': 99,
  'preferences.distance_min_km': 2,
  'preferences.distance_max_km': 200,
  'likes.note_max': 140,
  'messages.date_place_max': 120,
  'messages.date_note_max': 200,
  'messages.gif_query_max': 50,
  'reports.details_max': 1000,
  'appeals.statement_min': 20,
  'appeals.statement_max': 2000,
  'support.subject_max': 120,
  'support.message_max': 4000,
  'account.deletion_reason_max': 500,
  'growth.invite_code_max': 32,
  'verification.max_bytes': 10 * 1024 * 1024,
};

/**
 * Allowed values for settings whose wrong value would lock members out of a form. The minimum and
 * maximum of a pair have separate ranges, so they can never cross.
 */
const TEXT = [1, 20_000];
export const SETTING_RANGES = {
  'discovery.ranking_v3_percent': [0, 100],
  // New members may have to fill all of them, and the app can order at most 12.
  'discovery.max_photos': [1, 12],
  'discovery.require_all_photos': [0, 1],
  'compatibility.enabled': [0, 1],
  'ai.enabled': [0, 1],
  'ai.daily_requests': [1, 1000],
  'ai.monthly_budget_usd': [0, 100_000],
  'safety.checkin_enabled': [0, 1],
  'safety.checkin_grace_minutes': [10, 180],
  'rewards.enabled': [0, 1],
  'rewards.super_like_points': [10, 100_000],
  'rewards.boost_points': [10, 100_000],
  'rewards.invite_points': [0, 100_000],
  'rewards.invite_friend_points': [0, 100_000],
  'rewards.invite_monthly_max': [1, 1000],
  'media.auto_approve_mode': [0, 2],
  'profile.name_max': TEXT,
  'profile.pronouns_max': TEXT,
  'profile.bio_max': TEXT,
  'profile.education_max': TEXT,
  'profile.profession_max': TEXT,
  'profile.interests_max': [1, 100],
  'profile.prompts_max': [1, 100],
  'profile.prompt_answer_max': TEXT,
  'preferences.age_max': [19, 120],
  'preferences.distance_min_km': [1, 50],
  'preferences.distance_max_km': [51, 20_000],
  'likes.note_max': TEXT,
  'messages.date_place_max': TEXT,
  'messages.date_note_max': TEXT,
  'messages.gif_query_max': [1, 500],
  'reports.details_max': TEXT,
  'appeals.statement_min': [1, 500],
  'appeals.statement_max': [501, 20_000],
  'support.subject_max': [3, 1000],
  'support.message_max': [10, 20_000],
  'account.deletion_reason_max': TEXT,
  'growth.invite_code_max': [4, 100],
  'verification.max_bytes': [100_000, 100_000_000],
  'verification.face_check_enabled': [0, 1],
  'verification.attempts_per_day': [1, 20],
  'verification.onboarding_mode': [0, 2],
  'verification.min_face_percent': [5, 90],
  'verification.max_face_turn_degrees': [5, 90],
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
