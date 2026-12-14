import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { ok } from '../../common/response.js';
import { getSettings } from '../../common/settings.js';
import { parse } from '../../common/validate.js';
import * as growth from './growth.service.js';

/** Member side of city launch and invites (FR-GRO-01/02), mounted under /growth. */
export const growthRouter = Router();

growthRouter.get('/status', async (req, res) => {
  ok(res, await growth.growthStatus(req.user.user_id));
});

growthRouter.get('/invite', async (req, res) => {
  ok(res, await growth.memberInvite(req.user));
});

async function redeem(req, res) {
  const s = await getSettings();
  const { code } = parse(z.object({ code: z.string().trim().min(4).max(s['growth.invite_code_max']) }), req.body);
  ok(res, await growth.redeemInvite(req.user, code, req));
}
growthRouter.post('/invites/redeem', redeem);

/** People still signing up can enter a friend's code; everyone else goes on to growthRouter and its checks. */
export const growthSignupRouter = Router();
growthSignupRouter.post('/invites/redeem', (req, res, next) => (req.user.account_status === 'onboarding' ? redeem(req, res) : next()));

/** Public: where Zuneio is open or taking waitlist sign-ups. No member counts are exposed. */
export async function publicCities(req, res) {
  const rows = await prisma.tbl_city_master.findMany({ where: { is_deleted: false }, orderBy: [{ status: 'asc' }, { name: 'asc' }] });
  ok(res, rows.map((c) => ({ cityId: c.city_id.toString(), name: c.name, state: c.state_name, status: c.status })));
}
