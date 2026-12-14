import { prisma } from '../../common/prisma.js';
import { ifMigrated } from '../../common/ifMigrated.js';

/** Quiz scales of the given members who took it: Map of user id → { scale: 0-100 }. */
export async function traitsOf(userIds) {
  if (!userIds.length) return new Map();
  const rows = await ifMigrated(() => prisma.tbl_user_personality.findMany({ where: { user_id: { in: userIds } }, select: { user_id: true, traits: true } }), []);
  return new Map(rows.map((r) => [r.user_id, r.traits]));
}

/** What compatibility() needs, from a member loaded with PUBLIC_PROFILE_INCLUDE. Hidden details stay out. */
export function factsOf(user, traits = null) {
  const lifestyle = (user.visibility?.hidden_fields ?? []).includes('lifestyle') ? [] : (user.lookups ?? []).filter((l) => !l.lookup.is_deleted);
  const choice = (type) => lifestyle.find((l) => l.lookup_type === type)?.lookup.code ?? null;
  return {
    interests: user.interests.map((i) => ({ id: i.interest_id, name: i.interest.name, category: i.interest.category })),
    traits,
    intent: user.preference?.intent ?? null,
    habits: { drinking: choice('drinking'), smoking: choice('smoking'), exercise: choice('exercise') },
    languages: lifestyle.filter((l) => l.lookup_type === 'language').map((l) => ({ code: l.lookup.code, label: l.lookup.label })),
  };
}
