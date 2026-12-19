import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { askForVouch, myVouches, removeVouch, showVouch } from './vouches.service.js';

/** Mounted on /me/vouches: what friends wrote about the member, and links to ask them with. */
export const vouchesRouter = Router();

vouchesRouter.get('/', async (req, res) => ok(res, await myVouches(req.user.user_id)));

vouchesRouter.post('/', async (req, res) => ok(res, await askForVouch(req.user), 201));

vouchesRouter.patch('/:id', async (req, res) => {
  const { shown } = parse(z.object({ shown: z.boolean() }).strict(), req.body);
  ok(res, await showVouch(req.user.user_id, parse(idParam, req.params.id), shown));
});

vouchesRouter.delete('/:id', async (req, res) => {
  await removeVouch(req.user.user_id, parse(idParam, req.params.id));
  ok(res, { deleted: true });
});
