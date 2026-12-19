import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { idParam, pageQuery, paginate, parse } from '../../../common/validate.js';
import { badRequest, conflict, notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { getSettings } from '../../../common/settings.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { bonusesOf, CREDIT_TYPES, creditBalances, creditText, decideRefund, entitlementsFor, FEATURE_KEYS, FREE_PLAN_KEY, planBenefits, reconcileSubscriptions, requestRefund, requireCreditType, requireNewerCredits, subscriptionView } from '../../billing/billing.service.js';

/**
 * Plans and store products (billing.manage, FR-MON-01) and the finance console (finance.view,
 * refund.approve): transactions, subscriptions, entitlement history, refunds and reconciliation.
 */
export const billingAdminRouter = Router();
const canConfigure = requirePermission('billing.manage');
const canView = requirePermission('finance.view');
const canRefund = requirePermission('refund.approve');

const money = (t) => (t.amount_micros != null ? { amount: Number(t.amount_micros) / 1e6, currency: t.currency } : null);

function planView(p, bonuses) {
  return {
    planId: p.plan_id.toString(),
    key: p.plan_key,
    name: p.name,
    description: p.description,
    tier: p.tier,
    benefits: planBenefits(p),
    // The Free plan sets what members without a subscription get; it has no store products.
    isFree: p.plan_key === FREE_PLAN_KEY,
    order: p.display_order,
    active: p.is_activated,
    products: (p.products ?? []).map((x) => productView(x, bonuses)),
  };
}

function productView(x, bonuses = new Map()) {
  return {
    productId: x.product_id.toString(),
    platform: x.platform,
    storeProductId: x.store_product_id,
    kind: x.kind,
    planId: x.plan_id?.toString() ?? null,
    billingPeriod: x.billing_period,
    creditType: x.credit_type,
    creditQuantity: x.credit_quantity,
    creditValidMonths: x.credit_valid_months,
    // A bundle: credits that come with it, on every purchase and renewal.
    bonus: (bonuses.get(x.product_id) ?? []).map((b) => ({ creditType: b.credit_type, quantity: b.quantity, validMonths: b.valid_months })),
    // Razorpay products only; the stores set their own prices.
    price: x.price_minor != null ? { amountMinor: x.price_minor, currency: x.currency } : null,
    active: x.is_activated,
  };
}

function txView(t) {
  return {
    transactionId: t.transaction_id.toString(),
    userId: t.user_id?.toString() ?? null,
    platform: t.platform,
    storeTransactionId: t.store_transaction_id,
    product: t.product ? (t.product.kind === 'subscription' ? (t.product.plan?.name ?? t.product.store_product_id) : creditText(t.product.credit_type, t.product.credit_quantity)) : null,
    storeProductId: t.product?.store_product_id ?? null,
    kind: t.kind,
    status: t.status,
    price: money(t),
    purchasedAt: t.purchased_at,
    refundedAt: t.refunded_at,
    test: t.test_purchase,
  };
}

// ─────────────────────────────────────────────── Plans and products

const benefits = z.object({
  dailyLikes: z.number().int().min(0).max(100_000).nullable().optional(),
  dailySuperLikes: z.number().int().min(0).max(1000).nullable().optional(),
  monthlyBoosts: z.number().int().min(0).max(100).optional(),
  ...Object.fromEntries(FEATURE_KEYS.map((k) => [k, z.boolean().optional()])),
});

billingAdminRouter.get('/billing/plans', canConfigure, async (req, res) => {
  const [plans, packs] = await Promise.all([
    prisma.tbl_subscription_plan.findMany({ include: { products: { orderBy: { product_id: 'asc' } } }, orderBy: [{ display_order: 'asc' }, { tier: 'asc' }] }),
    prisma.tbl_store_product.findMany({ where: { kind: 'consumable' }, orderBy: { product_id: 'asc' } }),
  ]);
  const bonuses = await bonusesOf([...plans.flatMap((p) => p.products), ...packs].map((x) => x.product_id));
  ok(res, { plans: plans.map((p) => planView(p, bonuses)), packs: packs.map((x) => productView(x, bonuses)), featureKeys: FEATURE_KEYS, creditTypes: CREDIT_TYPES });
});

billingAdminRouter.post('/billing/plans', canConfigure, async (req, res) => {
  const b = parse(z.object({ key: z.string().regex(/^[a-z][a-z0-9_]{1,30}$/), name: z.string().trim().min(2).max(60), description: z.string().max(300).optional(), tier: z.number().int().min(1).max(10), benefits }), req.body);
  if (b.key === FREE_PLAN_KEY || (await prisma.tbl_subscription_plan.findUnique({ where: { plan_key: b.key } }))) throw conflict('BILLING_PLAN_EXISTS', 'A plan with this key exists');
  const p = await prisma.tbl_subscription_plan.create({ data: { plan_key: b.key, name: b.name, description: b.description, tier: b.tier, entitlements: b.benefits, created_by: req.admin.admin_id } });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'billing.plan_created', objectType: 'plan', objectId: p.plan_id, metadata: { key: b.key }, req });
  ok(res, planView(p), 201);
});

billingAdminRouter.patch('/billing/plans/:id', canConfigure, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(z.object({ name: z.string().trim().min(2).max(60).optional(), description: z.string().max(300).nullable().optional(), tier: z.number().int().min(1).max(10).optional(), benefits: benefits.optional(), order: z.number().int().optional(), active: z.boolean().optional() }), req.body);
  const before = await prisma.tbl_subscription_plan.findUnique({ where: { plan_id: id } });
  if (!before) throw notFound();
  if (before.plan_key === FREE_PLAN_KEY) {
    // Free members' likes and Super Likes are set under Settings; the Free plan only switches features.
    if (b.tier !== undefined || b.active === false) throw badRequest('BILLING_FREE_PLAN', 'The Free plan always applies and has no tier');
    if (b.benefits) b.benefits = Object.fromEntries(Object.entries(b.benefits).filter(([k]) => FEATURE_KEYS.includes(k)));
  }
  const p = await prisma.tbl_subscription_plan.update({
    where: { plan_id: id },
    data: { name: b.name, description: b.description, tier: b.tier, entitlements: b.benefits ? { ...planBenefits(before), ...b.benefits } : undefined, display_order: b.order, is_activated: b.active, updated_by: req.admin.admin_id },
    include: { products: true },
  });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'billing.plan_updated', objectType: 'plan', objectId: id, metadata: { before: planBenefits(before), after: planBenefits(p) }, req });
  ok(res, planView(p));
});

/** Razorpay prices, in the currency's smallest unit (paise for INR). Razorpay's minimum is 100 (₹1). */
const price = z.object({ amountMinor: z.number().int().min(100).max(100_000_000), currency: z.string().regex(/^[A-Z]{3}$/).default('INR') });
/** A bundle's extra credits: at most one row for each kind. */
const bonus = z
  .array(z.object({ creditType: z.enum(CREDIT_TYPES), quantity: z.number().int().min(1).max(1000), validMonths: z.number().int().min(1).max(24).default(12) }).strict())
  .max(CREDIT_TYPES.length)
  .refine((rows) => new Set(rows.map((r) => r.creditType)).size === rows.length, 'each kind of credit once');
const bonusRows = (rows) => rows.map((b) => ({ credit_type: b.creditType, quantity: b.quantity, valid_months: b.validMonths }));
const productPlatform = z.enum(['google_play', 'app_store', 'dev', 'razorpay']);

billingAdminRouter.post('/billing/products', canConfigure, async (req, res) => {
  const b = parse(
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('subscription'), platform: productPlatform, storeProductId: z.string().regex(/^[A-Za-z0-9._-]{3,120}$/), planId: idParam, billingPeriod: z.enum(['P1W', 'P1M', 'P3M', 'P6M', 'P1Y']), price: price.optional(), bonus: bonus.optional() }),
      z.object({ kind: z.literal('consumable'), platform: productPlatform, storeProductId: z.string().regex(/^[A-Za-z0-9._-]{3,120}$/), creditType: z.enum(CREDIT_TYPES), creditQuantity: z.number().int().min(1).max(1000), creditValidMonths: z.number().int().min(1).max(24).default(12), price: price.optional(), bonus: bonus.optional() }),
    ]),
    req.body,
  );
  if (b.platform === 'razorpay' && !b.price) throw badRequest('BILLING_PRICE_REQUIRED', 'Razorpay products need a price');
  if (b.platform !== 'razorpay' && b.price) throw badRequest('BILLING_PRICE_FROM_STORE', 'Store products take their price from the store');
  if (b.kind === 'consumable') await requireCreditType(b.creditType);
  const extra = b.bonus?.length ? { bonuses: { create: bonusRows(b.bonus) } } : {};
  if (b.bonus?.length) await requireNewerCredits();
  const priced = b.price ? { price_minor: b.price.amountMinor, currency: b.price.currency } : {};
  if (b.kind === 'subscription') {
    const plan = await prisma.tbl_subscription_plan.findUnique({ where: { plan_id: b.planId } });
    if (!plan) throw notFound();
    if (plan.plan_key === FREE_PLAN_KEY) throw badRequest('BILLING_FREE_PLAN', 'The Free plan can’t be sold');
  }
  if (await prisma.tbl_store_product.findUnique({ where: { platform_store_product_id: { platform: b.platform, store_product_id: b.storeProductId } } })) {
    throw conflict('BILLING_PRODUCT_EXISTS', 'This store product is already mapped');
  }
  const x = await prisma.tbl_store_product.create({
    data:
      b.kind === 'subscription'
        ? { kind: b.kind, platform: b.platform, store_product_id: b.storeProductId, plan_id: b.planId, billing_period: b.billingPeriod, created_by: req.admin.admin_id, ...priced, ...extra }
        : { kind: b.kind, platform: b.platform, store_product_id: b.storeProductId, credit_type: b.creditType, credit_quantity: b.creditQuantity, credit_valid_months: b.creditValidMonths, created_by: req.admin.admin_id, ...priced, ...extra },
  });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'billing.product_created', objectType: 'product', objectId: x.product_id, metadata: { storeProductId: b.storeProductId, platform: b.platform, ...(b.bonus?.length ? { bonus: b.bonus } : {}) }, req });
  ok(res, productView(x, await bonusesOf([x.product_id])), 201);
});

billingAdminRouter.patch('/billing/products/:id', canConfigure, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(z.object({ active: z.boolean().optional(), price: price.optional(), bonus: bonus.optional() }).refine((v) => v.active !== undefined || v.price || v.bonus, 'nothing to change'), req.body);
  const current = await prisma.tbl_store_product.findUnique({ where: { product_id: id } });
  if (!current) throw notFound();
  if (b.price && current.platform !== 'razorpay') throw badRequest('BILLING_PRICE_FROM_STORE', 'Store products take their price from the store');
  if (b.bonus) {
    await requireNewerCredits();
    // For purchases and renewals from now on; credits already given stay as they are.
    const before = (await bonusesOf([id])).get(id) ?? [];
    await prisma.$transaction([prisma.tbl_product_bonus.deleteMany({ where: { product_id: id } }), prisma.tbl_product_bonus.createMany({ data: bonusRows(b.bonus).map((r) => ({ product_id: id, ...r })) })]);
    await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'billing.product_bundle_changed', objectType: 'product', objectId: id, metadata: { from: before.map((r) => ({ creditType: r.credit_type, quantity: r.quantity })), to: b.bonus }, req });
  }
  // A new price applies to orders made from now on; payments already made keep what they paid.
  const x = await prisma.tbl_store_product.update({
    where: { product_id: id },
    data: { ...(b.active !== undefined ? { is_activated: b.active } : {}), ...(b.price ? { price_minor: b.price.amountMinor, currency: b.price.currency } : {}) },
  });
  if (b.active !== undefined) await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: b.active ? 'billing.product_enabled' : 'billing.product_disabled', objectType: 'product', objectId: id, req });
  if (b.price) await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'billing.product_price_changed', objectType: 'product', objectId: id, metadata: { from: current.price_minor, to: b.price.amountMinor, currency: b.price.currency }, req });
  ok(res, productView(x, await bonusesOf([id])));
});

// ─────────────────────────────────────────────── Finance console

billingAdminRouter.get('/finance/summary', canView, async (req, res) => {
  const now = new Date();
  const since = new Date(now.getTime() - 30 * 86_400_000);
  const [byStatus, tx30, refunds30, pendingRefunds, lapsedUnchecked] = await Promise.all([
    prisma.tbl_user_subscription.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.tbl_payment_transaction.groupBy({ by: ['platform', 'currency'], where: { purchased_at: { gte: since }, status: 'completed', test_purchase: false }, _count: { _all: true }, _sum: { amount_micros: true } }),
    prisma.tbl_payment_transaction.count({ where: { refunded_at: { gte: since } } }),
    prisma.tbl_refund_request.count({ where: { status: 'pending' } }),
    prisma.tbl_user_subscription.count({ where: { status: { in: ['active', 'grace_period'] }, expires_at: { lt: new Date(now.getTime() - 3_600_000) }, OR: [{ grace_until: null }, { grace_until: { lt: now } }] } }),
  ]);
  ok(res, {
    subscriptions: Object.fromEntries(byStatus.map((r) => [r.status, r._count._all])),
    last30Days: tx30.map((r) => ({ platform: r.platform, currency: r.currency, transactions: r._count._all, amount: r._sum.amount_micros != null ? Number(r._sum.amount_micros) / 1e6 : null })),
    refundsLast30Days: refunds30,
    pendingRefunds,
    // Should be 0 after each hourly reconciliation run.
    awaitingReconciliation: lapsedUnchecked,
    refundFourEyesAmount: (await getSettings())['billing.refund_four_eyes_amount'],
  });
});

billingAdminRouter.get('/finance/transactions', canView, async (req, res) => {
  const q = parse(pageQuery.extend({ q: z.string().trim().max(200).optional(), userId: idParam.optional(), status: z.enum(['completed', 'refunded', 'revoked']).optional() }), req.query);
  const { rows, meta } = await paginate(prisma.tbl_payment_transaction, {
    where: {
      ...(q.userId ? { user_id: q.userId } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.q ? { store_transaction_id: { contains: q.q } } : {}),
    },
    include: { product: { include: { plan: true } } },
    orderBy: { transaction_id: 'desc' },
    skip: q.skip,
    limit: q.limit,
  });
  ok(res, { ...meta, items: rows.map(txView) });
});

/** A member's billing: entitlements now, subscription history, credits and transactions. */
billingAdminRouter.get('/finance/members/:userId', canView, async (req, res) => {
  const userId = parse(idParam, req.params.userId);
  const [e, subs, credits, txs, grants] = await Promise.all([
    entitlementsFor(userId),
    prisma.tbl_user_subscription.findMany({ where: { user_id: userId }, include: { plan: true }, orderBy: { subscription_id: 'desc' } }),
    creditBalances(userId),
    prisma.tbl_payment_transaction.findMany({ where: { user_id: userId }, include: { product: { include: { plan: true } } }, orderBy: { transaction_id: 'desc' }, take: 100 }),
    prisma.tbl_user_credit.findMany({ where: { user_id: userId }, orderBy: { credit_id: 'desc' }, take: 50 }),
  ]);
  ok(res, {
    entitlements: e,
    subscriptions: subs.map((s) => ({ ...subscriptionView(s), originalTransactionId: s.original_transaction_id, lastVerifiedAt: s.last_verified_at })),
    credits,
    creditHistory: grants.map((g) => ({ creditId: g.credit_id.toString(), type: g.credit_type, source: g.source, quantity: g.quantity, remaining: g.remaining, expiresAt: g.expires_at, revokedAt: g.revoked_at, createdAt: g.created_date })),
    transactions: txs.map(txView),
  });
});

billingAdminRouter.post('/finance/reconcile', canView, async (req, res) => {
  const r = await reconcileSubscriptions();
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'billing.reconcile_run', metadata: r, req });
  ok(res, r);
});

billingAdminRouter.get('/refunds', canView, async (req, res) => {
  const q = parse(pageQuery.extend({ status: z.enum(['pending', 'approved', 'rejected', 'failed']).default('pending') }), req.query);
  const { rows, meta } = await paginate(prisma.tbl_refund_request, {
    where: { status: q.status },
    include: { transaction: { include: { product: { include: { plan: true } } } }, requester: true, decider: true },
    orderBy: { refund_id: q.status === 'pending' ? 'asc' : 'desc' },
    skip: q.skip,
    limit: q.limit,
  });
  ok(res, {
    ...meta,
    items: rows.map((r) => ({
      refundId: r.refund_id.toString(),
      status: r.status,
      reason: r.reason,
      requestedBy: r.requester.full_name,
      requestedById: r.requested_by.toString(),
      requestedAt: r.created_date,
      decidedBy: r.decider?.full_name ?? null,
      decidedAt: r.decided_at,
      note: r.decision_note,
      transaction: txView(r.transaction),
    })),
  });
});

billingAdminRouter.post('/refunds', canView, async (req, res) => {
  const b = parse(z.object({ transactionId: idParam, reason: z.string().trim().min(10).max(500) }), req.body);
  const r = await requestRefund(req.admin, b.transactionId, b.reason, req);
  ok(res, { refundId: r.refund_id.toString(), status: r.status }, 201);
});

billingAdminRouter.post('/refunds/:id/decision', canRefund, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(z.object({ approve: z.boolean(), note: z.string().trim().max(500).optional() }), req.body);
  await decideRefund(req.admin, id, b, req);
  ok(res, { decided: true });
});
