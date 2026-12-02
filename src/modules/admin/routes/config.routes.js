import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { parse } from '../../../common/validate.js';
import { notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { getSettings, invalidateSettings, SETTING_DEFAULTS, SETTING_RANGES } from '../../../common/settings.js';
import { requirePermission } from '../../../middleware/adminAuth.js';

/**
 * Runtime limits, plus the read-only report-reason list moderators need for enforcement forms.
 * Reference lists are edited under /masters (masters.routes.js).
 */
export const configRouter = Router();

const configGuard = requirePermission('config.manage');

configRouter.get('/config/report-reasons', requirePermission('moderation.view'), async (req, res) => {
  const rows = await prisma.tbl_report_reason_master.findMany({ where: { is_deleted: false }, orderBy: [{ display_order: 'asc' }, { reason_code: 'asc' }] });
  ok(res, rows.map((r) => ({ code: r.reason_code, label: r.label, caseType: r.case_type, priority: r.priority, active: r.is_activated })));
});

configRouter.get('/config/settings', configGuard, async (req, res) => {
  const values = await getSettings();
  ok(res, Object.keys(SETTING_DEFAULTS).map((key) => ({ key, value: values[key], defaultValue: SETTING_DEFAULTS[key] })));
});

configRouter.put('/config/settings/:key', configGuard, async (req, res) => {
  const key = req.params.key;
  if (!(key in SETTING_DEFAULTS)) throw notFound();
  const [min, max] = SETTING_RANGES[key] ?? [0, 100_000_000];
  const { value } = parse(z.object({ value: z.number().int().min(min).max(max) }), req.body);
  const before = (await getSettings())[key];
  await prisma.tbl_app_setting.upsert({
    where: { setting_key: key },
    create: { setting_key: key, value, updated_by: req.admin.admin_id },
    update: { value, updated_by: req.admin.admin_id },
  });
  invalidateSettings();
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'config.setting_updated', objectType: 'setting', objectId: key, metadata: { before, after: value }, req });
  ok(res, { key, value });
});
