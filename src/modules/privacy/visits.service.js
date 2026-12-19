import { prisma } from '../../common/prisma.js';
import { forbidden } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { entitlementsFor, notHiddenByIncognito } from '../billing/billing.service.js';
import { blockedIdsFor, isBlockedEitherWay, scanRequired, visibleUserWhere } from '../discovery/discovery.service.js';
import { publicProfile, PUBLIC_PROFILE_INCLUDE } from '../profiles/profile.serializer.js';
import { profileExtras } from '../profiles/profileExtras.js';

/**
 * Profile visitors. Everyone sees how many people opened their full profile. Names are give and take: a
 * member is named only if they share their own visits, and only someone who shares theirs sees names.
 * Nothing is recorded while a member is in incognito, or about people who already matched.
 */
const DAY = 86_400_000;
const PAGE = 30;
export const utcDay = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

const settingOf = (userId) => prisma.tbl_privacy_setting.findUnique({ where: { user_id: userId } });

/** The member opened someone's full profile. Says nothing back about whether it was counted. */
export async function recordVisit(user, ownerId, now = new Date()) {
  const s = await getSettings();
  const me = user.user_id;
  if (s['visits.enabled'] !== 1 || ownerId === me) return false;
  await consume(`profile:visit:${me}`, s['discovery.profile_fetch_per_hour'], 3600, 'DISC_RATE_LIMITED', 'Take a short break and try again soon');
  return ifMigrated(async () => {
    const [low, high] = me < ownerId ? [me, ownerId] : [ownerId, me];
    const [owner, blocked, match, visibility, mine] = await Promise.all([
      prisma.tbl_user_master.count({ where: { user_id: ownerId, ...visibleUserWhere(now, { scanRequired: scanRequired(s) }) } }),
      isBlockedEitherWay(me, ownerId),
      prisma.tbl_match_master.findUnique({ where: { user_low_id_user_high_id: { user_low_id: low, user_high_id: high } }, select: { status: true } }),
      prisma.tbl_user_visibility_setting.findUnique({ where: { user_id: me }, select: { incognito_until: true } }),
      settingOf(me),
    ]);
    if (!owner || blocked || match?.status === 'active' || (visibility?.incognito_until && visibility.incognito_until > now)) return false;
    const key = { owner_user_id: ownerId, viewer_user_id: me, visit_day: utcDay(now) };
    const data = { shared: mine?.share_visits ?? false, last_at: now };
    await prisma.tbl_profile_visit.upsert({ where: { owner_user_id_viewer_user_id_visit_day: key }, create: { ...key, ...data }, update: data });
    return true;
  }, false);
}

const isoDay = (d) => d.toISOString().slice(0, 10);
const people = async (ownerId, from, to) => {
  const [row] = await prisma.$queryRaw`
    SELECT count(DISTINCT viewer_user_id)::int AS n FROM tbl_profile_visit
    WHERE owner_user_id = ${ownerId} AND visit_day >= ${isoDay(from)}::date AND visit_day < ${isoDay(to)}::date`;
  return row.n;
};

/** This week's and last week's visitors, and whether the plan and the member's own choice allow more. */
export async function visitorSummary(userId, now = new Date()) {
  const tomorrow = new Date(utcDay(now).getTime() + DAY);
  const back = (days) => new Date(tomorrow.getTime() - days * DAY);
  const [week, weekBefore, setting, e] = await Promise.all([people(userId, back(7), tomorrow), people(userId, back(14), back(7)), settingOf(userId), entitlementsFor(userId)]);
  return { week, weekBefore, sharing: setting?.share_visits ?? false, included: Boolean(e.features.profileVisitors) };
}

const assertOn = async () => {
  const s = await getSettings();
  if (s['visits.enabled'] !== 1) throw forbidden('VISITS_OFF', 'Profile visitors aren’t available at the moment');
  return s;
};

export async function visitors(userId, { offset = 0 } = {}, now = new Date()) {
  const s = await assertOn();
  const summary = await visitorSummary(userId, now);
  if (!summary.included) return { ...summary, days: null, items: null, nextOffset: null };

  const first = new Date(utcDay(now).getTime() - 29 * DAY);
  const counts = offset ? [] : await prisma.tbl_profile_visit.groupBy({ by: ['visit_day'], where: { owner_user_id: userId, visit_day: { gte: first } }, _count: { _all: true } });
  const onDay = new Map(counts.map((c) => [c.visit_day.getTime(), c._count._all]));
  const days = offset ? null : Array.from({ length: 30 }, (_, i) => new Date(first.getTime() + i * DAY)).map((d) => ({ day: isoDay(d), visitors: onDay.get(d.getTime()) ?? 0 }));
  if (!summary.sharing) return { ...summary, days, items: null, nextOffset: null };

  const blocked = await blockedIdsFor(userId);
  const matched = await prisma.tbl_match_master.findMany({ where: { status: 'active', OR: [{ user_low_id: userId }, { user_high_id: userId }] }, select: { user_low_id: true, user_high_id: true } });
  const groups = await prisma.tbl_profile_visit.groupBy({
    by: ['viewer_user_id'],
    where: {
      owner_user_id: userId,
      shared: true,
      viewer_user_id: { notIn: [...blocked, ...matched.map((m) => (m.user_low_id === userId ? m.user_high_id : m.user_low_id))] },
      viewer: { ...visibleUserWhere(now, { scanRequired: scanRequired(s) }), ...notHiddenByIncognito(userId, now), privacy_setting: { share_visits: true } },
    },
    _max: { last_at: true, visit_day: true },
    _count: { _all: true },
    orderBy: [{ _max: { last_at: 'desc' } }, { viewer_user_id: 'desc' }],
    skip: offset,
    take: PAGE + 1,
  });
  const page = groups.slice(0, PAGE);
  const ids = page.map((g) => g.viewer_user_id);
  const users = await prisma.tbl_user_master.findMany({ where: { user_id: { in: ids } }, include: PUBLIC_PROFILE_INCLUDE });
  const byId = new Map(users.map((u) => [u.user_id, u]));
  const [extrasOf, likes] = await Promise.all([
    profileExtras(userId, users),
    prisma.tbl_user_like.findMany({ where: { actor_user_id: userId, target_user_id: { in: ids } }, select: { target_user_id: true } }),
  ]);
  const liked = new Set(likes.map((l) => l.target_user_id));
  return {
    ...summary,
    days,
    items: page
      .filter((g) => byId.has(g.viewer_user_id))
      .map((g) => ({
        ...publicProfile(byId.get(g.viewer_user_id), extrasOf(g.viewer_user_id)),
        // The day only: nobody needs to know the minute.
        visitedOn: isoDay(g._max.visit_day),
        visitDays: g._count._all,
        // The member's own like, so the app doesn't offer it twice.
        liked: liked.has(g.viewer_user_id),
      })),
    nextOffset: groups.length > PAGE ? offset + PAGE : null,
  };
}

/** Scheduled: visits older than the limit go. */
export async function visitsSweep(now = new Date()) {
  const s = await getSettings();
  const { count } = await prisma.tbl_profile_visit.deleteMany({ where: { visit_day: { lt: new Date(utcDay(now).getTime() - s['visits.keep_days'] * DAY) } } });
  return { removed: count };
}
