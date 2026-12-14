import { prisma } from '../../common/prisma.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { getSettings } from '../../common/settings.js';
import { scanRequired, visibleUserWhere } from '../discovery/discovery.service.js';
import { notify } from '../notifications/notifications.service.js';
import { rewardsAvailable } from '../rewards/rewards.service.js';

/**
 * Points for inviting friends. Sharing earns nothing, however often: points come only once a friend is really
 * here, so posting the link everywhere, or signing up fake friends, isn't worth anyone's time. A friend counts when
 *  - they entered the code within two weeks of signing up (members can't swap codes with each other),
 *  - their profile is complete with an approved photo, and the face scan too where it is required,
 *  - they came back at least a day later,
 *  - their phone was never used by the person who invited them, or by a friend who already counted.
 * Both get points, once. Past the monthly maximum a friend waits for the next month.
 *
 * The inviter is never told which friend it was: signing up to a dating app is the friend's own business.
 */

const DAY = 86_400_000;
/** How long after signing up a friend can still enter a code that earns points. */
export const NEW_MEMBER_DAYS = 14;
const CAME_BACK_AFTER = DAY;
/** Friends who haven't got going by then no longer count. */
const COUNTS_FOR_DAYS = 60;

/** Whether the friend's phone was also used by their inviter, or by someone who already earned as a friend. */
const knownPhone = async (ownerId, friendId) => {
  const mine = await prisma.tbl_user_session.findMany({ where: { user_id: friendId, device_id: { not: null } }, select: { device_id: true }, distinct: ['device_id'] });
  if (!mine.length) return false;
  const others = { user_id: { not: friendId }, device_id: { in: mine.map((x) => x.device_id) } };
  return Boolean(await prisma.tbl_user_session.findFirst({ where: { ...others, OR: [{ user_id: ownerId }, { user: { reward_entries: { some: { entry_key: 'invited' } } } }] }, select: { session_id: true } }));
};

async function pay(ownerId, friendId, s, now) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM tbl_user_master WHERE user_id = ${ownerId} FOR UPDATE`;
    const thisMonth = await tx.tbl_reward_entry.count({ where: { user_id: ownerId, entry_key: { startsWith: 'invite:' }, created_date: { gt: new Date(now.getTime() - 30 * DAY) } } });
    if (thisMonth >= s['rewards.invite_monthly_max']) return false;
    // `invited` is unique per member: of two sweeps at the same moment, one pays.
    const { count } = await tx.tbl_reward_entry.createMany({ data: [{ user_id: friendId, entry_key: 'invited', points: s['rewards.invite_friend_points'] }], skipDuplicates: true });
    if (!count) return false;
    await tx.tbl_reward_entry.create({ data: { user_id: ownerId, entry_key: `invite:${friendId}`, points: s['rewards.invite_points'] } });
    return true;
  });
}

/** Pays for every friend who now counts. Scheduled; safe to run from more than one process. */
export async function payInvites(now = new Date()) {
  const s = await getSettings();
  if (!rewardsAvailable(s)) return { paid: 0 };
  const waiting = await prisma.tbl_invite_redemption.findMany({
    where: {
      redeemed_at: { gte: new Date(now.getTime() - COUNTS_FOR_DAYS * DAY), lte: new Date(now.getTime() - CAME_BACK_AFTER) },
      code: { kind: 'member', owner: { is: { account_status: 'active', is_deleted: false, banned_at: null } } },
      user: { ...visibleUserWhere(now, { scanRequired: scanRequired(s) }), account_status: 'active', reward_entries: { none: { entry_key: 'invited' } } },
    },
    include: { code: { select: { owner_user_id: true } }, user: { select: { created_date: true, last_active_at: true } } },
    orderBy: { redeemed_at: 'asc' },
    take: 1000,
  });
  let paid = 0;
  for (const { user_id: friendId, redeemed_at: at, code, user } of waiting) {
    const wasNew = user.created_date >= new Date(at.getTime() - NEW_MEMBER_DAYS * DAY);
    const cameBack = user.last_active_at >= new Date(at.getTime() + CAME_BACK_AFTER);
    if (!wasNew || !cameBack || (await knownPhone(code.owner_user_id, friendId))) continue;
    if (!(await pay(code.owner_user_id, friendId, s, now))) continue;
    paid++;
    const [mine, theirs] = [s['rewards.invite_points'], s['rewards.invite_friend_points']];
    if (mine) await notify(code.owner_user_id, { category: 'account', title: `You earned ${mine} points`, body: 'A friend you invited is now part of Zuneio. Thank you!', deepLink: 'zuneio://invite' });
    if (theirs) await notify(friendId, { category: 'account', title: `${theirs} points for you`, body: 'Because you joined with a friend’s invite. You’ll find them under Rewards.', deepLink: 'zuneio://rewards' });
  }
  return { paid };
}

/** What inviting brings this member, for the invite screen; null while rewards are off. */
export async function inviteEarnings(userId, s) {
  if (!rewardsAvailable(s)) return null;
  const sum = await ifMigrated(() => prisma.tbl_reward_entry.aggregate({ where: { user_id: userId, entry_key: { startsWith: 'invite:' } }, _count: true, _sum: { points: true } }), null);
  return sum && { points: s['rewards.invite_points'], friendPoints: s['rewards.invite_friend_points'], monthlyMax: s['rewards.invite_monthly_max'], friends: sum._count, earned: sum._sum.points ?? 0 };
}
