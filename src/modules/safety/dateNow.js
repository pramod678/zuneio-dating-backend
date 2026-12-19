import { prisma } from '../../common/prisma.js';
import { dateView } from '../chat/chat.dates.js';
import { groupDateNow } from '../groups/groupPlans.service.js';

/**
 * The date the member is on, or about to be: an agreed plan in person, with a match or a group, from an hour
 * before it starts until six hours after. The app keeps the emergency button in reach during that time.
 */
const HOUR = 3_600_000;

export async function dateNow(userId, now = new Date()) {
  const from = new Date(now.getTime() - 6 * HOUR);
  const to = new Date(now.getTime() + HOUR);
  const plan = await prisma.tbl_date_plan.findFirst({
    where: {
      status: 'accepted',
      activity: { not: 'video' },
      starts_at: { gte: from, lte: to },
      // Also after an unmatch or a block: that is when help may be needed most.
      message: { conversation: { match: { OR: [{ user_low_id: userId }, { user_high_id: userId }] } } },
    },
    include: { message: { select: { conversation_id: true, conversation: { select: { match: { include: { user_low: { select: { profile: { select: { display_name: true } } } }, user_high: { select: { profile: { select: { display_name: true } } } } } } } } } } },
    orderBy: { starts_at: 'desc' },
  });
  const inGroup = await groupDateNow(userId, from, to);
  if (!plan || (inGroup && inGroup.startsAt > plan.starts_at)) return inGroup;
  const { match } = plan.message.conversation;
  const other = match.user_low_id === userId ? match.user_high : match.user_low;
  const { activity, place, startsAt } = dateView(plan, plan.message.conversation_id);
  return { planId: plan.plan_id.toString(), activity, place, startsAt, withName: other.profile?.display_name ?? null };
}
