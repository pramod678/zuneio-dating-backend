import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { idParam, pageOfList, pageQuery, parse } from '../../../common/validate.js';
import { conflict, notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { PLATFORMS } from '../../appReleases/appReleases.routes.js';
import { compareVersions, newest } from '../../appReleases/appVersion.js';

/** App versions: the releases the app compares itself with (GET /api/v1/app/update). */
export const appReleasesAdminRouter = Router();
const guard = requirePermission('config.manage');
const log = (req, action, r, metadata) => audit({ actorType: 'admin', actorId: req.admin.admin_id, action, objectType: 'app_release', objectId: r.release_id.toString(), metadata, req });

// The app opens this link for members, so it can only ever lead to the platform's own store.
const STORE_HOSTS = { android: ['play.google.com'], ios: ['apps.apple.com', 'testflight.apple.com'] };
const STORE_HINT = { android: 'A Google Play link (https://play.google.com/…)', ios: 'An App Store or TestFlight link (https://apps.apple.com/…)' };
function isStoreUrl(platform, value) {
  const url = URL.parse(value);
  return url?.protocol === 'https:' && STORE_HOSTS[platform].includes(url.host) && !url.username && !url.password;
}

const releaseBody = z
  .object({
    platform: z.enum(PLATFORMS),
    version: z.string().trim().regex(/^(0|[1-9]\d{0,5})(\.(0|[1-9]\d{0,5})){2}$/, 'Three numbers, e.g. 1.2.0'),
    build: z.number().int().min(0).max(2_100_000_000).default(0),
    mandatory: z.boolean().default(false),
    live: z.boolean().default(false),
    storeUrl: z.string().trim().max(500),
    notes: z.string().trim().max(2000).default(''),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (!isStoreUrl(b.platform, b.storeUrl)) ctx.addIssue({ code: 'custom', path: ['storeUrl'], message: STORE_HINT[b.platform] });
  });

const view = (r) => ({
  id: r.release_id.toString(),
  platform: r.platform,
  version: r.version,
  build: r.build_number,
  mandatory: r.is_mandatory,
  live: r.is_live,
  storeUrl: r.store_url,
  notes: r.release_notes ?? '',
  publishedAt: r.published_date,
  updatedAt: r.updated_date,
});

const columns = (b) => ({ platform: b.platform, version: b.version, build_number: b.build, is_mandatory: b.mandatory, is_live: b.live, store_url: b.storeUrl, release_notes: b.notes || null });

/** Saves, turning the unique index into a message the form can show. */
async function unique(save) {
  try {
    return await save();
  } catch (err) {
    if (err.code === 'P2002') throw conflict('RELEASE_EXISTS', 'This version and build is already in the list for this platform');
    throw err;
  }
}

async function find(req) {
  const row = await prisma.tbl_app_release.findUnique({ where: { release_id: parse(idParam, req.params.id) } });
  if (!row) throw notFound('RELEASE_NOT_FOUND', 'No such release');
  return row;
}

appReleasesAdminRouter.get('/app-releases', guard, async (req, res) => {
  const { platform, ...window } = parse(pageQuery.extend({ platform: z.enum(PLATFORMS).optional() }), req.query);
  const all = (await prisma.tbl_app_release.findMany()).map(view).sort((a, b) => compareVersions(b, a) || a.platform.localeCompare(b.platform));
  const { rows, meta } = pageOfList(platform ? all.filter((r) => r.platform === platform) : all, window);
  ok(res, {
    ...meta,
    items: rows,
    // What the app sees right now: the version it offers, and the oldest one that still opens.
    summary: PLATFORMS.map((p) => {
      const live = all.filter((r) => r.platform === p && r.live);
      return { platform: p, latest: newest(live), minimum: newest(live.filter((r) => r.mandatory)) };
    }),
  });
});

appReleasesAdminRouter.post('/app-releases', guard, async (req, res) => {
  const b = parse(releaseBody, req.body);
  const r = await unique(() => prisma.tbl_app_release.create({ data: { ...columns(b), published_date: b.live ? new Date() : null, created_by: req.admin.admin_id } }));
  await log(req, 'config.app_release_created', r, view(r));
  ok(res, view(r), 201);
});

/** Replaces the whole release; the form always sends every field. */
appReleasesAdminRouter.put('/app-releases/:id', guard, async (req, res) => {
  const before = await find(req);
  const b = parse(releaseBody, req.body);
  const published = b.live ? (before.is_live ? before.published_date : new Date()) : null;
  const r = await unique(() => prisma.tbl_app_release.update({ where: { release_id: before.release_id }, data: { ...columns(b), published_date: published, updated_by: req.admin.admin_id } }));
  await log(req, 'config.app_release_updated', r, { before: view(before), after: view(r) });
  ok(res, view(r));
});

appReleasesAdminRouter.delete('/app-releases/:id', guard, async (req, res) => {
  const r = await find(req);
  await prisma.tbl_app_release.delete({ where: { release_id: r.release_id } });
  await log(req, 'config.app_release_deleted', r, view(r));
  ok(res, { deleted: true });
});
