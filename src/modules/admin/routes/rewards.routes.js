import { Router } from 'express';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { getSettings } from '../../../common/settings.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { DAILY_POINTS } from '../../rewards/rewards.service.js';

const DAYS = 30;

/** Rewards: whether they are on, what they cost you, and how much they are used. Totals only, never a member. */
export const rewardsAdminRouter = Router();

rewardsAdminRouter.get('/rewards/overview', requirePermission('config.manage'), async (req, res) => {
  const since = new Date(Date.now() - DAYS * 86_400_000);
  const [s, [t], [held], given] = await Promise.all([
    getSettings(),
    prisma.$queryRaw`
      SELECT count(DISTINCT user_id)::int AS members,
             COALESCE(sum(points) FILTER (WHERE points > 0), 0)::int AS earned,
             COALESCE(-sum(points) FILTER (WHERE points < 0), 0)::int AS spent,
             (count(*) FILTER (WHERE entry_key LIKE 'invite:%'))::int AS friends
      FROM tbl_reward_entry WHERE created_date >= ${since}`,
    prisma.$queryRaw`SELECT COALESCE(sum(points), 0)::int AS points FROM tbl_reward_entry`,
    prisma.tbl_user_credit.groupBy({ by: ['credit_type'], where: { source: 'rewards', created_date: { gte: since } }, _sum: { quantity: true } }),
  ]);
  const of = (type) => given.find((g) => g.credit_type === type)?._sum.quantity ?? 0;
  ok(res, {
    days: DAYS,
    enabled: s['rewards.enabled'] === 1,
    superLikePoints: s['rewards.super_like_points'],
    boostPoints: s['rewards.boost_points'],
    weekPoints: DAILY_POINTS.reduce((a, b) => a + b, 0),
    members: t.members,
    earned: t.earned,
    spent: t.spent,
    unspent: held.points,
    invites: { friends: t.friends, points: s['rewards.invite_points'], friendPoints: s['rewards.invite_friend_points'], monthlyMax: s['rewards.invite_monthly_max'] },
    given: { superLikes: of('super_like'), boosts: of('boost') },
  });
});
