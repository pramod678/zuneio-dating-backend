import { prisma } from '../../common/prisma.js';

/** A Super Match: both used a Super Like on each other. Worked out from the likes, so there is nothing to keep in step. */
export const bothSuperLiked = (a, b) => a?.action_type === 'super_like' && b?.action_type === 'super_like';

/** Which of these members (the other side of the member's matches) are Super Matches. */
export async function superMatchesAmong(meId, otherIds, s) {
  if (s['matches.super_enabled'] !== 1 || !otherIds.length) return new Set();
  const likes = await prisma.tbl_user_like.findMany({
    where: { action_type: 'super_like', OR: [{ actor_user_id: meId, target_user_id: { in: otherIds } }, { target_user_id: meId, actor_user_id: { in: otherIds } }] },
    select: { actor_user_id: true, target_user_id: true },
  });
  const sent = new Set(likes.filter((l) => l.actor_user_id === meId).map((l) => l.target_user_id));
  return new Set(likes.filter((l) => l.target_user_id === meId && sent.has(l.actor_user_id)).map((l) => l.actor_user_id));
}
