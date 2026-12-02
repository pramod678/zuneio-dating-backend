import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../common/prisma.js';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { getSettings } from '../../common/settings.js';
import * as account from './account.service.js';
import { consentCentre, OPTIONAL_PURPOSES, recordConsent } from './consents.service.js';

/**
 * Account, privacy and data rights (FR-ACC-01..04, 07), mounted under /me/account. Reachable for
 * suspended and banned members too: data rights never depend on account standing.
 */
export const accountRouter = Router();

const code = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code');
const channel = z.enum(['phone', 'email']);

async function accountView(user) {
  const [s, deletion] = await Promise.all([getSettings(), account.pendingDeletion(user.user_id)]);
  return {
    status: user.account_status,
    phone: account.maskIdentifier('phone', user.phone_e164),
    email: user.email,
    deletion: account.deletionView(deletion),
    deletionGraceDays: s['account.deletion_grace_days'],
    exportLinkDays: s['account.export_link_days'],
  };
}

accountRouter.get('/', async (req, res) => {
  ok(res, await accountView(req.user));
});

/** One-time code to the member's own phone or email, required before deleting the account. */
accountRouter.post('/reauth', async (req, res) => {
  ok(res, await account.sendReauthCode(req.user, req.ip));
});

accountRouter.post('/deactivate', async (req, res) => {
  await account.deactivate(req.user, req);
  ok(res, await accountView({ ...req.user, account_status: 'deactivated' }));
});

accountRouter.post('/reactivate', async (req, res) => {
  await account.reactivate(req.user, req);
  ok(res, await accountView({ ...req.user, account_status: 'active' }));
});

accountRouter.post('/deletion', async (req, res) => {
  const s = await getSettings();
  const b = parse(z.object({ code, reason: z.string().trim().max(s['account.deletion_reason_max']).optional() }).strict(), req.body);
  await account.requestDeletion(req.user, b, req);
  ok(res, await accountView({ ...req.user, account_status: 'deletion_pending' }), 201);
});

accountRouter.delete('/deletion', async (req, res) => {
  await account.cancelDeletion(req.user, req);
  ok(res, await accountView(await prisma.tbl_user_master.findUnique({ where: { user_id: req.user.user_id } })));
});

accountRouter.get('/exports', async (req, res) => {
  ok(res, await account.listExports(req.user.user_id));
});

accountRouter.post('/exports', async (req, res) => {
  ok(res, await account.requestExport(req.user, req), 202);
});

accountRouter.get('/exports/:id/download', async (req, res) => {
  ok(res, await account.exportDownloadUrl(req.user.user_id, parse(idParam, req.params.id), req));
});

accountRouter.get('/consents', async (req, res) => {
  ok(res, await consentCentre(req.user.user_id));
});

accountRouter.put('/consents', async (req, res) => {
  const b = parse(z.object({ purpose: z.enum(Object.keys(OPTIONAL_PURPOSES)), granted: z.boolean() }).strict(), req.body);
  await recordConsent(req.user.user_id, b.purpose, b.granted, { req });
  ok(res, await consentCentre(req.user.user_id));
});

/** Change or add a phone number or email: a code goes to the new one first (FR-ACC-01). */
accountRouter.post('/identifiers/code', async (req, res) => {
  const b = parse(z.object({ channel, identifier: z.string().min(3).max(254) }).strict(), req.body);
  ok(res, await account.sendIdentifierCode(req.user, b, req.ip));
});

accountRouter.post('/identifiers', async (req, res) => {
  const b = parse(z.object({ channel, identifier: z.string().min(3).max(254), code }).strict(), req.body);
  await account.changeIdentifier(req.user, b, req);
  ok(res, { changed: true });
});
