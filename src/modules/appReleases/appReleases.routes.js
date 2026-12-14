import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { ok } from '../../common/response.js';
import { parse } from '../../common/validate.js';
import { updateFor } from './appVersion.js';

/** Public, before sign-in: the app asks on launch whether its installed version has to or can update. */
export const appUpdateRouter = Router();

export const PLATFORMS = ['android', 'ios'];

const installedQuery = z.object({
  platform: z.enum(PLATFORMS),
  version: z.string().regex(/^\d{1,6}(\.\d{1,6}){0,3}$/, 'numbers and dots, e.g. 1.2.0'),
  build: z.coerce.number().int().min(0).default(0),
});

appUpdateRouter.get('/update', async (req, res) => {
  const { platform, ...installed } = parse(installedQuery, req.query);
  const rows = await prisma.tbl_app_release.findMany({ where: { platform, is_live: true } });
  const { status, latest } = updateFor(
    installed,
    rows.map((r) => ({ version: r.version, build: r.build_number, mandatory: r.is_mandatory, storeUrl: r.store_url, notes: r.release_notes })),
  );
  ok(res, { status, latest: latest && { version: latest.version, build: latest.build, storeUrl: latest.storeUrl, notes: latest.notes } });
});
