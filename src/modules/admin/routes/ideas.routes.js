import { Router } from 'express';
import { env } from '../../../config/env.js';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { getSettings } from '../../../common/settings.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { monthCostMicros } from '../../ai/ai.service.js';

const DAYS = 30;

/** Ideas and matching: which engine runs, what it costs and how much it is used. Totals only, never a member. */
export const ideasAdminRouter = Router();

ideasAdminRouter.get('/ideas/overview', requirePermission('config.manage'), async (req, res) => {
  const since = new Date(Date.now() - DAYS * 86_400_000);
  const [s, cost, rows, [people], quiz, active, ratings] = await Promise.all([
    getSettings(),
    monthCostMicros(),
    prisma.tbl_ai_usage.groupBy({ by: ['feature', 'engine', 'status'], where: { created_date: { gte: since } }, _count: { _all: true } }),
    prisma.$queryRaw`SELECT count(DISTINCT user_id)::int AS n FROM tbl_ai_usage WHERE created_date >= ${since}`,
    prisma.tbl_user_personality.count({ where: { user: { is_deleted: false } } }),
    prisma.tbl_user_master.count({ where: { account_status: 'active', is_deleted: false } }),
    prisma.tbl_recommendation_feedback.groupBy({ by: ['rating'], _count: { _all: true } }),
  ]);
  const features = new Map();
  for (const r of rows) {
    const f = features.get(r.feature) ?? { feature: r.feature, builtIn: 0, ai: 0, aiFailed: 0 };
    if (r.engine === 'rules') f.builtIn += r._count._all;
    else if (r.status === 'ok') f.ai += r._count._all;
    else f.aiFailed += r._count._all;
    features.set(r.feature, f);
  }
  const rated = (rating) => ratings.find((r) => r.rating === rating)?._count._all ?? 0;
  ok(res, {
    days: DAYS,
    // The key itself is never sent anywhere.
    engine: env.AI_PROVIDER === 'anthropic' ? { kind: 'claude', model: env.AI_MODEL } : { kind: 'builtIn', model: null },
    settings: {
      ideas: s['ai.enabled'] === 1,
      compatibility: s['compatibility.enabled'] === 1,
      dailyRequests: s['ai.daily_requests'],
      monthlyBudgetUsd: s['ai.monthly_budget_usd'],
      rankingPercent: s['discovery.ranking_v3_percent'],
    },
    monthCostUsd: Math.round(cost / 10_000) / 100,
    members: people.n,
    features: [...features.values()].sort((a, b) => b.builtIn + b.ai - (a.builtIn + a.ai)),
    quiz: { done: quiz, activeMembers: active },
    feedback: { more: rated('more'), less: rated('less') },
  });
});
