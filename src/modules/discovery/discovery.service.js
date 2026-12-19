import crypto from 'node:crypto';
import { prisma, lockPair, canonicalPair } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';
import { forbidden, notFound, tooMany } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { audit } from '../../common/audit.js';
import { ageFromDob, dobRangeForAges } from '../profiles/profile.helpers.js';
import { publicProfile, PUBLIC_PROFILE_INCLUDE } from '../profiles/profile.serializer.js';
import { profileExtras } from '../profiles/profileExtras.js';
import { bothSuperLiked } from '../matches/superMatch.js';
import { notify } from '../notifications/notifications.service.js';
import { isGranted } from '../account/consents.service.js';
import { accessFor, accessWhere, requireAccess, waitlistView } from '../growth/growth.service.js';
import { boostedIds, consumeCredit, creditBalances, entitlementsFor, membersWithFeature, notHiddenByIncognito, requireFeature } from '../billing/billing.service.js';
import { cellDistanceKm, coveringPrefixes, distanceBand } from './geo.js';
import { filtersActive, filtersOf, filtersWhere } from './filters.js';
import { filterFor, filterReason } from '../chat/messageFilter.js';
import { carryNotesIntoChat, likedItemView, noteText, prepareLikeNote, resolveLikedItem } from './likeNotes.js';
import { compatibility, personalityFit } from '../compatibility/compatibility.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { factsOf, traitsOf } from '../compatibility/facts.js';
import { tasteFor, tasteMatch } from '../compatibility/taste.js';
import { currentTrip } from '../travel/travel.service.js';

const CANDIDATE_POOL = 300;
const DAILY_EXPOSURE_CAP = 400;
const MAX_REASONS = 3;
// Shown when both members chose the same intent (it is on both profiles); "other" has none.
const SAME_INTENT_REASON = {
  dating: 'You’re both open to dating',
  long_term: 'You both want something long-term',
  friendship: 'You’re both looking for friendship',
};

/** True when the admin made the face scan mandatory (verification.onboarding_mode 2). */
export const scanRequired = (s) => s['verification.onboarding_mode'] === 2;

/**
 * Visible-now filter shared by feed and actions: eligible and not under time-bound enforcement. With
 * [scanRequired] (face scan mandatory) only photo-verified members are shown.
 */
export function visibleUserWhere(now = new Date(), { scanRequired: verifiedOnly = false } = {}) {
  return {
    discovery_eligible: true,
    ...(verifiedOnly && { photo_verified_at: { not: null } }),
    is_deleted: false,
    banned_at: null,
    AND: [
      { OR: [{ suspended_until: null }, { suspended_until: { lt: now } }] },
      { OR: [{ restricted_until: null }, { restricted_until: { lt: now } }] },
    ],
  };
}

/** Every user the viewer must never see: blocks in either direction (FR-SAFE-02). */
export async function blockedIdsFor(userId) {
  const rows = await prisma.tbl_user_block.findMany({
    where: { OR: [{ blocker_user_id: userId }, { blocked_user_id: userId }] },
    select: { blocker_user_id: true, blocked_user_id: true },
  });
  return new Set(rows.map((r) => (r.blocker_user_id === userId ? r.blocked_user_id : r.blocker_user_id)));
}

export async function isBlockedEitherWay(a, b, db = prisma) {
  const n = await db.tbl_user_block.count({
    where: {
      OR: [
        { blocker_user_id: a, blocked_user_id: b },
        { blocker_user_id: b, blocked_user_id: a },
      ],
    },
  });
  return n > 0;
}

function startOfUtcDay(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export async function loadViewer(userId) {
  return prisma.tbl_user_master.findUnique({
    where: { user_id: userId },
    include: {
      profile: true,
      preference: true,
      location_cell: true,
      interests: true,
      prompt_answers: { where: { moderation_status: 'approved' }, select: { prompt_id: true } },
    },
  });
}

/** Everyone Discover leaves out for a member: themselves, blocks, people they liked, matched or passed lately. */
export async function excludedFor(userId, s, now = new Date()) {
  const passCutoff = new Date(now.getTime() - s['discovery.pass_cooldown_days'] * 86_400_000);
  const [likes, passes, matches, blocked] = await Promise.all([
    prisma.tbl_user_like.findMany({ where: { actor_user_id: userId }, select: { target_user_id: true } }),
    prisma.tbl_user_pass_history.findMany({
      where: { actor_user_id: userId, created_date: { gte: passCutoff } },
      select: { target_user_id: true },
    }),
    prisma.tbl_match_master.findMany({
      where: { OR: [{ user_low_id: userId }, { user_high_id: userId }] },
      select: { user_low_id: true, user_high_id: true },
    }),
    blockedIdsFor(userId),
  ]);
  const exclude = new Set([userId, ...blocked]);
  likes.forEach((l) => exclude.add(l.target_user_id));
  passes.forEach((p) => exclude.add(p.target_user_id));
  matches.forEach((m) => exclude.add(m.user_low_id === userId ? m.user_high_id : m.user_low_id));
  return exclude;
}

/**
 * Hard filters (SRS §3.3) for profiles a viewer may see: visible now, inside the viewer's distance
 * cells, and accepted by both members' age, gender and intent preferences (FR-DISC-01). The exact
 * distance check (cellDistanceKm) and exclusions such as blocks and earlier actions are the caller's.
 */
export function candidateWhere(viewer, now = new Date(), { gated = false, scanRequired: verifiedOnly = false } = {}) {
  const pref = viewer.preference;
  const viewerAge = ageFromDob(viewer.profile.date_of_birth, now);
  const { earliest, latest } = dobRangeForAges(pref.age_min, pref.age_max, now);
  const prefixes = coveringPrefixes(viewer.location_cell.geohash, pref.distance_km);
  return {
    ...visibleUserWhere(now, { scanRequired: verifiedOnly }),
    // City launch gating (FR-GRO-01): only members in open cities or with an invite.
    // Incognito members (Gold) appear only to people they liked; gating adds open cities (FR-GRO-01).
    AND: [...visibleUserWhere(now).AND, notHiddenByIncognito(viewer.user_id, now), ...(gated ? [accessWhere()] : [])],
    location_cell: { is: { OR: prefixes.map((p) => ({ geohash: { startsWith: p } })) } },
    profile: {
      is: {
        discovery_paused: false,
        date_of_birth: { gte: earliest, lte: latest },
        ...(pref.gender_preferences.length ? { gender: { in: pref.gender_preferences } } : {}),
      },
    },
    // Mutual: the candidate's own preferences must accept the viewer too (FR-DISC-01).
    preference: {
      is: {
        age_min: { lte: viewerAge },
        age_max: { gte: viewerAge },
        ...(pref.intent_preferences.length ? { intent: { in: pref.intent_preferences } } : {}),
        AND: [
          { OR: [{ gender_preferences: { isEmpty: true } }, { gender_preferences: { has: viewer.profile.gender } }] },
          { OR: [{ intent_preferences: { isEmpty: true } }, { intent_preferences: { has: pref.intent } }] },
        ],
      },
    },
  };
}

/** Stable 0–99 bucket per member, so a member keeps one ranking variant while a rollout runs. */
function rolloutBucket(userId, salt) {
  return crypto.createHash('sha256').update(`${salt}:${userId}`).digest().readUInt16BE(0) % 100;
}

/**
 * Response-rate signal: per member, the conversations of the last 30 days in which the other person
 * wrote, and how many of those the member wrote in too. Only senders are counted; bodies stay sealed.
 */
export async function responseStats(userIds) {
  if (!userIds.length) return new Map();
  const rows = await prisma.$queryRaw`
    SELECT x.user_id, count(*)::int AS received, (count(*) FILTER (WHERE x.replied))::int AS replied
    FROM (
      SELECT p.user_id, bool_or(m.sender_user_id = p.user_id) AS replied
      FROM unnest(${userIds}::bigint[]) AS p(user_id)
      JOIN tbl_match_master mm ON p.user_id IN (mm.user_low_id, mm.user_high_id)
      JOIN tbl_conversation c ON c.match_id = mm.match_id
      JOIN tbl_message m ON m.conversation_id = c.conversation_id
      WHERE m.created_date > now() - interval '30 days' AND NOT m.is_deleted
      GROUP BY p.user_id, c.conversation_id
      HAVING bool_or(m.sender_user_id <> p.user_id)
    ) x
    GROUP BY x.user_id`;
  return new Map(rows.map((r) => [r.user_id, { received: r.received, replied: r.replied }]));
}

/**
 * What a member paid for moves them up, never past the filters or the daily exposure cap: a Boost (FR-MON-05)
 * for its 30 minutes, or a little all the time where their plan includes it. The larger counts, not both.
 */
const paidPoints = (id, ctx) => Math.max(ctx.boosted?.has(id) ? 5 : 0, ctx.prioritised?.has(id) ? ctx.priorityPoints : 0);

/**
 * Rules-based, explainable ranking (SRS §3.3 "Ranking approach").
 * Hard filters run in SQL; soft signals order the eligible pool. Protected attributes
 * (gender, age, religion, ...) are eligibility inputs only, never scoring signals.
 * Reasons are facts from both profiles. Response rate and likes received stay silent:
 * free members see only a count of their likes (SRS entitlement matrix).
 */
export function scoreCandidate(c, ctx) {
  // Personalisation withdrawn (FR-ACC-04): recent activity only, no profile-based signals.
  if (ctx.personalized === false) {
    const idle = c.last_active_at ? (ctx.now - c.last_active_at) / 86_400_000 : 30;
    const superLikedMe = ctx.superLikers.has(c.user_id);
    const reasons = [...(superLikedMe ? ['They super liked you'] : []), ...(idle < 1 ? ['Active recently'] : [])];
    return { score: -idle + (superLikedMe ? 4 : 0) + paidPoints(c.user_id, ctx) + Math.random() * 0.5, reasons };
  }
  const shared = c.interests.filter((i) => ctx.interestIds.has(i.interest_id));
  const daysIdle = c.last_active_at ? (ctx.now - c.last_active_at) / 86_400_000 : 30;
  const superLiked = ctx.superLikers.has(c.user_id);
  let score = shared.length * 3;
  score += daysIdle < 1 ? 3 : daysIdle < 3 ? 2 : daysIdle < 7 ? 1 : 0;
  if (c.profile.bio) score += 1;
  if (c.prompt_answers.length > 0) score += 1;
  if (c._count.media >= 2) score += 1;
  if (superLiked) score += 4;

  const reasons = [];
  if (superLiked) reasons.push('They super liked you');
  if (shared.length) {
    const names = shared.slice(0, 2).map((i) => i.interest.name);
    reasons.push(`You both like ${names.join(' and ')}`);
  }

  if (ctx.v2) {
    const sharedPrompts = c.prompt_answers.filter((a) => ctx.promptIds.has(a.prompt_id));
    const sameIntent = c.preference.intent === ctx.intent ? SAME_INTENT_REASON[ctx.intent] : undefined;
    const replies = ctx.responses.get(c.user_id);
    score += Math.min(sharedPrompts.length, 2) * 2;
    if (sameIntent) score += 2;
    if (replies && replies.received >= 3 && replies.replied / replies.received >= 0.6) score += 1.5;
    if (ctx.likers.has(c.user_id)) score += 3;
    if (sameIntent) reasons.push(sameIntent);
    if (sharedPrompts.length) reasons.push(`You both answered “${sharedPrompts[0].prompt.prompt_text}”`);
  }

  if (daysIdle < 1) reasons.push('Active recently');

  if (ctx.v3) {
    // Quiz answers and what this member has liked before. Each moves a profile by at most 3 points (one
    // shared interest), and their reasons come last, so they never push out the ones above.
    const fit = personalityFit(ctx.traits.get(ctx.viewerId), ctx.traits.get(c.user_id));
    if (fit) {
      score += ((fit.score - 50) / 50) * 3;
      if (fit.reasons[0]) reasons.push(fit.reasons[0]);
    }
    const liking = tasteMatch(ctx.taste, c.interests.map((i) => i.interest_id));
    score += liking.value * 3;
    const favourite = c.interests.find((i) => i.interest_id === liking.top);
    if (favourite) reasons.push(`You often like people into ${favourite.interest.name}`);
  }
  score += paidPoints(c.user_id, ctx);
  score += Math.random() * 0.5; // tie-breaker so equal profiles rotate
  return { score, reasons: reasons.slice(0, MAX_REASONS) };
}

export async function getFeed(userId) {
  const s = await getSettings();
  const trip = await currentTrip(userId); // before the viewer: ends a finished trip, which moves them home
  const feed = await feedFor(await loadViewer(userId), s, trip);
  return { ...feed, trip };
}

async function feedFor(viewer, s, trip) {
  const userId = viewer.user_id;
  if (viewer.profile.discovery_paused) return { state: 'paused', items: [] };
  if (!viewer.location_cell) return { state: 'no_location', items: [] };
  const access = await accessFor(userId);
  if (!access.allowed) return { state: access.reason, items: [], waitlist: await waitlistView(userId, access) };
  if (!viewer.discovery_eligible) return { state: 'awaiting_photo_review', items: [] };
  // Face scan mandatory: an unverified member neither sees nor is seen until they complete it.
  if (scanRequired(s) && !viewer.photo_verified_at) return { state: 'verification_required', items: [] };

  // FR-DISC-15: per-user profile-fetch limit to resist scraping.
  await consume(`disc:feed:${userId}`, s['discovery.profile_fetch_per_hour'], 3600, 'DISC_RATE_LIMITED', 'Take a short break and try again soon');

  const now = new Date();
  const pref = viewer.preference;

  // Advanced filters narrow the pool only while the plan includes them (they stay saved otherwise).
  const [filters, entitlements] = await Promise.all([filtersOf(userId), entitlementsFor(userId, now)]);
  const filtered = entitlements.features.advancedFilters === true && filtersActive(filters);

  const exclude = await excludedFor(userId, s, now);

  const base = candidateWhere(viewer, now, { gated: access.gated, scanRequired: scanRequired(s) });
  const candidates = await prisma.tbl_user_master.findMany({
    where: { ...base, AND: [...base.AND, ...(filtered ? filtersWhere(filters, now) : [])], user_id: { notIn: [...exclude] } },
    include: {
      profile: true,
      preference: true,
      location_cell: true,
      interests: { include: { interest: true } },
      prompt_answers: { where: { moderation_status: 'approved' }, select: { prompt_id: true, prompt: { select: { prompt_text: true } } } },
      _count: { select: { media: { where: { is_deleted: false, moderation_status: 'approved' } } } },
    },
    orderBy: { last_active_at: { sort: 'desc', nulls: 'last' } },
    take: CANDIDATE_POOL,
  });

  const dayKey = now.toISOString().slice(0, 10);
  const inRange = candidates
    .map((c) => ({ c, km: cellDistanceKm(viewer.location_cell.geohash, c.location_cell.geohash) }))
    .filter(({ c, km }) => km <= Math.min(pref.distance_km, c.preference.distance_km));

  // Fairness control: cap any single profile's daily exposure (SRS §3.3).
  const exposure = inRange.length
    ? await redis.mget(inRange.map(({ c }) => `exposure:${dayKey}:${c.user_id}`))
    : [];
  const pool = inRange.filter((_, i) => Number(exposure[i] ?? 0) < DAILY_EXPOSURE_CAP);

  const ids = pool.map(({ c }) => c.user_id);
  const personalized = await isGranted(userId, 'personalization');
  const v2 = personalized && rolloutBucket(userId, 'ranking_v2') < s['discovery.ranking_v2_percent'];
  const v3 = v2 && rolloutBucket(userId, 'ranking_v3') < s['discovery.ranking_v3_percent'];
  const showScore = personalized && s['compatibility.enabled'] === 1;
  const priority = s['discovery.priority_enabled'] === 1;
  const [incoming, responses, boosted, prioritised, traits, taste] = await Promise.all([
    ids.length
      ? prisma.tbl_user_like.findMany({ where: { target_user_id: userId, actor_user_id: { in: ids } }, select: { actor_user_id: true, action_type: true } })
      : [],
    v2 ? responseStats(ids) : new Map(),
    boostedIds(ids, now),
    priority ? membersWithFeature(ids, 'priorityDiscovery', now) : new Set(),
    v3 || showScore ? traitsOf([userId, ...ids]) : new Map(),
    v3 ? ifMigrated(() => tasteFor(userId), new Map()) : new Map(),
  ]);
  const ctx = {
    now,
    v2,
    v3,
    viewerId: userId,
    traits,
    taste,
    personalized,
    intent: pref.intent,
    interestIds: new Set(viewer.interests.map((i) => i.interest_id)),
    promptIds: new Set(viewer.prompt_answers.map((a) => a.prompt_id)),
    superLikers: new Set(incoming.filter((l) => l.action_type === 'super_like').map((l) => l.actor_user_id)),
    likers: new Set(incoming.filter((l) => l.action_type === 'like').map((l) => l.actor_user_id)),
    responses,
    boosted,
    prioritised,
    priorityPoints: s['discovery.priority_points'],
  };
  const ranked = pool
    .map((x) => ({ ...x, ...scoreCandidate(x.c, ctx) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, s['discovery.page_size']);

  // `filtersApplied` lets the app suggest loosening filters when the feed runs out.
  if (!ranked.length) return { state: 'end_of_feed', items: [], filtersApplied: filtered };

  const pipeline = redis.pipeline();
  for (const { c } of ranked) pipeline.incr(`exposure:${dayKey}:${c.user_id}`).expire(`exposure:${dayKey}:${c.user_id}`, 172_800);
  await pipeline.exec();

  const full = await prisma.tbl_user_master.findMany({
    where: { user_id: { in: [...ranked.map((r) => r.c.user_id), ...(showScore ? [userId] : [])] } },
    include: PUBLIC_PROFILE_INCLUDE,
  });
  const byId = new Map(full.map((u) => [u.user_id, u]));
  const extrasOf = await profileExtras(userId, full, now);
  const scoreOf = (id) => {
    if (!showScore) return null;
    const { score, label } = compatibility(factsOf(byId.get(userId), traits.get(userId)), factsOf(byId.get(id), traits.get(id)));
    return score === null ? null : { score, label };
  };
  return {
    state: 'ok',
    filtersApplied: filtered,
    items: ranked.map((r) => ({
      ...publicProfile(byId.get(r.c.user_id), {
        viewerInterestIds: ctx.interestIds,
        // On a trip, distances would be from the middle of the city, not from the member.
        distanceBand: trip ? null : distanceBand(r.km),
        ...extrasOf(r.c.user_id),
      }),
      whyYouSeeThis: r.reasons,
      // { score, label }, or null when the two profiles share too little; the breakdown is GET /users/:id/compatibility.
      compatibility: scoreOf(r.c.user_id),
    })),
  };
}

/**
 * Today's allowance from the member's plan (free tier without one), plus Super Like credits bought or
 * granted. Super Likes paid for with a credit are recorded as a credit use, not against the allowance.
 */
async function quotaFor(userId) {
  const since = startOfUtcDay();
  const [e, likes, supers, credits] = await Promise.all([
    entitlementsFor(userId),
    prisma.tbl_user_like.count({ where: { actor_user_id: userId, created_date: { gte: since } } }),
    prisma.tbl_user_like.count({ where: { actor_user_id: userId, action_type: 'super_like', created_date: { gte: since }, paid_with_credit: false } }),
    creditBalances(userId),
  ]);
  const dailySuper = Math.max(0, e.limits.dailySuperLikes - supers);
  return {
    likesRemaining: Math.max(0, e.limits.dailyLikes - likes),
    superLikesRemaining: dailySuper + credits.superLike,
    dailySuperLikesRemaining: dailySuper,
    superLikeCredits: credits.superLike,
    boostCredits: credits.boost,
    plan: e.plan.key,
    resetsAt: new Date(since.getTime() + 86_400_000),
  };
}

/**
 * Like / pass / super like. Match creation runs in one transaction with a pair-level
 * advisory lock, so simultaneous mutual likes produce exactly one match (QA §13.1).
 */
/** `extra`: optional { note, likedItem } for a like or Super Like (see likeNotes.js). */
export async function act(viewerId, targetId, action, extra = {}) {
  const s = await getSettings();
  if (viewerId === targetId) throw notFound();

  const viewer = await prisma.tbl_user_master.findUnique({ where: { user_id: viewerId } });
  if (!viewer.discovery_eligible) throw forbidden('DISC_NOT_ELIGIBLE', 'Your profile needs an approved photo before you can like people');
  if (scanRequired(s) && !viewer.photo_verified_at) throw forbidden('VERIFY_REQUIRED', 'Complete the face scan to like people');
  await requireAccess(viewerId);

  await consume(`disc:burst:${viewerId}`, s['likes.burst_per_minute'], 60, 'DISC_RATE_LIMITED', 'Slow down a little');

  const target = await prisma.tbl_user_master.findFirst({ where: { user_id: targetId, ...visibleUserWhere(new Date(), { scanRequired: scanRequired(s) }) } });
  if (!target || (await isBlockedEitherWay(viewerId, targetId))) throw notFound();

  if (action === 'pass') {
    await prisma.tbl_user_pass_history.upsert({
      where: { actor_user_id_target_user_id: { actor_user_id: viewerId, target_user_id: targetId } },
      create: { actor_user_id: viewerId, target_user_id: targetId },
      update: { created_date: new Date() },
    });
    return { action, matched: false, quota: await quotaFor(viewerId) };
  }

  const noteData = await prepareLikeNote(viewerId, targetId, extra);

  const quota = await quotaFor(viewerId);
  if (quota.likesRemaining <= 0) {
    throw tooMany('DISC_QUOTA_EXCEEDED', 'You have used all your likes for today', Math.ceil((quota.resetsAt - Date.now()) / 1000));
  }
  if (action === 'super_like' && quota.superLikesRemaining <= 0) {
    throw tooMany('DISC_SUPERLIKE_QUOTA_EXCEEDED', 'No Super Likes left today', Math.ceil((quota.resetsAt - Date.now()) / 1000));
  }

  const result = await prisma.$transaction(async (tx) => {
    await lockPair(tx, viewerId, targetId);

    const existing = await tx.tbl_user_like.findUnique({
      where: { actor_user_id_target_user_id: { actor_user_id: viewerId, target_user_id: targetId } },
    });
    if (!existing) {
      // Past today's allowance, a Super Like uses a credit (FR-MON-05).
      let paid = false;
      if (action === 'super_like' && quota.dailySuperLikesRemaining <= 0) {
        if (!(await consumeCredit(tx, viewerId, 'super_like'))) throw tooMany('DISC_SUPERLIKE_QUOTA_EXCEEDED', 'No Super Likes left', Math.ceil((quota.resetsAt - Date.now()) / 1000));
        paid = true;
      }
      await tx.tbl_user_like.create({ data: { actor_user_id: viewerId, target_user_id: targetId, action_type: action, paid_with_credit: paid, ...noteData } });
    }

    const reverse = await tx.tbl_user_like.findUnique({
      where: { actor_user_id_target_user_id: { actor_user_id: targetId, target_user_id: viewerId } },
    });
    if (!reverse || (await isBlockedEitherWay(viewerId, targetId, tx))) return { matched: false, created: !existing };

    const [low, high] = canonicalPair(viewerId, targetId);
    const already = await tx.tbl_match_master.findUnique({ where: { user_low_id_user_high_id: { user_low_id: low, user_high_id: high } } });
    if (already) return { matched: already.status === 'active', match: already, created: false };

    const match = await tx.tbl_match_master.create({
      data: { user_low_id: low, user_high_id: high, conversation: { create: {} } },
      include: { conversation: true },
    });
    // Notes sent with either like open the conversation.
    const mine = await tx.tbl_user_like.findUnique({ where: { actor_user_id_target_user_id: { actor_user_id: viewerId, target_user_id: targetId } } });
    await carryNotesIntoChat(tx, match.conversation.conversation_id, [mine, reverse]);
    return { matched: true, match, created: true, newMatch: true, superMatch: s['matches.super_enabled'] === 1 && bothSuperLiked(mine, reverse) };
  });

  if (result.created && action === 'super_like' && !result.matched) {
    await notify(targetId, { category: 'like', title: 'Someone super liked you', body: 'Open Zuneio to see who.', deepLink: 'zuneio://discover' });
  } else if (result.created && !result.matched && noteData.note_enc) {
    // Generic wording: lock screens never show the note itself.
    const what = noteData.liked_item?.type === 'photo' ? 'your photo' : noteData.liked_item?.type === 'prompt' ? 'your answer' : 'you';
    await notify(targetId, { category: 'like', title: `Someone liked ${what}`, body: 'They left you a note. Open Zuneio to read it.', deepLink: 'zuneio://matches' });
  }
  if (result.newMatch) {
    for (const uid of [viewerId, targetId]) {
      await notify(uid, {
        category: 'match',
        title: result.superMatch ? 'It’s a Super Match!' : 'It’s a match!',
        body: result.superMatch ? 'You both used a Super Like. Open Zuneio to say hello.' : 'You have a new match on Zuneio.',
        deepLink: `zuneio://matches/${result.match.match_id}`,
      });
    }
    await audit({ actorType: 'user', actorId: viewerId, action: 'match.created', objectType: 'match', objectId: result.match.match_id });
  }

  return {
    action,
    matched: result.matched,
    match: result.matched
      ? { matchId: result.match.match_id.toString(), conversationId: result.match.conversation?.conversation_id?.toString() ?? null }
      : null,
    // Both used a Super Like: the app celebrates it differently.
    superMatch: result.superMatch === true,
    quota: await quotaFor(viewerId),
  };
}

export async function likesReceivedCount(userId) {
  const blocked = await blockedIdsFor(userId);
  const matched = await prisma.tbl_match_master.findMany({
    where: { OR: [{ user_low_id: userId }, { user_high_id: userId }] },
    select: { user_low_id: true, user_high_id: true },
  });
  const excluded = [...blocked, ...matched.map((m) => (m.user_low_id === userId ? m.user_high_id : m.user_low_id))];
  return prisma.tbl_user_like.count({ where: { target_user_id: userId, actor_user_id: { notIn: excluded } } });
}

export { quotaFor };

/**
 * Free plan: what the likes are about, without who sent them. Each teaser holds what was liked
 * (the member's own photo or answer), whether it was a Super Like and, for a note, only its first
 * word and length, so the app can draw the rest blurred. Nothing identifies the sender, and the
 * full note never leaves the server until the member upgrades or matches.
 */
export async function likesReceivedTeasers(userId) {
  const blocked = await blockedIdsFor(userId);
  const matched = await prisma.tbl_match_master.findMany({ where: { OR: [{ user_low_id: userId }, { user_high_id: userId }] }, select: { user_low_id: true, user_high_id: true } });
  const excluded = [...blocked, ...matched.map((m) => (m.user_low_id === userId ? m.user_high_id : m.user_low_id))];
  const likes = await prisma.tbl_user_like.findMany({
    where: { target_user_id: userId, actor_user_id: { notIn: excluded }, actor: visibleUserWhere(new Date(), { scanRequired: scanRequired(await getSettings()) }) },
    // Notes first: they are what's worth seeing.
    orderBy: [{ created_date: 'desc' }],
    take: 30,
  });
  const filter = await filterFor(userId);
  const out = [];
  for (const l of likes) {
    const note = noteText(l);
    // A note their filter hides is still counted as one, but its first word isn't shown.
    const words = note && !filterReason(filter, note) ? note.split(/\s+/) : [];
    out.push({
      superLike: l.action_type === 'super_like',
      likedItem: l.liked_item ? likedItemView(await resolveLikedItem(userId, l.liked_item)) : null,
      note: note ? { opening: words.length > 1 ? words[0].slice(0, 14) : null, length: [...note].length } : null,
      likedAt: l.created_date,
    });
  }
  return out.sort((a, b) => Number(Boolean(b.note)) - Number(Boolean(a.note)));
}

/** See who liked you (Premium and up): people who liked the member and are still visible to them. */
export async function likesReceivedList(userId) {
  await requireFeature(userId, 'seeWhoLiked', 'Seeing who liked you is part of Premium');
  const blocked = await blockedIdsFor(userId);
  const matched = await prisma.tbl_match_master.findMany({ where: { OR: [{ user_low_id: userId }, { user_high_id: userId }] }, select: { user_low_id: true, user_high_id: true } });
  const excluded = [...blocked, ...matched.map((m) => (m.user_low_id === userId ? m.user_high_id : m.user_low_id))];
  const likes = await prisma.tbl_user_like.findMany({
    where: { target_user_id: userId, actor_user_id: { notIn: excluded }, actor: visibleUserWhere(new Date(), { scanRequired: scanRequired(await getSettings()) }) },
    orderBy: { created_date: 'desc' },
    take: 100,
  });
  const users = await prisma.tbl_user_master.findMany({ where: { user_id: { in: likes.map((l) => l.actor_user_id) } }, include: PUBLIC_PROFILE_INCLUDE });
  const byId = new Map(users.map((u) => [u.user_id, u]));
  const extrasOf = await profileExtras(userId, users);
  const items = new Map();
  for (const l of likes) {
    if (l.liked_item && byId.has(l.actor_user_id)) items.set(l.like_id, likedItemView(await resolveLikedItem(userId, l.liked_item)));
  }
  const filter = await filterFor(userId);
  return likes.filter((l) => byId.has(l.actor_user_id)).map((l) => ({
    ...publicProfile(byId.get(l.actor_user_id), extrasOf(l.actor_user_id)),
    superLike: l.action_type === 'super_like',
    likedAt: l.created_date,
    // What they liked on your profile (if it's still there) and what they said.
    note: noteText(l),
    noteFiltered: filterReason(filter, noteText(l)) !== null,
    likedItem: items.get(l.like_id) ?? null,
  }));
}

/** Rewind (Premium and up): brings back the last person passed in the past day. */
export async function rewindLastPass(userId) {
  await requireFeature(userId, 'rewind', 'Rewind is part of Premium');
  const last = await prisma.tbl_user_pass_history.findFirst({ where: { actor_user_id: userId, created_date: { gte: new Date(Date.now() - 86_400_000) } }, orderBy: { created_date: 'desc' } });
  if (!last) throw notFound('DISC_NOTHING_TO_REWIND', 'There’s nobody to bring back');
  await prisma.tbl_user_pass_history.delete({ where: { pass_id: last.pass_id } });
  const u = await prisma.tbl_user_master.findFirst({
    where: { user_id: last.target_user_id, ...visibleUserWhere(new Date(), { scanRequired: scanRequired(await getSettings()) }) },
    include: PUBLIC_PROFILE_INCLUDE,
  });
  if (!u || (await isBlockedEitherWay(userId, last.target_user_id))) throw notFound('DISC_NOTHING_TO_REWIND', 'There’s nobody to bring back');
  return publicProfile(u, (await profileExtras(userId, [u]))(u.user_id));
}
