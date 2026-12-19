import { Router } from 'express';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { getSettings } from '../../../common/settings.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { freeFeatures, planBenefits } from '../../billing/billing.service.js';
import { EXTRAS, extraReady } from '../../extras/extras.js';

const DAYS = 30;

/** Extra features: on or off (through /config/settings), who can use them, and totals. Never a member. */
export const extrasAdminRouter = Router();

extrasAdminRouter.get('/extras/overview', requirePermission('config.manage'), async (req, res) => {
  const since = new Date(Date.now() - DAYS * 86_400_000);
  const [s, free, plans] = await Promise.all([getSettings(), freeFeatures(), prisma.tbl_subscription_plan.findMany({ where: { is_activated: true }, orderBy: { tier: 'asc' }, select: { plan_key: true, name: true, entitlements: true } })]);
  const items = await Promise.all(
    EXTRAS.map(async (f) => {
      const ready = await extraReady(f);
      return {
        key: f.key,
        name: f.name,
        about: f.about,
        setting: f.setting,
        enabled: s[f.setting] === 1,
        // False until the database change has been run on this server.
        ready,
        // Null: free for everyone. What the Free plan has, every plan has (entitlementsFor).
        plans: f.planFeature ? plans.filter((p) => free[f.planFeature] || planBenefits(p)[f.planFeature]).map((p) => p.name) : null,
        // Anything staff should know: why members don't see it yet, or how it runs on this server.
        note: ready && f.stocked && !(await f.stocked()) ? f.notStocked : (f.note?.() ?? null),
        usage: ready ? await f.usage(since) : [],
      };
    }),
  );
  ok(res, { days: DAYS, items });
});
