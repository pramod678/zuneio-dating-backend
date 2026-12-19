import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../../common/response.js';
import { idParam, parse } from '../../common/validate.js';
import { createCollection, deleteCollection, listCollections, renameCollection, setInCollection } from './collections.service.js';

/** /me/collections: the member's own lists of their matches. GET /matches?collectionId= shows one. */
export const collectionsRouter = Router();

const nameBody = z.object({ name: z.string().max(200) }).strict();

collectionsRouter.get('/', async (req, res) => ok(res, await listCollections(req.user.user_id)));

collectionsRouter.post('/', async (req, res) => {
  ok(res, await createCollection(req.user.user_id, parse(nameBody, req.body).name), 201);
});

collectionsRouter.put('/:id', async (req, res) => {
  ok(res, await renameCollection(req.user.user_id, parse(idParam, req.params.id), parse(nameBody, req.body).name));
});

collectionsRouter.delete('/:id', async (req, res) => {
  ok(res, await deleteCollection(req.user.user_id, parse(idParam, req.params.id)));
});

collectionsRouter.put('/:id/matches/:matchId', async (req, res) => {
  const { included } = parse(z.object({ included: z.boolean() }).strict(), req.body);
  ok(res, await setInCollection(req.user.user_id, parse(idParam, req.params.id), parse(idParam, req.params.matchId), included));
});
