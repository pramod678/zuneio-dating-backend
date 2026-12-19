import { prisma } from '../../common/prisma.js';
import { conflict, notFound } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { logger } from '../../common/logger.js';
import { storage } from '../../providers/index.js';
import { requireFeature } from '../billing/billing.service.js';
import { isOn, requirePart, writerWhere } from './community.common.js';

const LIST_MAX = 300;

export const clubGone = () => notFound('CLUB_GONE', 'This club isn’t there any more');
const lockMember = (tx, userId) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_044}::int, ${Number(BigInt(userId) % 2147483647n)}::int)`;

/** Posts by others since the member last opened each club. */
async function newPosts(userId, clubIds) {
  if (!clubIds.length) return new Map();
  const rows = await Promise.all(
    clubIds.map(async ({ club_id, last_seen_at }) => [club_id, await prisma.tbl_club_post.count({ where: { club_id, status: 'live', created_date: { gt: last_seen_at }, user_id: { not: userId }, user: writerWhere(userId) } })]),
  );
  return new Map(rows);
}

const clubView = (c, { mine = null, fresh = 0 } = {}) => ({
  id: c.club_id.toString(),
  name: c.name,
  about: c.about,
  rules: c.rules,
  icon: c.icon,
  members: c._count.members,
  joined: Boolean(mine),
  muted: mine?.muted ?? false,
  newPosts: fresh,
});

/** Mine first, then those that fit my interests, then in the order staff chose. */
export async function clubs(userId) {
  const s = await requirePart('clubs');
  const [rows, interests] = await Promise.all([
    ifMigrated(
      () =>
        prisma.tbl_club.findMany({
          where: { is_activated: true },
          include: { members: { where: { user_id: userId } }, _count: { select: { members: true } } },
          orderBy: [{ display_order: 'asc' }, { name: 'asc' }],
          take: LIST_MAX,
        }),
      [],
    ),
    prisma.tbl_user_interest.findMany({ where: { user_id: userId }, select: { interest_id: true } }),
  ]);
  const likes = new Set(interests.map((i) => i.interest_id));
  const fresh = isOn(s, 'feed') ? await newPosts(userId, rows.flatMap((c) => c.members)) : new Map();
  const rank = (c) => (c.members.length ? 0 : c.interest_id && likes.has(c.interest_id) ? 1 : 2);
  return {
    posts: isOn(s, 'feed'),
    joinMax: s['community.clubs_join_max'],
    // Sorting keeps the order staff chose within each part.
    items: [...rows].sort((a, b) => rank(a) - rank(b)).map((c) => ({ ...clubView(c, { mine: c.members[0], fresh: fresh.get(c.club_id) ?? 0 }), suggested: rank(c) === 1 })),
  };
}

export async function clubDetail(userId, clubId) {
  const s = await requirePart('clubs');
  const c = await prisma.tbl_club.findFirst({ where: { club_id: clubId, is_activated: true }, include: { members: { where: { user_id: userId } }, _count: { select: { members: true } } } });
  if (!c) throw clubGone();
  return { ...clubView(c, { mine: c.members[0] }), posts: isOn(s, 'feed') };
}

export async function joinClub(user, clubId) {
  const s = await requirePart('clubs');
  const userId = user.user_id;
  if (!(await prisma.tbl_club.count({ where: { club_id: clubId, is_activated: true } }))) throw clubGone();
  if (!(await prisma.tbl_club_member.count({ where: { club_id: clubId, user_id: userId } }))) {
    await requireFeature(userId, 'clubs');
    const max = s['community.clubs_join_max'];
    await prisma.$transaction(async (tx) => {
      await lockMember(tx, userId);
      if ((await tx.tbl_club_member.count({ where: { user_id: userId, club_id: { not: clubId }, club: { is_activated: true } } })) >= max) {
        throw conflict('CLUB_LIMIT', `You can be in up to ${max} clubs. Leave one to join another.`);
      }
      await tx.tbl_club_member.createMany({ data: [{ club_id: clubId, user_id: userId }], skipDuplicates: true });
    });
  }
  return clubDetail(userId, clubId);
}

/** Takes posts out with their photos. A file that can't be removed now is logged; nobody can reach it any more. */
export async function deletePosts(where, take) {
  const rows = await prisma.tbl_club_post.findMany({ where, select: { post_id: true, quarantine_key: true, storage_key: true }, orderBy: { post_id: 'asc' }, ...(take && { take }) });
  if (!rows.length) return 0;
  const { count } = await prisma.tbl_club_post.deleteMany({ where: { post_id: { in: rows.map((r) => r.post_id) } } });
  for (const key of rows.flatMap((r) => [r.quarantine_key, r.storage_key]).filter(Boolean)) {
    await storage.remove(key).catch((err) => logger.error({ err }, 'the photo of a deleted post could not be removed'));
  }
  return count;
}

/** Leaving always works, also while clubs are switched off. What they wrote goes too, if they want that. */
export async function leaveClub(userId, clubId, { deletePosts: andPosts = false } = {}) {
  await prisma.tbl_club_member.deleteMany({ where: { club_id: clubId, user_id: userId } });
  if (andPosts) {
    await prisma.tbl_club_comment.deleteMany({ where: { user_id: userId, post: { club_id: clubId }, status: 'live' } });
    await deletePosts({ user_id: userId, club_id: clubId, status: { not: 'removed' } });
  }
  return { left: true };
}

export async function muteClub(userId, clubId, muted) {
  await requirePart('clubs');
  const { count } = await prisma.tbl_club_member.updateMany({ where: { club_id: clubId, user_id: userId }, data: { muted } });
  if (!count) throw clubGone();
  return { muted };
}
