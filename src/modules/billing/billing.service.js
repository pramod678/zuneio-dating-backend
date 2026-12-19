import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { audit } from '../../common/audit.js';
import { billingProvider, razorpay } from '../../providers/index.js';
import { env } from '../../config/env.js';
import { ifMigrated, tableReady } from '../../common/ifMigrated.js';
import { notify } from '../notifications/notifications.service.js';

/**
 * Subscriptions, credits and entitlements (FR-MON-01..05). A purchase counts only after the store
 * confirms it server-side (FR-MON-02); the app's own "success" grants nothing. Entitlements are
 * worked out from active subscriptions on every request, so renewals, refunds and expiries apply
 * as soon as they are recorded.
 */

export const FEATURE_KEYS = [
  'seeWhoLiked',
  'rewind',
  'incognito',
  'advancedFilters',
  'travelMode',
  'scheduledMessages',
  'matchCollections',
  'boostSchedule',
  'profileVisitors',
  'profileThemes',
  'priorityDiscovery',
  'compatibilityReport',
  // Short videos recorded in a chat. Storage and traffic cost money, so it needs a plan unless staff make it free.
  'videoMessages',
  // Help with dating: free by default, see FREE_UNTIL_SET.
  'translation',
  'draftFeedback',
  'companion',
  // One introduction a day without name or photo: free by default, see FREE_UNTIL_SET.
  'mysteryMatch',
  // Groups (src/modules/groups): starting one; joining never needs a plan. Free by default, see FREE_UNTIL_SET.
  'matchCircles',
  'voiceRooms',
  'doubleDate',
  // A photo for a day, for matches only: free by default, see FREE_UNTIL_SET.
  'stories',
  // Joining a club and saying yes to a meetup (src/modules/community): free by default, see FREE_UNTIL_SET.
  'clubs',
  'meetups',
  // Partner offers that staff kept for plans (src/modules/offers).
  'partnerOffers',
  // For two (src/modules/pair): free by default, see FREE_UNTIL_SET.
  'coupleCalendar',
  'sharedMemories',
  'pairGames',
  'pairChallenges',
  'sharedPlaylist',
  // Calls and chat (FR-MSG-09/10/13/14/15): free by default, and administrators can move any of them to paid plans.
  'voiceCalls',
  'videoCalls',
  'chatPhotos',
  'voiceMessages',
  'gifs',
  'reactions',
  'replies',
  'readReceipts',
];

/** The plan row that sets what members without a subscription get. It has no store products. */
export const FREE_PLAN_KEY = 'free';

/**
 * Features added after launch that are free unless staff decide otherwise: until the Free plan's row says
 * something about one, it counts as included. Any other feature it doesn't mention counts as not included.
 */
const FREE_UNTIL_SET = new Set(['coupleCalendar', 'sharedMemories', 'pairGames', 'pairChallenges', 'sharedPlaylist', 'translation', 'draftFeedback', 'companion', 'mysteryMatch', 'matchCircles', 'doubleDate', 'voiceRooms', 'stories', 'clubs', 'meetups']);

/** Used only if the Free plan row is missing: what was free before plans could control it. */
export const FREE_DEFAULT_FEATURES = Object.freeze(
  Object.fromEntries(FEATURE_KEYS.map((k) => [k, !['seeWhoLiked', 'rewind', 'incognito', 'advancedFilters', 'travelMode', 'scheduledMessages', 'matchCollections', 'boostSchedule', 'profileVisitors', 'profileThemes', 'priorityDiscovery', 'compatibilityReport', 'videoMessages', 'partnerOffers'].includes(k)])),
);

/** Member-facing names, for upgrade messages. */
export const FEATURE_NAMES = {
  seeWhoLiked: 'Seeing who liked you',
  rewind: 'Rewind',
  incognito: 'Incognito',
  advancedFilters: 'Advanced filters',
  travelMode: 'Travel mode',
  scheduledMessages: 'Sending messages later',
  matchCollections: 'Match collections',
  boostSchedule: 'Scheduling a Boost',
  profileVisitors: 'Seeing who visited your profile',
  profileThemes: 'Profile themes',
  priorityDiscovery: 'Being shown earlier in Discover',
  compatibilityReport: 'The full compatibility report',
  translation: 'Translation',
  draftFeedback: 'Checking a message before you send it',
  companion: 'The dating companion',
  mysteryMatch: 'Mystery Match',
  matchCircles: 'Starting a circle',
  voiceRooms: 'Opening a voice room',
  doubleDate: 'Starting a double date',
  stories: 'Sharing stories',
  clubs: 'Joining a club',
  meetups: 'Going to an event',
  partnerOffers: 'This partner offer',
  videoMessages: 'Video messages',
  coupleCalendar: 'Adding to your shared calendar',
  sharedMemories: 'Saving shared memories',
  pairGames: 'Starting a game together',
  pairChallenges: 'Starting challenges for two',
  sharedPlaylist: 'Adding songs to your playlist',
  voiceCalls: 'Voice calls',
  videoCalls: 'Video calls',
  chatPhotos: 'Sending photos',
  voiceMessages: 'Voice messages',
  gifs: 'GIFs',
  reactions: 'Reactions',
  replies: 'Replies',
  readReceipts: 'Read receipts',
};
const LIVE = ['active', 'grace_period'];
const DAY = 86_400_000;

export const MANAGE_URLS = {
  google_play: 'https://play.google.com/store/account/subscriptions',
  app_store: 'https://apps.apple.com/account/subscriptions',
  dev: null,
  // Razorpay plans don't renew, so there is nothing to cancel.
  razorpay: null,
};

/** Plan benefits are stored as JSON; anything missing falls back to the free tier. */
export function planEntitlements(raw = {}) {
  return {
    dailyLikes: Number.isInteger(raw.dailyLikes) ? raw.dailyLikes : null,
    dailySuperLikes: Number.isInteger(raw.dailySuperLikes) ? raw.dailySuperLikes : null,
    monthlyBoosts: Number.isInteger(raw.monthlyBoosts) ? raw.monthlyBoosts : 0,
    ...Object.fromEntries(FEATURE_KEYS.map((k) => [k, raw[k] === true])),
  };
}

/** The same for a plan row ({ plan_key, entitlements }): the Free plan also has what is free until set. */
export function planBenefits(plan) {
  const raw = plan.entitlements ?? {};
  const e = planEntitlements(raw);
  if (plan.plan_key === FREE_PLAN_KEY) for (const k of FREE_UNTIL_SET) e[k] = raw[k] ?? true;
  return e;
}

const liveWhere = (now) => ({ status: { in: LIVE }, OR: [{ expires_at: { gt: now } }, { grace_until: { gt: now } }] });

/** The Free plan's features: what every member gets, with or without a subscription. */
export async function freeFeatures(db = prisma) {
  const row = await db.tbl_subscription_plan.findUnique({ where: { plan_key: FREE_PLAN_KEY }, select: { plan_key: true, entitlements: true } });
  if (!row) return { ...FREE_DEFAULT_FEATURES };
  const e = planBenefits(row);
  return Object.fromEntries(FEATURE_KEYS.map((k) => [k, e[k]]));
}

/**
 * Effective benefits now: the highest live plan, or the free tier. A paid plan always includes
 * everything the Free plan has, so moving a feature to paid plans never takes it from subscribers.
 */
export async function entitlementsFor(userId, now = new Date()) {
  const [s, subs, free] = await Promise.all([
    getSettings(),
    prisma.tbl_user_subscription.findMany({ where: { user_id: userId, ...liveWhere(now) }, include: { plan: true }, orderBy: { expires_at: 'desc' } }),
    freeFeatures(),
  ]);
  const best = subs.filter((x) => x.plan.plan_key !== FREE_PLAN_KEY).sort((a, b) => b.plan.tier - a.plan.tier)[0];
  const e = planEntitlements(best?.plan.entitlements);
  return {
    plan: best ? { key: best.plan.plan_key, name: best.plan.name, tier: best.plan.tier } : { key: 'free', name: 'Free', tier: 0 },
    limits: {
      dailyLikes: Math.max(e.dailyLikes ?? 0, s['likes.free_daily_limit']),
      dailySuperLikes: Math.max(e.dailySuperLikes ?? 0, s['likes.free_daily_super_likes']),
      monthlyBoosts: e.monthlyBoosts,
    },
    features: Object.fromEntries(FEATURE_KEYS.map((k) => [k, e[k] || free[k]])),
    subscription: best ? subscriptionView(best) : null,
  };
}

export function subscriptionView(sub) {
  return {
    subscriptionId: sub.subscription_id.toString(),
    plan: sub.plan ? { key: sub.plan.plan_key, name: sub.plan.name } : undefined,
    platform: sub.platform,
    status: sub.status,
    startedAt: sub.started_at,
    expiresAt: sub.expires_at,
    graceUntil: sub.grace_until,
    willRenew: sub.will_renew,
    cancelledAt: sub.cancelled_at,
    manageUrl: MANAGE_URLS[sub.platform],
  };
}

/** Features some plan on offer (or the Free plan) includes. The app hides the rest: nobody could get them. */
export async function offeredFeatures() {
  const plans = (await prisma.tbl_subscription_plan.findMany({ where: { is_activated: true }, select: { plan_key: true, entitlements: true } })).map(planBenefits);
  return new Set(FEATURE_KEYS.filter((k) => plans.some((p) => p[k])));
}

/** Which of these members' plans include a feature, for lists: one query however many there are. */
export async function membersWithFeature(ids, feature, now = new Date()) {
  if (!ids.length) return new Set();
  if ((await freeFeatures())[feature]) return new Set(ids);
  const subs = await prisma.tbl_user_subscription.findMany({
    where: { user_id: { in: ids }, plan: { plan_key: { not: FREE_PLAN_KEY } }, ...liveWhere(now) },
    select: { user_id: true, plan: { select: { tier: true, entitlements: true } } },
  });
  // As in entitlementsFor: the highest live plan decides.
  const best = new Map();
  for (const x of subs) if (!best.has(x.user_id) || best.get(x.user_id).tier < x.plan.tier) best.set(x.user_id, x.plan);
  return new Set([...best].filter(([, plan]) => planEntitlements(plan.entitlements)[feature]).map(([id]) => id));
}

export async function hasFeature(userId, feature) {
  return (await entitlementsFor(userId)).features[feature] === true;
}

/** 403 BILLING_UPGRADE_REQUIRED unless the member's plan (or the Free plan) includes the feature. */
export async function requireFeature(userId, feature, message) {
  if (!(await hasFeature(userId, feature))) {
    // `details.feature` tells the app which feature to offer an upgrade for.
    throw new AppError(403, 'BILLING_UPGRADE_REQUIRED', message ?? `${FEATURE_NAMES[feature] ?? 'This feature'}: included with our paid plans. Upgrade to unlock it.`, { feature });
  }
}

// ─────────────────────────────────────────────── Credits (FR-MON-05)

/** One and several of each kind, in the words members see. */
const CREDIT_NAMES = {
  boost: ['Boost', 'Boosts'],
  super_like: ['Super Like', 'Super Likes'],
  gift: ['gift credit', 'gift credits'],
  spotlight: ['Spotlight', 'Spotlights'],
};
export const CREDIT_TYPES = Object.keys(CREDIT_NAMES);
/** The first two kinds. App versions from before the others call anything that isn't a Boost a Super Like. */
const FIRST_CREDITS = ['boost', 'super_like'];
/** Made by the same migration as the newer kinds, so it tells whether the database knows them. */
const NEWER_CREDITS_TABLE = 'tbl_product_bonus';
export const isNewerCredit = (type) => !FIRST_CREDITS.includes(type);

/** Before staff sell or give bundles and the newer credits: the server may be running ahead of its database change. */
export async function requireNewerCredits() {
  if (!(await tableReady(NEWER_CREDITS_TABLE))) throw conflict('NOT_MIGRATED', 'Run the database change on the server first (npm run db:deploy)');
}
export const requireCreditType = async (type) => (isNewerCredit(type) ? requireNewerCredits() : undefined);

/** "5 Boosts", "1 Super Like". */
export const creditText = (type, quantity) => `${quantity} ${CREDIT_NAMES[type]?.[quantity === 1 ? 0 : 1] ?? type}`;

export async function creditBalances(userId, now = new Date(), db = prisma) {
  const rows = await db.tbl_user_credit.groupBy({
    by: ['credit_type'],
    where: { user_id: userId, revoked_at: null, remaining: { gt: 0 }, expires_at: { gt: now } },
    _sum: { remaining: true },
  });
  const of = (t) => rows.find((r) => r.credit_type === t)?._sum.remaining ?? 0;
  const next = await db.tbl_user_credit.findFirst({
    where: { user_id: userId, revoked_at: null, remaining: { gt: 0 }, expires_at: { gt: now } },
    orderBy: { expires_at: 'asc' },
    select: { expires_at: true },
  });
  return { boost: of('boost'), superLike: of('super_like'), gift: of('gift'), spotlight: of('spotlight'), nextExpiry: next?.expires_at ?? null };
}

/** Takes one credit from the grant that expires first. Returns the credit row, or null if none left. */
export async function consumeCredit(db, userId, type, now = new Date()) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const c = await db.tbl_user_credit.findFirst({
      where: { user_id: userId, credit_type: type, revoked_at: null, remaining: { gt: 0 }, expires_at: { gt: now } },
      orderBy: [{ expires_at: 'asc' }, { credit_id: 'asc' }],
    });
    if (!c) return null;
    const taken = await db.tbl_user_credit.updateMany({ where: { credit_id: c.credit_id, remaining: { gt: 0 } }, data: { remaining: { decrement: 1 } } });
    if (taken.count) return c;
  }
  return null;
}

/**
 * Takes several credits at once, from the grants that expire first: all of them or none. Runs in the caller's
 * transaction, holding a lock, so two at the same moment can't both count the same credits. True if it had enough.
 */
export async function consumeCredits(tx, userId, type, quantity, now = new Date()) {
  if (quantity <= 0) return true;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_037}::int, ${Number(userId % 2147483647n)}::int)`;
  const grants = await tx.tbl_user_credit.findMany({
    where: { user_id: userId, credit_type: type, revoked_at: null, remaining: { gt: 0 }, expires_at: { gt: now } },
    orderBy: [{ expires_at: 'asc' }, { credit_id: 'asc' }],
  });
  if (grants.reduce((sum, g) => sum + g.remaining, 0) < quantity) return false;
  let left = quantity;
  for (const g of grants) {
    if (!left) break;
    const take = Math.min(left, g.remaining);
    const { count } = await tx.tbl_user_credit.updateMany({ where: { credit_id: g.credit_id, revoked_at: null, remaining: { gte: take } }, data: { remaining: { decrement: take } } });
    // Revoked (a refund) while this ran: undo everything and let them try again.
    if (!count) throw conflict('BILLING_CREDITS_CHANGED', 'Your credits just changed. Please try again.');
    left -= take;
  }
  return true;
}

export async function grantCredits(db, { userId, type, quantity, source, transactionId, expiresAt }) {
  return db.tbl_user_credit.create({
    data: { user_id: userId, credit_type: type, quantity, remaining: quantity, source, transaction_id: transactionId ?? null, expires_at: expiresAt },
  });
}

/** How long a pack's credits can be used; shown to members before they pay. */
const validMonths = (product) => product.credit_valid_months ?? 12;

/** Bundles: product_id → the credits that come with it. Read outside transactions (see ifMigrated). */
export async function bonusesOf(productIds) {
  const rows = productIds.length ? await ifMigrated(() => prisma.tbl_product_bonus.findMany({ where: { product_id: { in: productIds } }, orderBy: { credit_type: 'asc' } }), []) : [];
  const by = new Map();
  for (const r of rows) by.set(r.product_id, [...(by.get(r.product_id) ?? []), r]);
  return by;
}

export const bonusView = (rows = []) => rows.map((b) => ({ creditType: b.credit_type, quantity: b.quantity, validMonths: b.valid_months }));

/** A bundle's extra credits, linked to the payment: one refund takes back everything it bought. */
async function grantBonuses(tx, bonuses = [], { userId, transactionId, now }) {
  for (const b of bonuses) {
    await grantCredits(tx, { userId, type: b.credit_type, quantity: b.quantity, source: 'bundle', transactionId, expiresAt: new Date(now.getTime() + b.valid_months * 30 * DAY) });
  }
}

/** Gold-style monthly boosts: once per 30 days while the subscription is live. */
async function grantMonthlyCredits(db, sub, now = new Date()) {
  const plan = sub.plan ?? (await db.tbl_subscription_plan.findUnique({ where: { plan_id: sub.plan_id } }));
  const boosts = planEntitlements(plan.entitlements).monthlyBoosts;
  if (!boosts) return false;
  if (sub.last_credit_grant_at && now - sub.last_credit_grant_at < 30 * DAY) return false;
  const s = await getSettings();
  await grantCredits(db, { userId: sub.user_id, type: 'boost', quantity: boosts, source: 'monthly_grant', expiresAt: new Date(now.getTime() + s['billing.monthly_credit_valid_days'] * DAY) });
  await db.tbl_user_subscription.update({ where: { subscription_id: sub.subscription_id }, data: { last_credit_grant_at: now } });
  return true;
}

// ─────────────────────────────────────────────── Catalogue

export async function memberCatalogue(platform) {
  const plans = await prisma.tbl_subscription_plan.findMany({
    where: { is_activated: true },
    include: { products: { where: { is_activated: true, kind: 'subscription', ...(platform ? { platform } : {}) } } },
    orderBy: [{ display_order: 'asc' }, { tier: 'asc' }],
  });
  const packs = await prisma.tbl_store_product.findMany({ where: { is_activated: true, kind: 'consumable', ...(platform ? { platform } : {}) }, orderBy: { product_id: 'asc' } });
  const bonuses = await bonusesOf([...plans.flatMap((p) => p.products), ...packs].map((x) => x.product_id));
  const packView = (x) => ({ productId: x.store_product_id, platform: x.platform, creditType: x.credit_type, quantity: x.credit_quantity, validMonths: validMonths(x), bonus: bonusView(bonuses.get(x.product_id)), ...priceOf(x) });
  return {
    // The store shows the real price, renewal terms and trial before purchase (SRS §3.7). Razorpay
    // products carry their price here, and checkout shows it again before payment.
    pricesFromStore: platform !== 'razorpay',
    // Plan cards list what a plan adds on top of these.
    free: { features: await freeFeatures() },
    plans: plans
      .filter((p) => p.products.length)
      .map((p) => ({
        key: p.plan_key,
        name: p.name,
        description: p.description,
        tier: p.tier,
        benefits: planEntitlements(p.entitlements),
        products: p.products.map((x) => ({ productId: x.store_product_id, platform: x.platform, billingPeriod: x.billing_period, bonus: bonusView(bonuses.get(x.product_id)), ...priceOf(x) })),
      })),
    packs: packs.filter((x) => !isNewerCredit(x.credit_type)).map(packView),
    // Apart, because older app versions would call these Super Likes.
    extraPacks: packs.filter((x) => isNewerCredit(x.credit_type)).map(packView),
  };
}

/** Razorpay products: `price: { amountMinor, currency }` (smallest unit, e.g. paise). */
const priceOf = (x) => (x.price_minor != null && x.currency ? { price: { amountMinor: x.price_minor, currency: x.currency } } : {});

// ─────────────────────────────────────────────── Purchases (FR-MON-02/04)

/**
 * Validates one store purchase and records it. Idempotent: the same store transaction is recorded
 * once. A purchase already linked to another Zuneio account is never moved silently.
 */
export async function verifyPurchase(user, { platform, productId, purchaseToken }, req, { restoring = false } = {}) {
  const product = await prisma.tbl_store_product.findUnique({ where: { platform_store_product_id: { platform, store_product_id: productId } }, include: { plan: true } });
  if (!product || !product.is_activated) throw badRequest('BILLING_UNKNOWN_PRODUCT', 'This product isn’t available');
  if (product.kind === 'subscription' && !product.plan) throw badRequest('BILLING_UNKNOWN_PRODUCT', 'This product isn’t available');

  const v = await billingProvider.verify({ platform, storeProductId: productId, purchaseToken, billingPeriod: product.billing_period });
  if (['refunded', 'revoked'].includes(v.status)) throw badRequest('BILLING_PURCHASE_NOT_ACTIVE', 'This purchase was refunded or cancelled by the store');
  // Razorpay orders name the member they were made for.
  if (v.accountRef && v.accountRef !== String(user.user_id)) {
    throw conflict('BILLING_OWNED_BY_OTHER_ACCOUNT', 'This payment belongs to another Zuneio account. Sign in to that account to use it.');
  }

  const owner = await prisma.tbl_payment_transaction.findUnique({ where: { platform_store_transaction_id: { platform, store_transaction_id: v.storeTransactionId } } });
  if (owner && owner.user_id !== user.user_id) {
    throw conflict('BILLING_OWNED_BY_OTHER_ACCOUNT', 'This purchase belongs to another Zuneio account. Sign in to that account to use it.');
  }
  if (!owner && restoring && product.kind === 'consumable') {
    // Consumables can't be restored: they were used up or belong to the account that bought them.
    return { recorded: false };
  }

  const now = new Date();
  const bonuses = owner ? [] : (await bonusesOf([product.product_id])).get(product.product_id);
  await prisma.$transaction(async (tx) => {
    if (owner) return; // already recorded for this member
    let subscriptionId = null;
    if (product.kind === 'subscription') {
      const existing = await tx.tbl_user_subscription.findUnique({ where: { platform_original_transaction_id: { platform, original_transaction_id: v.originalTransactionId } } });
      if (existing && existing.user_id !== user.user_id) {
        throw conflict('BILLING_OWNED_BY_OTHER_ACCOUNT', 'This subscription belongs to another Zuneio account. Sign in to that account to use it.');
      }
      if (!existing && !v.willRenew && v.expiresAt) {
        // A one-off period (Razorpay) bought while the same plan is still running starts when that ends.
        const running = await tx.tbl_user_subscription.findFirst({
          where: { user_id: user.user_id, plan_id: product.plan_id, platform, status: 'active', expires_at: { gt: now } },
          orderBy: { expires_at: 'desc' },
        });
        if (running) v.expiresAt = new Date(running.expires_at.getTime() + (v.expiresAt.getTime() - v.purchasedAt.getTime()));
      }
      const data = {
        plan_id: product.plan_id,
        product_id: product.product_id,
        status: v.status,
        expires_at: v.expiresAt,
        will_renew: v.willRenew,
        grace_until: v.graceUntil ?? null,
        last_verified_at: now,
      };
      const sub = existing
        ? await tx.tbl_user_subscription.update({ where: { subscription_id: existing.subscription_id }, data })
        : await tx.tbl_user_subscription.create({ data: { ...data, user_id: user.user_id, platform, original_transaction_id: v.originalTransactionId, started_at: v.purchasedAt } });
      subscriptionId = sub.subscription_id;
      if (LIVE.includes(sub.status)) await grantMonthlyCredits(tx, { ...sub, plan: product.plan }, now);
    }
    const t = await tx.tbl_payment_transaction.create({
      data: {
        user_id: user.user_id,
        product_id: product.product_id,
        subscription_id: subscriptionId,
        platform,
        store_transaction_id: v.storeTransactionId,
        kind: 'purchase',
        amount_micros: v.amountMicros ?? null,
        currency: v.currency ?? null,
        purchased_at: v.purchasedAt,
        test_purchase: v.testPurchase === true,
      },
    });
    if (product.kind === 'consumable') {
      const months = validMonths(product);
      await grantCredits(tx, {
        userId: user.user_id,
        type: product.credit_type,
        quantity: product.credit_quantity ?? 1,
        source: 'purchase',
        transactionId: t.transaction_id,
        expiresAt: new Date(now.getTime() + months * 30 * DAY),
      });
    }
    await grantBonuses(tx, bonuses, { userId: user.user_id, transactionId: t.transaction_id, now });
    await audit(
      { actorType: 'user', actorId: user.user_id, action: 'billing.purchase_verified', objectType: 'transaction', objectId: t.transaction_id, metadata: { platform, productId, restoring, test: v.testPurchase === true }, req },
      tx,
    );
  });
  await syncIncognito(user.user_id);
  return { recorded: !owner };
}

/** Restore purchases (FR-MON-04): re-validates what the store reports for this device's account. */
export async function restorePurchases(user, { platform, purchases }, req) {
  const results = [];
  for (const p of purchases) {
    try {
      const r = await verifyPurchase(user, { platform, ...p }, req, { restoring: true });
      results.push({ productId: p.productId, restored: true, new: r.recorded });
    } catch (err) {
      results.push({ productId: p.productId, restored: false, code: err.code ?? 'BILLING_INVALID_PURCHASE', message: err.expose === false ? undefined : err.message });
    }
  }
  return results;
}

// ─────────────────────────────────────────────── Razorpay checkout


/**
 * Creates the Razorpay order the app opens checkout with. The amount comes from the product (admin
 * console), never from the app, and the order names the member so nobody else can claim the payment.
 */
export async function createRazorpayOrder(user, productId) {
  if (!env.RAZORPAY_ENABLED) throw new AppError(503, 'BILLING_PAYMENTS_UNAVAILABLE', 'Payments aren’t available right now. Please try again later.');
  const product = await prisma.tbl_store_product.findUnique({ where: { platform_store_product_id: { platform: 'razorpay', store_product_id: productId } }, include: { plan: true } });
  const sellable = product?.is_activated && product.price_minor > 0 && product.currency && (product.kind === 'consumable' || (product.plan?.is_activated && product.plan.plan_key !== FREE_PLAN_KEY));
  if (!sellable) throw badRequest('BILLING_UNKNOWN_PRODUCT', 'This product isn’t available');
  const bonus = ((await bonusesOf([product.product_id])).get(product.product_id) ?? []).map((b) => ` + ${creditText(b.credit_type, b.quantity)}`).join('');
  const main =
    product.kind === 'subscription'
      ? `${product.plan.name} · ${{ P1W: '1 week', P1M: '1 month', P3M: '3 months', P6M: '6 months', P1Y: '1 year' }[product.billing_period] ?? product.billing_period}`
      : creditText(product.credit_type, product.credit_quantity);
  const description = `${main}${bonus}`;
  const order = await razorpay.createOrder({
    amountMinor: product.price_minor,
    currency: product.currency,
    receipt: `zu_${user.user_id}_${Date.now().toString(36)}`.slice(0, 40),
    notes: { userId: String(user.user_id), storeProductId: productId },
  });
  // The member's own phone number fills in checkout's contact field, so they don't type it again.
  const prefill = user.phone_e164 ? { contact: user.phone_e164 } : {};
  return { orderId: order.id, keyId: razorpay.keyId(), amountMinor: order.amount, currency: order.currency, name: env.RAZORPAY_CHECKOUT_NAME, description, productId, prefill };
}

/**
 * Razorpay webhook `payment.captured`: records a payment the app never confirmed (closed during
 * checkout, lost connection). The webhook's signature was checked, and the payment is fetched from
 * Razorpay again; recording is idempotent, so a payment the app already confirmed is left as it is.
 */
export async function fulfilRazorpayPayment(orderId, paymentId) {
  const order = await razorpay.request('GET', `/orders/${orderId}`);
  const userId = /^\d+$/.test(order.notes?.userId ?? '') ? BigInt(order.notes.userId) : null;
  const user = userId && (await prisma.tbl_user_master.findUnique({ where: { user_id: userId }, select: { user_id: true } }));
  if (!user || !order.notes?.storeProductId) {
    logger.warn({ orderId }, 'razorpay payment for an unknown member or product');
    return { applied: false };
  }
  try {
    const r = await verifyPurchase(user, { platform: 'razorpay', productId: order.notes.storeProductId, purchaseToken: `${orderId}:${paymentId}:${razorpay.checkoutSignature(orderId, paymentId)}` });
    return { applied: r.recorded };
  } catch (err) {
    // Refunded since, or the product was switched off: nothing to grant; Razorpay must not retry.
    if (err instanceof AppError && err.status < 500) {
      logger.warn({ orderId, code: err.code }, 'razorpay payment not recorded');
      return { applied: false };
    }
    throw err;
  }
}

// ─────────────────────────────────────────────── Store notifications and reconciliation (FR-MON-03)

const EVENT_STATUS = { renewed: 'active', recovered: 'active', grace: 'grace_period', on_hold: 'on_hold', expired: 'expired', refunded: 'refunded', revoked: 'revoked' };
export const STORE_EVENTS = [...Object.keys(EVENT_STATUS), 'cancelled', 'uncancelled'];

/** Applies one store event. Unknown subscriptions are logged and ignored (the purchase may not be verified yet). */
export async function applyStoreEvent(platform, { originalTransactionId, storeTransactionId, event, expiresAt, graceUntil }, actor = null, req) {
  if (!STORE_EVENTS.includes(event)) throw badRequest('BILLING_UNKNOWN_EVENT', 'Unknown event');
  const sub = originalTransactionId
    ? await prisma.tbl_user_subscription.findUnique({ where: { platform_original_transaction_id: { platform, original_transaction_id: originalTransactionId } }, include: { plan: true } })
    : null;
  const now = new Date();
  if (!sub && !storeTransactionId) {
    logger.warn({ platform, event }, 'store event for an unknown subscription');
    return { applied: false };
  }
  const bonuses = sub && event === 'renewed' ? (await bonusesOf([sub.product_id])).get(sub.product_id) : [];
  await prisma.$transaction(async (tx) => {
    if (sub) {
      const data = { last_verified_at: now };
      if (event === 'cancelled') Object.assign(data, { will_renew: false, cancelled_at: now });
      else if (event === 'uncancelled') Object.assign(data, { will_renew: true, cancelled_at: null });
      else data.status = EVENT_STATUS[event];
      if (event === 'renewed' || event === 'recovered') Object.assign(data, { grace_until: null, ...(expiresAt ? { expires_at: expiresAt } : {}) });
      if (event === 'grace') data.grace_until = graceUntil ?? new Date(now.getTime() + 3 * DAY);
      await tx.tbl_user_subscription.update({ where: { subscription_id: sub.subscription_id }, data });
      if (event === 'renewed' && storeTransactionId) {
        const seen = await tx.tbl_payment_transaction.findUnique({ where: { platform_store_transaction_id: { platform, store_transaction_id: storeTransactionId } } });
        if (!seen) {
          const renewal = await tx.tbl_payment_transaction.create({
            data: { user_id: sub.user_id, product_id: sub.product_id, subscription_id: sub.subscription_id, platform, store_transaction_id: storeTransactionId, kind: 'renewal', purchased_at: now, test_purchase: platform === 'dev' },
          });
          await grantBonuses(tx, bonuses, { userId: sub.user_id, transactionId: renewal.transaction_id, now });
        }
        await grantMonthlyCredits(tx, { ...sub, status: 'active' }, now);
      }
    }
    if (event === 'refunded' || event === 'revoked') {
      const txWhere = storeTransactionId
        ? { platform, store_transaction_id: storeTransactionId }
        : { subscription_id: sub.subscription_id, status: 'completed' };
      const refunded = await tx.tbl_payment_transaction.findMany({ where: txWhere });
      await tx.tbl_payment_transaction.updateMany({ where: { transaction_id: { in: refunded.map((t) => t.transaction_id) } }, data: { status: event, refunded_at: now } });
      // Credits bought with a refunded purchase stop working.
      await tx.tbl_user_credit.updateMany({ where: { transaction_id: { in: refunded.map((t) => t.transaction_id) }, revoked_at: null }, data: { revoked_at: now } });
    }
    await audit(
      {
        actorType: actor ? 'admin' : 'system',
        actorId: actor?.admin_id,
        action: `billing.store_${event}`,
        objectType: sub ? 'subscription' : 'transaction',
        objectId: sub?.subscription_id ?? storeTransactionId,
        metadata: { platform },
        req,
      },
      tx,
    );
  });
  const userId = sub?.user_id ?? (await prisma.tbl_payment_transaction.findUnique({ where: { platform_store_transaction_id: { platform, store_transaction_id: storeTransactionId } } }))?.user_id;
  if (userId) {
    await syncIncognito(userId);
    if (event === 'grace' || event === 'on_hold') {
      await notify(userId, { category: 'account', title: 'There’s a problem with your payment', body: 'Update your payment method in the store to keep your benefits.', deepLink: 'zuneio://premium' });
    }
  }
  return { applied: true };
}

/** Scheduled: checks lapsed subscriptions with the store and grants monthly credits. */
export async function reconcileSubscriptions(now = new Date()) {
  const lapsed = await prisma.tbl_user_subscription.findMany({
    where: { status: { in: [...LIVE, 'on_hold'] }, expires_at: { lte: now }, OR: [{ grace_until: null }, { grace_until: { lte: now } }] },
    take: 500,
  });
  let changed = 0;
  for (const sub of lapsed) {
    const state = await billingProvider.subscriptionState({ platform: sub.platform, originalTransactionId: sub.original_transaction_id }).catch((err) => {
      logger.error({ err }, 'store check failed; will retry');
      return undefined;
    });
    if (state === undefined) continue;
    const data = state
      ? { status: state.status, expires_at: state.expiresAt ?? sub.expires_at, will_renew: state.willRenew ?? sub.will_renew, grace_until: state.graceUntil ?? null, last_verified_at: now }
      : { status: 'expired', last_verified_at: now };
    await prisma.tbl_user_subscription.update({ where: { subscription_id: sub.subscription_id }, data });
    await syncIncognito(sub.user_id);
    changed++;
  }
  const live = await prisma.tbl_user_subscription.findMany({ where: liveWhere(now), include: { plan: true }, take: 1000 });
  let granted = 0;
  for (const sub of live) if (await grantMonthlyCredits(prisma, sub, now)) granted++;
  return { changed, granted };
}

// ─────────────────────────────────────────────── Boosts and incognito

export async function activeBoost(userId, now = new Date()) {
  return prisma.tbl_user_boost.findFirst({ where: { user_id: userId, ends_at: { gt: now } }, orderBy: { ends_at: 'desc' } });
}

export async function boostedIds(ids, now = new Date()) {
  if (!ids.length) return new Set();
  const rows = await prisma.tbl_user_boost.findMany({ where: { user_id: { in: ids }, ends_at: { gt: now } }, select: { user_id: true } });
  return new Set(rows.map((r) => r.user_id));
}

/** `onStart(tx, boost)` runs in the same transaction, so what it records and the credit used always agree. */
export async function startBoost(user, req, onStart) {
  const now = new Date();
  if (await activeBoost(user.user_id, now)) throw conflict('BILLING_BOOST_ACTIVE', 'Your boost is already running');
  const s = await getSettings();
  const boost = await prisma.$transaction(async (tx) => {
    const credit = await consumeCredit(tx, user.user_id, 'boost', now);
    if (!credit) throw badRequest('BILLING_NO_CREDITS', 'You don’t have any boosts left');
    const b = await tx.tbl_user_boost.create({ data: { user_id: user.user_id, credit_id: credit.credit_id, ends_at: new Date(now.getTime() + s['billing.boost_minutes'] * 60_000) } });
    await audit({ actorType: 'user', actorId: user.user_id, action: 'billing.boost_started', objectType: 'boost', objectId: b.boost_id, req }, tx);
    await onStart?.(tx, b);
    return b;
  });
  return { boostId: boost.boost_id.toString(), startedAt: boost.started_at, endsAt: boost.ends_at };
}

/** Incognito lasts as long as the entitlement. */
export async function setIncognito(user, enabled) {
  if (!enabled) {
    await prisma.tbl_user_visibility_setting.upsert({ where: { user_id: user.user_id }, create: { user_id: user.user_id }, update: { incognito_until: null } });
    return { incognito: false, until: null };
  }
  const e = await entitlementsFor(user.user_id);
  if (!e.features.incognito) throw forbidden('BILLING_UPGRADE_REQUIRED', 'Incognito is part of Gold');
  const until = e.subscription.graceUntil && e.subscription.graceUntil > e.subscription.expiresAt ? e.subscription.graceUntil : e.subscription.expiresAt;
  await prisma.tbl_user_visibility_setting.upsert({ where: { user_id: user.user_id }, create: { user_id: user.user_id, incognito_until: until }, update: { incognito_until: until } });
  return { incognito: true, until };
}

/** Keeps incognito's end in step with the entitlement after renewals, refunds or expiry. */
export async function syncIncognito(userId) {
  const v = await prisma.tbl_user_visibility_setting.findUnique({ where: { user_id: userId } });
  if (!v?.incognito_until) return;
  const e = await entitlementsFor(userId);
  const until = e.features.incognito ? (e.subscription.graceUntil && e.subscription.graceUntil > e.subscription.expiresAt ? e.subscription.graceUntil : e.subscription.expiresAt) : null;
  await prisma.tbl_user_visibility_setting.update({ where: { user_id: userId }, data: { incognito_until: until } });
}

/** Filter for candidates: incognito members appear only to people they liked. */
export const notHiddenByIncognito = (viewerId, now = new Date()) => ({
  OR: [
    { visibility: { is: null } },
    { visibility: { is: { OR: [{ incognito_until: null }, { incognito_until: { lte: now } }] } } },
    { likes_sent: { some: { target_user_id: viewerId } } },
  ],
});

// ─────────────────────────────────────────────── Member summary

export async function memberBilling(userId) {
  const now = new Date();
  const [e, credits, boost, vis, history] = await Promise.all([
    entitlementsFor(userId, now),
    creditBalances(userId, now),
    activeBoost(userId, now),
    prisma.tbl_user_visibility_setting.findUnique({ where: { user_id: userId } }),
    prisma.tbl_user_subscription.findMany({ where: { user_id: userId }, include: { plan: true }, orderBy: { subscription_id: 'desc' }, take: 10 }),
  ]);
  return {
    ...e,
    credits,
    activeBoost: boost ? { startedAt: boost.started_at, endsAt: boost.ends_at } : null,
    incognito: Boolean(vis?.incognito_until && vis.incognito_until > now),
    subscriptions: history.map(subscriptionView),
  };
}

export async function purchaseHistory(userId) {
  const rows = await prisma.tbl_payment_transaction.findMany({ where: { user_id: userId }, include: { product: { include: { plan: true } } }, orderBy: { transaction_id: 'desc' }, take: 50 });
  return rows.map((t) => ({
    transactionId: t.transaction_id.toString(),
    product: t.product.kind === 'subscription' ? t.product.plan?.name : creditText(t.product.credit_type, t.product.credit_quantity),
    kind: t.kind,
    platform: t.platform,
    status: t.status,
    purchasedAt: t.purchased_at,
    refundedAt: t.refunded_at,
  }));
}

// ─────────────────────────────────────────────── Refunds (finance console)

export async function requestRefund(admin, transactionId, reason, req) {
  const t = await prisma.tbl_payment_transaction.findUnique({ where: { transaction_id: transactionId } });
  if (!t) throw notFound();
  if (t.status !== 'completed') throw conflict('BILLING_NOT_REFUNDABLE', 'This transaction was already refunded or revoked');
  if (await prisma.tbl_refund_request.findFirst({ where: { transaction_id: transactionId, status: 'pending' } })) throw conflict('BILLING_REFUND_PENDING', 'A refund is already waiting for approval');
  const r = await prisma.tbl_refund_request.create({ data: { transaction_id: transactionId, requested_by: admin.admin_id, reason } });
  await audit({ actorType: 'admin', actorId: admin.admin_id, action: 'billing.refund_requested', objectType: 'refund', objectId: r.refund_id, reason, req });
  return r;
}

export async function decideRefund(admin, refundId, { approve, note }, req) {
  const s = await getSettings();
  const r = await prisma.tbl_refund_request.findUnique({ where: { refund_id: refundId }, include: { transaction: true } });
  if (!r) throw notFound();
  if (r.status !== 'pending') throw conflict('BILLING_REFUND_DECIDED', 'This refund has already been decided');
  const amount = r.transaction.amount_micros != null ? Number(r.transaction.amount_micros) / 1e6 : null;
  // Unknown amounts are treated as large: a second person must approve.
  const needsSecond = amount == null || amount >= s['billing.refund_four_eyes_amount'];
  if (approve && needsSecond && r.requested_by === admin.admin_id) {
    throw conflict('BILLING_FOUR_EYES', 'Another finance approver must approve this refund');
  }
  const claimed = await prisma.tbl_refund_request.updateMany({
    where: { refund_id: refundId, status: 'pending' },
    data: { status: approve ? 'approved' : 'rejected', decided_by: admin.admin_id, decided_at: new Date(), decision_note: note ?? null },
  });
  if (!claimed.count) throw conflict('BILLING_REFUND_DECIDED', 'This refund has already been decided');
  if (approve) {
    try {
      await billingProvider.refund({ platform: r.transaction.platform, storeTransactionId: r.transaction.store_transaction_id });
    } catch (err) {
      await prisma.tbl_refund_request.update({ where: { refund_id: refundId }, data: { status: 'failed', decision_note: `${note ?? ''} Store refused: ${err.message}`.trim() } });
      throw conflict('BILLING_REFUND_FAILED', `The store didn’t accept the refund: ${err.message}`);
    }
    const sub = r.transaction.subscription_id ? await prisma.tbl_user_subscription.findUnique({ where: { subscription_id: r.transaction.subscription_id } }) : null;
    await applyStoreEvent(r.transaction.platform, { originalTransactionId: sub?.original_transaction_id, storeTransactionId: r.transaction.store_transaction_id, event: 'refunded' }, admin, req);
    if (sub) await prisma.tbl_user_subscription.update({ where: { subscription_id: sub.subscription_id }, data: { status: 'refunded' } });
    if (r.transaction.user_id) await syncIncognito(r.transaction.user_id);
  }
  await audit({ actorType: 'admin', actorId: admin.admin_id, action: approve ? 'billing.refund_approved' : 'billing.refund_rejected', objectType: 'refund', objectId: refundId, reason: note, req });
}
