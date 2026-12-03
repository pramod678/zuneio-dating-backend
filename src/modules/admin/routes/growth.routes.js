import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { idParam, pageQuery, paginate, parse } from '../../../common/validate.js';
import { conflict, notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { getSettings, invalidateSettings } from '../../../common/settings.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { cityCenter, cityCenterGeohash, createCohortCode, openCity } from '../../growth/growth.service.js';

/** Launch cities, waitlists and invite codes (FR-GRO-01/02). */
export const growthAdminRouter = Router();
const canManage = requirePermission('growth.manage');

function cityView(c, counts = {}) {
  return {
    cityId: c.city_id.toString(),
    name: c.name,
    state: c.state_name,
    ...cityCenter(c),
    radiusKm: c.radius_km,
    status: c.status,
    launchThreshold: c.launch_threshold,
    autoOpen: c.auto_open,
    openedAt: c.opened_at,
    waiting: counts.waiting ?? 0,
    members: counts.members ?? 0,
  };
}

function codeView(r) {
  return {
    codeId: r.code_id.toString(),
    code: r.code,
    kind: r.kind,
    label: r.label,
    cityId: r.city_id?.toString() ?? null,
    cityName: r.city?.name ?? null,
    maxUses: r.max_uses,
    usedCount: r.used_count,
    expiresAt: r.expires_at,
    active: r.is_activated,
    createdAt: r.created_date,
  };
}

const liveCity = { is_deleted: false };

/** Waitlist sizes for the given cities: while waiting everyone listed is waiting; once open, the list is the city's members. */
async function withCounts(cities) {
  const counts = await prisma.tbl_city_waitlist.groupBy({ by: ['city_id'], where: { city_id: { in: cities.map((c) => c.city_id) } }, _count: { _all: true } });
  return cities.map((c) => {
    const total = counts.find((m) => m.city_id === c.city_id)?._count._all ?? 0;
    return cityView(c, c.status === 'open' ? { waiting: 0, members: total } : { waiting: total, members: 0 });
  });
}

/** Settings, totals and the city names for pickers; the cities and codes tables page separately. */
growthAdminRouter.get('/growth/overview', canManage, async (req, res) => {
  const [s, cityOptions, openCities, waiting, memberCodes, redemptions, notified] = await Promise.all([
    getSettings(),
    prisma.tbl_city_master.findMany({ where: liveCity, select: { city_id: true, name: true, status: true }, orderBy: { name: 'asc' } }),
    prisma.tbl_city_master.count({ where: { ...liveCity, status: 'open' } }),
    prisma.tbl_city_waitlist.count({ where: { city: { ...liveCity, status: { not: 'open' } } } }),
    prisma.tbl_invite_code.aggregate({ where: { kind: 'member' }, _count: { _all: true }, _sum: { used_count: true } }),
    prisma.tbl_invite_redemption.count(),
    prisma.tbl_city_waitlist.count({ where: { notified_at: { not: null } } }),
  ]);
  ok(res, {
    gatingEnabled: s['growth.city_gating_enabled'] === 1,
    memberInvitesEach: s['growth.member_invites'],
    cityOptions: cityOptions.map((c) => ({ cityId: c.city_id.toString(), name: c.name, status: c.status })),
    stats: { cities: cityOptions.length, openCities, waiting },
    invites: {
      memberCodes: memberCodes._count._all,
      memberRedemptions: memberCodes._sum.used_count ?? 0,
      totalRedemptions: redemptions,
      notifiedOnOpen: notified,
    },
  });
});

growthAdminRouter.get('/growth/cities', canManage, async (req, res) => {
  const { skip, limit } = parse(pageQuery, req.query);
  const { rows, meta } = await paginate(prisma.tbl_city_master, { where: liveCity, orderBy: [{ status: 'asc' }, { name: 'asc' }, { city_id: 'asc' }], skip, limit });
  ok(res, { ...meta, items: await withCounts(rows) });
});

growthAdminRouter.get('/growth/codes', canManage, async (req, res) => {
  const { skip, limit } = parse(pageQuery, req.query);
  const { rows, meta } = await paginate(prisma.tbl_invite_code, { where: { kind: 'cohort' }, include: { city: true }, orderBy: { code_id: 'desc' }, skip, limit });
  ok(res, { ...meta, items: rows.map(codeView) });
});

growthAdminRouter.put('/growth/gating', canManage, async (req, res) => {
  const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body);
  const value = enabled ? 1 : 0;
  const key = 'growth.city_gating_enabled';
  await prisma.tbl_app_setting.upsert({ where: { setting_key: key }, create: { setting_key: key, value, updated_by: req.admin.admin_id }, update: { value, updated_by: req.admin.admin_id } });
  invalidateSettings();
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'growth.gating_updated', objectType: 'setting', objectId: key, metadata: { enabled }, req });
  ok(res, { gatingEnabled: enabled });
});

const cityBody = z.object({
  name: z.string().trim().min(2).max(80),
  state: z.string().trim().min(2).max(80),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  radiusKm: z.number().int().min(5).max(150).default(30),
  launchThreshold: z.number().int().min(1).max(1_000_000).default(500),
  autoOpen: z.boolean().default(false),
});

growthAdminRouter.post('/growth/cities', canManage, async (req, res) => {
  const b = parse(cityBody, req.body);
  const dup = await prisma.tbl_city_master.findFirst({ where: { name: b.name, state_name: b.state } });
  if (dup && !dup.is_deleted) throw conflict('GROWTH_CITY_EXISTS', 'This city is already set up');
  const data = {
    name: b.name,
    state_name: b.state,
    center_geohash: cityCenterGeohash(b.latitude, b.longitude),
    radius_km: b.radiusKm,
    launch_threshold: b.launchThreshold,
    auto_open: b.autoOpen,
    created_by: req.admin.admin_id,
  };
  const c = dup
    ? await prisma.tbl_city_master.update({ where: { city_id: dup.city_id }, data: { ...data, is_deleted: false, status: 'waitlist', opened_at: null } })
    : await prisma.tbl_city_master.create({ data });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'growth.city_created', objectType: 'city', objectId: c.city_id, metadata: { name: b.name }, req });
  ok(res, cityView(c), 201);
});

growthAdminRouter.patch('/growth/cities/:id', canManage, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const b = parse(cityBody.partial().extend({ remove: z.boolean().optional() }), req.body);
  const c = await prisma.tbl_city_master.findFirst({ where: { city_id: id, is_deleted: false } });
  if (!c) throw notFound('GROWTH_CITY_NOT_FOUND', 'No such city');
  const lat = b.latitude ?? cityCenter(c).latitude;
  const lon = b.longitude ?? cityCenter(c).longitude;
  const next = await prisma.tbl_city_master.update({
    where: { city_id: id },
    data: {
      name: b.name,
      state_name: b.state,
      center_geohash: b.latitude != null || b.longitude != null ? cityCenterGeohash(lat, lon) : undefined,
      radius_km: b.radiusKm,
      launch_threshold: b.launchThreshold,
      auto_open: b.autoOpen,
      is_deleted: b.remove ? true : undefined,
      updated_by: req.admin.admin_id,
    },
  });
  if (b.remove) await prisma.tbl_city_waitlist.deleteMany({ where: { city_id: id } });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: b.remove ? 'growth.city_removed' : 'growth.city_updated', objectType: 'city', objectId: id, req });
  ok(res, cityView(next));
});

growthAdminRouter.post('/growth/cities/:id/open', canManage, async (req, res) => {
  const id = parse(idParam, req.params.id);
  await openCity(id, req.admin, req);
  ok(res, cityView(await prisma.tbl_city_master.findUnique({ where: { city_id: id } })));
});

growthAdminRouter.post('/growth/codes', canManage, async (req, res) => {
  const b = parse(
    z.object({
      code: z.string().trim().max(20).optional(),
      label: z.string().trim().min(2).max(80),
      maxUses: z.number().int().min(1).max(100_000),
      expiresAt: z.coerce.date().optional(),
      cityId: idParam.optional(),
    }),
    req.body,
  );
  try {
    const row = await createCohortCode(req.admin, b, req);
    ok(res, codeView(await prisma.tbl_invite_code.findUnique({ where: { code_id: row.code_id }, include: { city: true } })), 201);
  } catch (err) {
    if (err.code === 'P2002') throw conflict('GROWTH_CODE_TAKEN', 'This code is already in use');
    throw err;
  }
});

growthAdminRouter.patch('/growth/codes/:id', canManage, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const { active } = parse(z.object({ active: z.boolean() }), req.body);
  const row = await prisma.tbl_invite_code.findUnique({ where: { code_id: id } });
  if (!row) throw notFound();
  const next = await prisma.tbl_invite_code.update({ where: { code_id: id }, data: { is_activated: active }, include: { city: true } });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: active ? 'growth.code_enabled' : 'growth.code_disabled', objectType: 'invite_code', objectId: id, req });
  ok(res, codeView(next));
});
