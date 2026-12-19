import { prisma } from '../../common/prisma.js';
import { conflict, forbidden, notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { isGranted } from '../account/consents.service.js';
import { requireFeature } from '../billing/billing.service.js';
import { compatibility } from '../compatibility/compatibility.js';
import { factsOf, traitsOf } from '../compatibility/facts.js';
import { accessFor } from '../growth/growth.service.js';
import { ageFromDob } from '../profiles/profile.helpers.js';
import { PUBLIC_PROFILE_INCLUDE } from '../profiles/profile.serializer.js';
import { createReport } from '../safety/safety.service.js';
import { currentTrip } from '../travel/travel.service.js';
import { act, candidateWhere, excludedFor, isBlockedEitherWay, loadViewer, scanRequired, visibleUserWhere } from './discovery.service.js';
import { cellDistanceKm, distanceBand } from './geo.js';

/**
 * Mystery Match: once a day, one person a member has much in common with, introduced by what they wrote and
 * share. No name, no photo, and nothing that leads to the profile: the app only gets the id of the
 * introduction. "Yes" is an ordinary like, so both learn who it was only when both said yes to each other.
 *
 * It follows Discover's rules both ways (preferences, distance, blocks, incognito). Where it can, two people are
 * introduced to each other on the same day.
 */
const DAY = 86_400_000;
const INDIA = 330 * 60_000;
const POOL = 200;
/** Not the same person again for this long. The rows are deleted after it. */
const KEEP_DAYS = 60;
const PROMPTS = 2;

/** The day in India `now` is in, as stored, and when the next one starts. */
export function mysteryDay(now = new Date()) {
  const local = new Date(now.getTime() + INDIA);
  const day = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return { day: new Date(day), next: new Date(day + DAY - INDIA) };
}

async function allowed(userId) {
  const s = await getSettings();
  if (s['mystery.enabled'] !== 1) throw forbidden('MYSTERY_OFF', 'Mystery Match isn’t available at the moment');
  await requireFeature(userId, 'mysteryMatch');
  return s;
}

/** Why Discover would be closed to this member, in the feed's own words. Null when it is open. */
async function closed(viewer, access, s) {
  if (viewer.profile.discovery_paused) return 'paused';
  if (!viewer.location_cell) return 'no_location';
  if (!access.allowed) return access.reason;
  if (!viewer.discovery_eligible) return 'awaiting_photo_review';
  return scanRequired(s) && !viewer.photo_verified_at ? 'verification_required' : null;
}

/** Everyone who could be introduced to the viewer, best first: { id, km }. */
async function candidates(viewer, access, s, now) {
  const userId = viewer.user_id;
  const { day } = mysteryDay(now);
  const [exclude, before] = await Promise.all([excludedFor(userId, s, now), prisma.tbl_mystery_pick.findMany({ where: { user_id: userId }, select: { other_user_id: true } })]);
  before.forEach((p) => exclude.add(p.other_user_id));
  const rows = await prisma.tbl_user_master.findMany({
    where: { ...candidateWhere(viewer, now, { gated: access.gated, scanRequired: scanRequired(s) }), user_id: { notIn: [...exclude] } },
    include: { ...PUBLIC_PROFILE_INCLUDE, media: false, location_cell: true },
    orderBy: { last_active_at: { sort: 'desc', nulls: 'last' } },
    take: POOL,
  });
  const near = rows
    .map((c) => ({ c, km: cellDistanceKm(viewer.location_cell.geohash, c.location_cell.geohash) }))
    .filter(({ c, km }) => km <= Math.min(viewer.preference.distance_km, c.preference.distance_km));
  if (!near.length) return [];
  const ids = near.map(({ c }) => c.user_id);
  const [today, me, traits, personalized] = await Promise.all([
    prisma.tbl_mystery_pick.findMany({ where: { pick_day: day, OR: [{ other_user_id: { in: ids } }, { user_id: { in: ids }, other_user_id: userId }] }, select: { user_id: true, other_user_id: true } }),
    prisma.tbl_user_master.findUnique({ where: { user_id: userId }, include: PUBLIC_PROFILE_INCLUDE }),
    traitsOf([userId, ...ids]),
    isGranted(userId, 'personalization'),
  ]);
  const times = new Map();
  for (const p of today) times.set(p.other_user_id, (times.get(p.other_user_id) ?? 0) + 1);
  const meToday = new Set(today.filter((p) => p.other_user_id === userId).map((p) => p.user_id));
  const mine = factsOf(me, traits.get(userId));
  return near
    .filter(({ c }) => meToday.has(c.user_id) || (times.get(c.user_id) ?? 0) < s['mystery.per_person_max'])
    .map(({ c, km }) => ({
      id: c.user_id,
      km,
      // Someone who is being introduced to this member today comes first. Without personalised suggestions nothing
      // from the profiles is compared; then it is chance.
      rank: (meToday.has(c.user_id) ? 1000 : 0) + (personalized ? (compatibility(mine, factsOf(c, traits.get(c.user_id))).score ?? 0) : 0) + Math.random() * 8,
    }))
    .sort((a, b) => b.rank - a.rank);
}

/** Introduces the viewer to the other one as well, if that would be new to them and they have nobody yet today. */
async function introduceBack(userId, other, day, now) {
  const incognito = await prisma.tbl_user_visibility_setting.count({ where: { user_id: userId, incognito_until: { gt: now } } });
  if (incognito) return;
  const [likes, passes, before] = await Promise.all([
    prisma.tbl_user_like.count({ where: { actor_user_id: other, target_user_id: userId } }),
    prisma.tbl_user_pass_history.count({ where: { actor_user_id: other, target_user_id: userId } }),
    prisma.tbl_mystery_pick.count({ where: { user_id: other, other_user_id: userId } }),
  ]);
  if (likes + passes + before === 0) await prisma.tbl_mystery_pick.createMany({ data: [{ user_id: other, other_user_id: userId, pick_day: day }], skipDuplicates: true });
}

/** The other one, if they may still be shown: visible, not blocked, and not a match or someone already decided on. */
async function stillThere(pick, s, now) {
  const [user, blocked, like, matched] = await Promise.all([
    prisma.tbl_user_master.findFirst({ where: { user_id: pick.other_user_id, ...visibleUserWhere(now, { scanRequired: scanRequired(s) }), profile: { is: { discovery_paused: false } } }, include: { ...PUBLIC_PROFILE_INCLUDE, media: false, location_cell: true } }),
    isBlockedEitherWay(pick.user_id, pick.other_user_id),
    prisma.tbl_user_like.count({ where: { actor_user_id: pick.user_id, target_user_id: pick.other_user_id } }),
    prisma.tbl_match_master.count({ where: { OR: [{ user_low_id: pick.user_id, user_high_id: pick.other_user_id }, { user_low_id: pick.other_user_id, user_high_id: pick.user_id }] } }),
  ]);
  return user && user.location_cell && !blocked && !matched && !(like && !pick.choice) ? user : null;
}

async function pickView(pick, viewer, other, now) {
  const userId = viewer.user_id;
  const [trip, personalized, s, me, traits] = await Promise.all([
    currentTrip(userId),
    isGranted(userId, 'personalization'),
    getSettings(),
    prisma.tbl_user_master.findUnique({ where: { user_id: userId }, include: PUBLIC_PROFILE_INCLUDE }),
    traitsOf([userId, pick.other_user_id]),
  ]);
  const score = personalized && s['compatibility.enabled'] === 1;
  const { score: n, label, reasons, talkAbout } = compatibility(factsOf(me, traits.get(userId)), factsOf(other, traits.get(other.user_id)));
  const mine = new Set(me.interests.map((i) => i.interest_id));
  const name = other.profile.display_name.toLowerCase();
  const hidden = new Set(other.visibility?.hidden_fields ?? []);
  return {
    id: pick.pick_id,
    age: ageFromDob(other.profile.date_of_birth, now),
    intent: other.preference?.intent ?? null,
    verified: Boolean(other.photo_verified_at),
    distanceBand: trip || hidden.has('distance') ? null : distanceBand(cellDistanceKm(viewer.location_cell.geohash, other.location_cell.geohash)),
    compatibility: score && n !== null ? { score: n, label } : null,
    reasons: score ? reasons.slice(0, 3) : [],
    talkAbout: score ? talkAbout.slice(0, 2) : [],
    interests: other.interests.slice(0, 8).map((i) => ({ name: i.interest.name, icon: i.interest.icon, shared: mine.has(i.interest_id) })),
    // An answer with their name in it would give them away.
    prompts: other.prompt_answers.filter((a) => a.moderation_status === 'approved' && !a.answer_text.toLowerCase().includes(name)).slice(0, PROMPTS).map((a) => ({ prompt: a.prompt.prompt_text, answer: a.answer_text })),
    choice: pick.choice,
  };
}

/** Today's introduction: { state, nextAt, pick }. `state` is ok, none, or why Discover is closed. */
export async function mysteryFor(userId, now = new Date()) {
  const s = await allowed(userId);
  await consume(`mystery:${userId}`, 60, 3600, 'DISC_RATE_LIMITED', 'Take a short break and try again soon');
  const { day, next } = mysteryDay(now);
  const viewer = await loadViewer(userId);
  const access = viewer.location_cell ? await accessFor(userId) : { allowed: true };
  const reason = await closed(viewer, access, s);
  if (reason) return { state: reason, nextAt: next, pick: null };

  const key = { user_id_pick_day: { user_id: userId, pick_day: day } };
  let pick = await prisma.tbl_mystery_pick.findUnique({ where: key });
  if (!pick) {
    const [best] = await candidates(viewer, access, s, now);
    // Nobody new today. Asking again later in the day looks again.
    if (!best) return { state: 'none', nextAt: next, pick: null };
    await prisma.tbl_mystery_pick.createMany({ data: [{ user_id: userId, other_user_id: best.id, pick_day: day }], skipDuplicates: true });
    pick = await prisma.tbl_mystery_pick.findUnique({ where: key });
    await introduceBack(userId, pick.other_user_id, day, now);
  }
  const other = await stillThere(pick, s, now);
  if (!other) return { state: 'none', nextAt: next, pick: null };
  return { state: 'ok', nextAt: next, pick: await pickView(pick, viewer, other, now) };
}

/** "Yes" likes them, with the day's likes and everything a like does. "No" only closes the card. */
export async function decideMystery(userId, id, choice, now = new Date()) {
  const s = await allowed(userId);
  const { day } = mysteryDay(now);
  const pick = await prisma.tbl_mystery_pick.findFirst({ where: { pick_id: id, user_id: userId, pick_day: day } });
  if (!pick) throw notFound('MYSTERY_OVER', 'That one was for another day');
  if (pick.choice) throw conflict('MYSTERY_DECIDED', 'You’ve already answered this one');
  if (choice === 'yes' && !(await stillThere(pick, s, now))) throw notFound('MYSTERY_GONE', 'They’re not here any more');
  const { count } = await prisma.tbl_mystery_pick.updateMany({ where: { pick_id: id, choice: null }, data: { choice, decided_at: now } });
  if (!count) throw conflict('MYSTERY_DECIDED', 'You’ve already answered this one');
  if (choice === 'no') return { choice, matched: false, match: null };
  try {
    const { matched, match, superMatch, quota } = await act(userId, pick.other_user_id, 'like');
    // A match is the moment they learn who it was.
    return { choice, matched, match, superMatch, quota, ...(matched ? { userId: pick.other_user_id } : {}) };
  } catch (err) {
    // Out of likes, for example: the card stays open.
    await prisma.tbl_mystery_pick.updateMany({ where: { pick_id: id }, data: { choice: null, decided_at: null } });
    throw err;
  }
}

/**
 * Reports what someone wrote without learning who they are. It closes the card too. There is no "block as well":
 * the list of blocked members has their name in it, and nobody is introduced twice anyway.
 */
export async function reportMystery(userId, id, { reasonCode, details }, idempotencyKey) {
  const pick = await prisma.tbl_mystery_pick.findFirst({ where: { pick_id: id, user_id: userId } });
  if (!pick) throw notFound('MYSTERY_OVER', 'That one was for another day');
  const { referenceCode } = await createReport(userId, { reportedUserId: pick.other_user_id, contentType: 'profile', reasonCode, details, alsoBlock: false }, idempotencyKey);
  await prisma.tbl_mystery_pick.updateMany({ where: { pick_id: id, choice: null }, data: { choice: 'no', decided_at: new Date() } });
  return { referenceCode };
}

/** Scheduled: introductions old enough to happen again. */
export async function mysterySweep(now = new Date()) {
  return { picks: (await prisma.tbl_mystery_pick.deleteMany({ where: { pick_day: { lt: new Date(now.getTime() - KEEP_DAYS * DAY) } } })).count };
}
