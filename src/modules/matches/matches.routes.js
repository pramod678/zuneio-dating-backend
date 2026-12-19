import { Router } from 'express';
import { prisma } from '../../common/prisma.js';
import { ok } from '../../common/response.js';
import { cursorQuery, idParam, pageOf, parse } from '../../common/validate.js';
import { notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { audit } from '../../common/audit.js';
import { publicProfile, PUBLIC_PROFILE_INCLUDE, photoUrl } from '../profiles/profile.serializer.js';
import { profileExtras } from '../profiles/profileExtras.js';
import { superMatchesAmong } from './superMatch.js';
import { ageFromDob } from '../profiles/profile.helpers.js';
import { isBlockedEitherWay, scanRequired, visibleUserWhere } from '../discovery/discovery.service.js';
import { collectionsOf, inCollectionWhere } from './collections.service.js';
import { announceClosed } from '../chat/chat.events.js';
import { afterUnmatch } from '../groups/groups.service.js';

export const matchesRouter = Router();

const otherOf = (m, me) => (m.user_low_id === me ? m.user_high : m.user_low);

const cardUser = {
  include: {
    profile: true,
    media: { where: { is_deleted: false, moderation_status: 'approved' }, orderBy: { display_order: 'asc' }, take: 1 },
  },
};

matchesRouter.get('/', async (req, res) => {
  const me = req.user.user_id;
  const { cursor, limit, collectionId } = parse(cursorQuery.extend({ collectionId: idParam.optional() }), req.query);
  const inCollection = collectionId ? await inCollectionWhere(me, collectionId) : {};
  const rows = await prisma.tbl_match_master.findMany({
    where: {
      status: 'active',
      OR: [{ user_low_id: me }, { user_high_id: me }],
      ...(cursor ? { match_id: { lt: BigInt(cursor) } } : {}),
      ...inCollection,
    },
    include: { user_low: cardUser, user_high: cardUser, conversation: true },
    orderBy: { match_id: 'desc' },
    take: limit + 1,
  });
  const page = pageOf(rows, limit, (m) => m.match_id);
  const [collections, superMatches] = await Promise.all([
    collectionsOf(me, page.items.map((m) => m.match_id)),
    superMatchesAmong(me, page.items.map((m) => otherOf(m, me).user_id), await getSettings()),
  ]);
  ok(res, {
    nextCursor: page.nextCursor,
    items: page.items
      .map((m) => ({ m, other: otherOf(m, me) }))
      // Deleted or banned members disappear from match lists.
      .filter(({ other }) => !other.is_deleted && !other.banned_at)
      .map(({ m, other }) => ({
        matchId: m.match_id.toString(),
        conversationId: m.conversation?.conversation_id.toString() ?? null,
        matchedAt: m.matched_at,
        // The member's own lists this match is in (/me/collections).
        collectionIds: collections.get(m.match_id) ?? [],
        // Both used a Super Like.
        superMatch: superMatches.has(other.user_id),
        user: {
          userId: other.user_id.toString(),
          displayName: other.profile.display_name,
          age: ageFromDob(other.profile.date_of_birth),
          photoUrl: other.media[0] ? photoUrl(other.media[0]) : null,
        },
      })),
  });
});

/** FR-DISC-04: unmatch removes the conversation from normal access. */
matchesRouter.post('/:id/unmatch', async (req, res) => {
  const id = parse(idParam, req.params.id);
  const me = req.user.user_id;
  const match = await prisma.tbl_match_master.findFirst({
    where: { match_id: id, status: 'active', OR: [{ user_low_id: me }, { user_high_id: me }] },
  });
  if (!match) throw notFound();
  await prisma.$transaction([
    prisma.tbl_match_master.update({
      where: { match_id: id },
      data: { status: 'unmatched', unmatched_at: new Date(), unmatched_by: me },
    }),
    prisma.tbl_conversation.updateMany({ where: { match_id: id }, data: { is_open: false, closed_at: new Date() } }),
  ]);
  await audit({ actorType: 'user', actorId: me, action: 'match.unmatched', objectType: 'match', objectId: id });
  await announceClosed(id);
  await afterUnmatch(me, match.user_low_id === me ? match.user_high_id : match.user_low_id);
  ok(res, { unmatched: true });
});

/**
 * View another member's profile. Allowed for active matches, or for profiles currently
 * visible in discovery. Blocked, hidden and missing users all look identical (SRS §7.3).
 */
export const usersRouter = Router();

usersRouter.get('/:id/profile', async (req, res) => {
  const s = await getSettings();
  const me = req.user.user_id;
  const id = parse(idParam, req.params.id);
  await consume(`profile:view:${me}`, s['discovery.profile_fetch_per_hour'], 3600, 'DISC_RATE_LIMITED', 'Take a short break and try again soon');
  if (id === me || (await isBlockedEitherWay(me, id))) throw notFound();

  const [low, high] = me < id ? [me, id] : [id, me];
  const match = await prisma.tbl_match_master.findUnique({ where: { user_low_id_user_high_id: { user_low_id: low, user_high_id: high } } });
  const where = match?.status === 'active' ? { user_id: id, is_deleted: false, banned_at: null } : { user_id: id, ...visibleUserWhere(new Date(), { scanRequired: scanRequired(s) }) };
  const user = await prisma.tbl_user_master.findFirst({ where, include: PUBLIC_PROFILE_INCLUDE });
  if (!user) throw notFound();

  const mine = await prisma.tbl_user_interest.findMany({ where: { user_id: me }, select: { interest_id: true } });
  ok(res, publicProfile(user, { viewerInterestIds: new Set(mine.map((i) => i.interest_id)), ...(await profileExtras(me, [user]))(id) }));
});
