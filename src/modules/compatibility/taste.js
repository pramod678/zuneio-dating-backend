import { prisma } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';

/**
 * What a member tends to like, learned from their own choices: the interests that show up more among people
 * they liked than among people they passed on, plus their "more / less like this" answers. It orders their
 * own Discover a little (see scoreCandidate) and is never shown to or used for anyone else.
 *
 * Only interests are learned. Learning from gender, age, language, looks or background would turn one
 * person's swipes into profiling of a group, so those never enter here.
 */
const RECENT = 300;
const MIN_EACH = 8; // likes and passes needed before anything is learned
const MIN_SEEN = 4; // times an interest must have come up
const CACHE_SECONDS = 1800;
const FEEDBACK_WEIGHT = 3; // an explicit answer counts as this many swipes

const key = (userId) => `taste:${userId}`;

/**
 * Pure part: `likedSets` / `passedSets` are arrays of { weight, interestIds }. Returns Map interestId → -1…1,
 * the log-ratio of how often an interest appears among likes and among passes, smoothed and capped.
 */
export function learnTaste(likedSets, passedSets) {
  const tally = (sets) => {
    const counts = new Map();
    let total = 0;
    for (const { weight, interestIds } of sets) {
      total += weight;
      for (const id of interestIds) counts.set(id, (counts.get(id) ?? 0) + weight);
    }
    return { counts, total };
  };
  const liked = tally(likedSets);
  const passed = tally(passedSets);
  const taste = new Map();
  if (liked.total < MIN_EACH || passed.total < MIN_EACH) return taste;
  for (const id of new Set([...liked.counts.keys(), ...passed.counts.keys()])) {
    const l = liked.counts.get(id) ?? 0;
    const p = passed.counts.get(id) ?? 0;
    if (l + p < MIN_SEEN) continue;
    const ratio = Math.log((l + 1) / (liked.total + 2) / ((p + 1) / (passed.total + 2)));
    const weight = Math.max(-1, Math.min(1, ratio / 1.5));
    if (Math.abs(weight) >= 0.1) taste.set(id, Math.round(weight * 100) / 100);
  }
  return taste;
}

/** How much a profile's interests match a learned taste, -1…1 (the strongest three count). */
export function tasteMatch(taste, interestIds) {
  if (!taste.size) return { value: 0, top: null };
  const hits = interestIds
    .map((id) => [id, taste.get(id) ?? 0])
    .filter(([, w]) => w)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .slice(0, 3);
  if (!hits.length) return { value: 0, top: null };
  const best = hits.filter(([, w]) => w >= 0.4).sort((a, b) => b[1] - a[1])[0];
  return { value: hits.reduce((sum, [, w]) => sum + w, 0) / 3, top: best ? best[0] : null };
}

/** The member's learned taste (Map of interest id → -1…1), cached for half an hour. */
export async function tasteFor(userId) {
  const cached = await redis.get(key(userId));
  if (cached) return new Map(JSON.parse(cached).map(([id, w]) => [BigInt(id), w]));

  const [likes, passes, feedback] = await Promise.all([
    prisma.tbl_user_like.findMany({ where: { actor_user_id: userId }, orderBy: { created_date: 'desc' }, take: RECENT, select: { target_user_id: true } }),
    prisma.tbl_user_pass_history.findMany({ where: { actor_user_id: userId }, orderBy: { created_date: 'desc' }, take: RECENT, select: { target_user_id: true } }),
    prisma.tbl_recommendation_feedback.findMany({ where: { actor_user_id: userId }, orderBy: { updated_date: 'desc' }, take: RECENT, select: { target_user_id: true, rating: true } }),
  ]);
  const ids = [...new Set([...likes, ...passes, ...feedback].map((r) => r.target_user_id))];
  const rows = ids.length ? await prisma.tbl_user_interest.findMany({ where: { user_id: { in: ids } }, select: { user_id: true, interest_id: true } }) : [];
  const interests = new Map();
  for (const r of rows) interests.set(r.user_id, [...(interests.get(r.user_id) ?? []), r.interest_id]);
  const sets = (list, weight) => list.map((r) => ({ weight, interestIds: interests.get(r.target_user_id) ?? [] }));

  const taste = learnTaste(
    [...sets(likes, 1), ...sets(feedback.filter((f) => f.rating === 'more'), FEEDBACK_WEIGHT)],
    [...sets(passes, 1), ...sets(feedback.filter((f) => f.rating === 'less'), FEEDBACK_WEIGHT)],
  );
  await redis.set(key(userId), JSON.stringify([...taste].map(([id, w]) => [id.toString(), w])), 'EX', CACHE_SECONDS);
  return taste;
}

/** After new feedback, so the next Discover page already uses it. */
export const forgetTaste = (userId) => redis.del(key(userId));
