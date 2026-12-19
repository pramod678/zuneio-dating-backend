import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { openText, sealText } from '../../common/crypto.js';
import { forbidden, notFound } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { emitToUser } from '../../realtime/socket.js';
import { requireFeature } from '../billing/billing.service.js';
import { profileExtras } from '../profiles/profileExtras.js';
import { PUBLIC_PROFILE_INCLUDE, publicProfile } from '../profiles/profile.serializer.js';

/**
 * Groups of members: a Match Circle (a member and some of their own matches) or a double date (two friends, each
 * with a match). Nobody is in one without saying yes, and before that others don't learn that they were asked.
 * Starting one can need a plan; joining, reading, writing and leaving never do.
 */
export const KINDS = {
  circle: { feature: 'matchCircles', setting: 'groups.circles_enabled', name: 'Circles' },
  double_date: { feature: 'doubleDate', setting: 'groups.double_dates_enabled', name: 'Double dates' },
};

/** Serialises changes to one group, and what one member starts. */
export const lockGroup = (tx, groupId) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_042}::int, ${Number(BigInt(groupId) % 2147483647n)}::int)`;
export const lockMember = (tx, userId) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_043}::int, ${Number(BigInt(userId) % 2147483647n)}::int)`;

export const isOn = (s, kind) => s[KINDS[kind].setting] === 1;

export async function requireKindOn(kind) {
  const s = await getSettings();
  if (!isOn(s, kind)) throw forbidden('GROUPS_OFF', `${KINDS[kind].name} aren’t available at the moment`);
  return s;
}

/** Checks before a member starts a group: it is on, and their plan has it. */
export async function requireToStart(userId, kind) {
  const s = await requireKindOn(kind);
  await requireFeature(userId, KINDS[kind].feature);
  return s;
}

export const gone = () => notFound('GROUP_GONE', 'This group isn’t there any more');
export const PRESENT = ['invited', 'joined'];
/** In the order they joined, so whoever started it comes first. */
export const withMembers = { members: { orderBy: [{ joined_at: { sort: 'asc', nulls: 'last' } }, { user_id: 'asc' }] } };
export const joinedOf = (g) => g.members.filter((m) => m.status === 'joined').map((m) => m.user_id);

/** The group with everyone in it, for a member of it (or someone invited, with `invited`). Anyone else gets "not there". */
export async function groupFor(userId, groupId, { invited = false, db = prisma } = {}) {
  const g = await db.tbl_group.findFirst({
    where: { group_id: groupId, status: { not: 'ended' }, members: { some: { user_id: userId, status: invited ? { in: PRESENT } : 'joined' } } },
    include: withMembers,
  });
  if (!g) throw gone();
  return g;
}

/** Open screens of these members fetch the group again. */
export function changed(groupId, userIds) {
  for (const id of userIds) emitToUser(id, 'group:updated', { groupId: groupId.toString() });
}

/** Whom the member is matched with, among `ids`. */
export async function matchedWith(userId, ids, db = prisma) {
  const rows = await db.tbl_match_master.findMany({ where: { status: 'active', OR: [{ user_low_id: userId, user_high_id: { in: ids } }, { user_high_id: userId, user_low_id: { in: ids } }] }, select: { user_low_id: true, user_high_id: true } });
  return new Set(rows.map((r) => (r.user_low_id === userId ? r.user_high_id : r.user_low_id)));
}

/** Whether a block, in either direction, stands between the member and any of `ids`. */
export const blockedWithAny = async (userId, ids, db = prisma) =>
  ids.length > 0 && (await db.tbl_user_block.count({ where: { OR: [{ blocker_user_id: userId, blocked_user_id: { in: ids } }, { blocked_user_id: userId, blocker_user_id: { in: ids } }] } })) > 0;

/**
 * user_id → the little that others in a group see of someone: first name, age and main photo (blurred for people
 * they haven't matched with, if that is what they chose). `matched`: the viewer can open their profile.
 */
export async function peopleFor(viewerId, ids) {
  const wanted = [...new Set(ids)];
  const users = await prisma.tbl_user_master.findMany({ where: { user_id: { in: wanted }, is_deleted: false, banned_at: null, profile: { isNot: null } }, include: PUBLIC_PROFILE_INCLUDE });
  const [extras, matched] = await Promise.all([profileExtras(viewerId, users), matchedWith(viewerId, wanted)]);
  const found = new Map(
    users.map((u) => {
      const p = publicProfile(u, extras(u.user_id));
      return [u.user_id, { userId: p.userId, name: p.displayName, age: p.age, photoUrl: p.photos[0]?.url ?? null, matched: matched.has(u.user_id) }];
    }),
  );
  return (id) => found.get(id) ?? { userId: id.toString(), name: 'Former member', age: null, photoUrl: null, matched: false };
}

// ─────────────────────────────────────────────── What members write, encrypted like messages and bound to the group

const context = (groupId, what) => `group:${groupId}:${what}`;
export const seal = (groupId, what, text) => sealText(text, context(groupId, what));
export function open(groupId, what, sealed) {
  if (!sealed) return null;
  try {
    return openText(sealed, context(groupId, what));
  } catch (err) {
    logger.error({ err, what, groupId: groupId.toString() }, 'group text could not be decrypted');
    return null;
  }
}
