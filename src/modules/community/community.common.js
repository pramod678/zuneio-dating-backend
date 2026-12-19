import { prisma } from '../../common/prisma.js';
import { badRequest, forbidden } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { env } from '../../config/env.js';
import { analyzeMessage } from '../chat/chat.safety.js';
import { normalizeBody } from '../chat/chat.service.js';
import { isOffensive } from '../chat/messageFilter.js';
import { candidateWhere, loadViewer, scanRequired } from '../discovery/discovery.service.js';
import { accessFor } from '../growth/growth.service.js';
import { peopleFor } from '../groups/groups.common.js';

/**
 * Community: clubs that staff open around an interest, what members write in them, and meetups in public places.
 * All of it is off until staff switch it on, because somebody has to look after it every day. Who is in a club or
 * going to a meetup is never shown, only how many; a member is seen when they write something.
 */
const PARTS = {
  clubs: { settings: ['community.clubs_enabled'], code: 'CLUBS_OFF', message: 'Clubs aren’t available at the moment' },
  feed: { settings: ['community.clubs_enabled', 'community.feed_enabled'], code: 'CLUB_FEED_OFF', message: 'Posts in clubs aren’t available at the moment' },
  events: { settings: ['community.meetups_enabled'], code: 'EVENTS_OFF', message: 'Events aren’t available at the moment' },
  suggestions: { settings: ['community.meetups_enabled', 'community.suggestions_enabled'], code: 'EVENTS_OFF', message: 'Suggesting an event isn’t available at the moment' },
};

export const isOn = (s, part) => PARTS[part].settings.every((key) => s[key] === 1);

/** The settings, if this part is switched on. */
export async function requirePart(part) {
  const s = await getSettings();
  if (!isOn(s, part)) throw forbidden(PARTS[part].code, PARTS[part].message);
  return s;
}

/** Without the automatic check nobody could look at a photo before a whole club sees it. */
export const photosAllowed = () => env.MODERATION_PROVIDER !== 'manual';

/** Whose posts and comments a member sees: accounts in order, and no block in either direction. */
export const writerWhere = (viewerId, now = new Date()) => ({
  is_deleted: false,
  banned_at: null,
  account_status: 'active',
  OR: [{ suspended_until: null }, { suspended_until: { lt: now } }],
  blocks_made: { none: { blocked_user_id: viewerId } },
  blocks_received: { none: { blocker_user_id: viewerId } },
});

const PRICE_RE = /₹\s?[\d,]+/g;

/** What a member wrote for many people to read, or a reason why it can't go up. A price is fine: "thali for ₹150". */
export function cleanWords(raw, max) {
  const text = normalizeBody(raw ?? '');
  if ([...text].length > max) throw badRequest('VALIDATION_FAILED', `Use up to ${max} characters`);
  if (text && isOffensive(text)) throw badRequest('CLUB_WORDS_NOT_ALLOWED', 'Please choose kinder words. Everyone in the club can read this.');
  if (text && analyzeMessage(text.replace(PRICE_RE, ' ')).length) {
    throw badRequest('CLUB_CONTACT_NOT_ALLOWED', 'Leave out links, phone numbers, other apps and anything about sending money. Everyone in the club can read this.');
  }
  return text;
}

/**
 * The same age, gender and intent rules as Discover, both ways, so that a club never opens a profile to somebody
 * its owner doesn't want to meet. How far apart they live doesn't count: that's what a shared interest is for.
 */
async function suitsBoth(viewerId, ids) {
  if (!ids.length) return new Set();
  const [s, viewer, access] = await Promise.all([getSettings(), loadViewer(viewerId), accessFor(viewerId)]);
  if (!viewer?.profile || !viewer.preference || !viewer.location_cell || !viewer.discovery_eligible || !access.allowed) return new Set();
  if (scanRequired(s) && !viewer.photo_verified_at) return new Set();
  const rules = candidateWhere(viewer, new Date(), { gated: access.gated, scanRequired: scanRequired(s) });
  delete rules.location_cell;
  const rows = await prisma.tbl_user_master.findMany({ where: { ...rules, user_id: { in: ids } }, select: { user_id: true } });
  return new Set(rows.map((r) => r.user_id));
}

/** user_id → { userId, name, photoUrl, matched, canOpen }: what is shown of somebody who wrote something. */
export async function writersFor(viewerId, userIds) {
  const ids = [...new Set(userIds)];
  if (!ids.length) return () => null;
  const people = await peopleFor(viewerId, ids);
  const suits = await suitsBoth(viewerId, ids.filter((id) => id !== viewerId && !people(id).matched));
  return (id) => {
    const { userId, name, photoUrl, matched } = people(id);
    return { userId, name, photoUrl, matched, canOpen: matched || suits.has(id) };
  };
}
