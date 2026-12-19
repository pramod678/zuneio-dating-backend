import { prisma } from '../../common/prisma.js';
import { forbidden, notFound } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { redis } from '../../common/redis.js';
import { getSettings } from '../../common/settings.js';
import { entitlementsFor, requireFeature } from '../billing/billing.service.js';
import { myCity } from '../community/events.service.js';
import { liveOffers } from './offers.live.js';

/**
 * What partners offer members: a table for two, flowers sent to a match. Staff enter them. A member orders and
 * pays on the partner's own page, so neither an address nor a payment passes through Zuneio, and the partner
 * learns nothing about the member from Zuneio. Offers aren't chosen by what a member does or likes, only by
 * where they are. Nothing is stored about who looked at one, only how often.
 */
const MOST = 100;
const DAY_SECONDS = 86_400;

const offerGone = () => notFound('OFFER_GONE', 'This offer isn’t there any more');

async function offersOn() {
  const s = await getSettings();
  if (s['offers.enabled'] !== 1) throw forbidden('OFFERS_OFF', 'Partner offers aren’t available at the moment');
}

const withCity = { city: { select: { city_id: true, name: true } } };

/** Never with the code or the page: those are asked for, so that a plan can decide and uses can be counted. */
const offerView = (o, hasPlan) => ({
  id: o.offer_id.toString(),
  kind: o.kind,
  partner: o.partner,
  icon: o.icon,
  title: o.title,
  about: o.about,
  terms: o.terms,
  city: o.city ? { id: o.city.city_id.toString(), name: o.city.name } : null,
  endsAt: o.ends_at,
  label: o.is_paid ? 'Paid partnership' : 'Partner offer',
  hasCode: o.code !== null,
  hasPage: o.url !== null,
  planOnly: o.plan_only,
  locked: o.plan_only && !hasPlan,
});

const hasPlan = async (userId) => (await entitlementsFor(userId)).features.partnerOffers === true;

/** The member's city first, then what holds everywhere. All cities when Zuneio doesn't know theirs. */
export async function offers(userId, { kind }) {
  await offersOn();
  const [{ mine }, plan] = await Promise.all([myCity(userId), hasPlan(userId)]);
  const rows = await ifMigrated(
    () =>
      prisma.tbl_partner_offer.findMany({
        where: { ...liveOffers(), ...(kind ? { kind } : {}), ...(mine ? { OR: [{ city_id: null }, { city_id: mine.city_id }] } : {}) },
        include: withCity,
        orderBy: [{ display_order: 'asc' }, { ends_at: 'asc' }, { offer_id: 'asc' }],
        take: MOST,
      }),
    [],
  );
  const near = (o) => (mine && o.city_id === mine.city_id ? 0 : 1);
  return { myCityId: mine?.city_id.toString() ?? null, items: rows.sort((a, b) => near(a) - near(b)).map((o) => offerView(o, plan)) };
}

async function liveOffer(offerId) {
  const o = await ifMigrated(() => prisma.tbl_partner_offer.findFirst({ where: { offer_id: offerId, ...liveOffers() }, include: withCity }), null);
  if (!o) throw offerGone();
  return o;
}

/** Once a day for each member. The note that they were counted goes after a day, and is never read for anything else. */
async function countOnce(what, offerId, userId) {
  if (!(await redis.set(`offer:${what}:${offerId}:${userId}`, '1', 'EX', DAY_SECONDS, 'NX'))) return;
  await prisma.tbl_partner_offer.updateMany({ where: { offer_id: offerId }, data: { [`${what}_count`]: { increment: 1 } } });
}

export async function offerDetail(userId, offerId) {
  await offersOn();
  const o = await liveOffer(offerId);
  await countOnce('opened', offerId, userId);
  return offerView(o, await hasPlan(userId));
}

export async function useOffer(userId, offerId) {
  await offersOn();
  const o = await liveOffer(offerId);
  if (o.plan_only) await requireFeature(userId, 'partnerOffers');
  await countOnce('used', offerId, userId);
  return { code: o.code, url: o.url };
}
