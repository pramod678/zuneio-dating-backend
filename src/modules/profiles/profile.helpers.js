import { prisma } from '../../common/prisma.js';
import { getSettings } from '../../common/settings.js';

/** Age in whole years from a UTC date of birth. DOB itself is never shown to others. */
export function ageFromDob(dob, now = new Date()) {
  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  const m = now.getUTCMonth() - dob.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < dob.getUTCDate())) age -= 1;
  return age;
}

/** Date-of-birth window for people aged [minAge, maxAge] today. */
export function dobRangeForAges(minAge, maxAge, now = new Date()) {
  const y = now.getUTCFullYear();
  const latest = new Date(Date.UTC(y - minAge, now.getUTCMonth(), now.getUTCDate()));
  const earliest = new Date(Date.UTC(y - maxAge - 1, now.getUTCMonth(), now.getUTCDate() + 1));
  return { earliest, latest };
}

/** How many photos a new member adds before they can finish signing up. */
export const photosToJoin = (s) => (s['discovery.require_all_photos'] === 1 ? s['discovery.max_photos'] : s['discovery.min_approved_photos']);

const REQUIRED_FIELDS = [
  ['display_name', 'Add your name'],
  ['gender', 'Choose your gender'],
];

/**
 * Profile completeness with specific, non-judgmental suggestions (FR-PROF-10).
 * `blocking` items prevent finishing onboarding or entering discovery.
 */
export async function completenessOf(userId) {
  const s = await getSettings();
  const user = await prisma.tbl_user_master.findUnique({
    where: { user_id: userId },
    include: {
      profile: true,
      preference: true,
      location_cell: true,
      media: { where: { is_deleted: false } },
      _count: { select: { interests: true, prompt_answers: true } },
    },
  });
  const blocking = [];
  const suggestions = [];
  for (const [field, label] of REQUIRED_FIELDS) if (!user.profile?.[field]) blocking.push({ key: field, label });
  if (!user.preference?.intent) blocking.push({ key: 'intent', label: 'Tell people what you are looking for' });
  if (!user.location_cell) blocking.push({ key: 'location', label: 'Allow approximate location so we can show people nearby' });

  const live = user.media.filter((m) => m.moderation_status !== 'rejected' && m.moderation_status !== 'pending_upload');
  const approved = user.media.filter((m) => m.moderation_status === 'approved');
  // Members who have already joined keep the lower number, so a new rule never hides them.
  const missing = (user.account_status === 'onboarding' ? photosToJoin(s) : s['discovery.min_approved_photos']) - live.length;
  if (missing > 0) blocking.push({ key: 'photos', label: `Add ${missing}${live.length ? ' more' : ''} ${missing === 1 ? 'photo' : 'photos'}` });

  if (live.length < 2) suggestions.push({ key: 'photos', label: 'Add a second photo' });
  if (!user.profile?.bio) suggestions.push({ key: 'bio', label: 'Write a short bio' });
  if (user._count.interests < 3) suggestions.push({ key: 'interests', label: 'Pick a few more interests' });
  if (user._count.prompt_answers < 1) suggestions.push({ key: 'prompts', label: 'Answer a prompt to start conversations' });

  const totalChecks = REQUIRED_FIELDS.length + 3 + 4;
  const done = totalChecks - blocking.length - suggestions.length;
  return {
    percent: Math.max(0, Math.round((done / totalChecks) * 100)),
    blocking,
    suggestions,
    approvedPhotoCount: approved.length,
    pendingPhotoCount: live.length - approved.length,
    user,
  };
}

/**
 * Recompute the cached discovery_eligible flag (SRS §3.3 hard filters). Called whenever
 * profile, media, preferences, location or account status change. Time-bound enforcement
 * (restricted/suspended/banned) is filtered at query time so expiry needs no job.
 */
export async function recomputeEligibility(userId) {
  const s = await getSettings();
  const c = await completenessOf(userId);
  const { user } = c;
  const eligible =
    user.account_status === 'active' &&
    !user.is_deleted &&
    !user.profile?.discovery_paused &&
    c.blocking.length === 0 &&
    c.approvedPhotoCount >= s['discovery.min_approved_photos'];
  if (eligible !== user.discovery_eligible) {
    await prisma.tbl_user_master.update({ where: { user_id: userId }, data: { discovery_eligible: eligible } });
  }
  return eligible;
}
