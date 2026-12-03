import express, { Router } from 'express';
import { badRequest } from '../../../common/errors.js';
import { ok } from '../../../common/response.js';
import { audit } from '../../../common/audit.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { createItem, deleteItem, listItems, listMasters, moveItem, removeItemImage, reorderItems, setItemImage, updateItem } from '../../masters/masters.service.js';

/**
 * Master data: every reference list (interests, prompts, profile option lists, icebreakers, report
 * reasons) through one set of routes. Each change is audit-logged with the values before and after.
 */
export const mastersRouter = Router();

mastersRouter.use('/masters', requirePermission('masters.manage'));

const trail = (req, action, key, id, metadata) =>
  audit({ actorType: 'admin', actorId: req.admin.admin_id, action: `master.${action}`, objectType: `master:${key}`, objectId: id, metadata, req });

mastersRouter.get('/masters', async (req, res) => {
  ok(res, await listMasters());
});

mastersRouter.get('/masters/:key', async (req, res) => {
  ok(res, await listItems(req.params.key, req.query));
});

mastersRouter.post('/masters/:key', async (req, res) => {
  const item = await createItem(req.params.key, req.body, req.admin.admin_id);
  await trail(req, 'created', req.params.key, item.id, { after: item.values });
  ok(res, item, 201);
});

mastersRouter.patch('/masters/:key/:id', async (req, res) => {
  const r = await updateItem(req.params.key, req.params.id, req.body, req.admin.admin_id);
  const action = r.before.active !== r.after.active && Object.keys(req.body ?? {}).length === 1 ? (r.after.active ? 'activated' : 'deactivated') : 'updated';
  await trail(req, action, req.params.key, r.id, { before: r.before, after: r.after });
  ok(res, { id: r.id, ...r.after });
});

mastersRouter.delete('/masters/:key/:id', async (req, res) => {
  const r = await deleteItem(req.params.key, req.params.id);
  await trail(req, 'deleted', req.params.key, r.id, { before: r.values });
  ok(res, { deleted: true });
});

/** Photo upload: the raw image is the request body (Content-Type image/jpeg, image/png or image/webp). */
mastersRouter.put('/masters/:key/:id/image', express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '5mb' }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw badRequest('MASTER_IMAGE_INVALID', 'Send a JPG, PNG or WebP image');
  const r = await setItemImage(req.params.key, req.params.id, req.body, req.admin.admin_id);
  await trail(req, 'image_set', req.params.key, r.id, { replaced: r.replaced });
  ok(res, r);
});

mastersRouter.delete('/masters/:key/:id/image', async (req, res) => {
  const r = await removeItemImage(req.params.key, req.params.id, req.admin.admin_id);
  if (r.removed) await trail(req, 'image_removed', req.params.key, r.id);
  ok(res, r);
});

mastersRouter.post('/masters/:key/:id/move', async (req, res) => {
  const r = await moveItem(req.params.key, req.params.id, req.body);
  await trail(req, 'reordered', req.params.key, r.id, { delta: req.body?.delta, order: r.order });
  ok(res, r);
});

mastersRouter.put('/masters/:key/order', async (req, res) => {
  const r = await reorderItems(req.params.key, req.body);
  await trail(req, 'reordered', req.params.key, null, { order: req.body.ids });
  ok(res, r);
});
