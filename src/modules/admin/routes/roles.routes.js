import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { pageQuery, paginate, parse } from '../../../common/validate.js';
import { badRequest, conflict, forbidden, notFound } from '../../../common/errors.js';
import { audit } from '../../../common/audit.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { BUILT_IN_ROLES, isPrivilegedRole, LOCKED_ROLE, PERMISSION_GROUPS, PERMISSIONS, ROLES, SENSITIVE_PERMISSIONS } from '../permissions.js';

/**
 * Roles and permissions (SRS §2): a role is a named bundle of permissions; staff hold one role.
 * Permission changes apply on each person's next request (sessions load permissions per request).
 *
 * Guard rails:
 * - super_admin is locked: it always holds every permission and cannot be renamed or switched off.
 * - Nobody can take staff management (admin.manage) away from their own role.
 * - A sensitive permission (staff management, break-glass chat access) cannot be added to a role
 *   people already hold: that would hand it to them without the second approval a role change
 *   needs. Create or use a role nobody holds yet, then move people through an approved role change.
 * - A role still held by anyone cannot be switched off or deleted; built-in roles can't be deleted.
 */
export const rolesRouter = Router();
const guard = requirePermission('admin.manage');

const KEY = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_]{2,40}$/, 'Use 3–41 lowercase letters, digits or underscores, starting with a letter');
const permissionList = z
  .array(z.enum(Object.keys(PERMISSIONS)))
  .max(Object.keys(PERMISSIONS).length)
  .transform((l) => [...new Set(l)]);
const reason = z.string().trim().min(5).max(500);
const describe = { name: z.string().trim().min(2).max(80), description: z.string().trim().max(300).nullable().optional() };

const heldBy = (roleId) => ({ role_id: roleId, is_deleted: false });
const sortKeys = (keys) => Object.keys(PERMISSIONS).filter((k) => keys.includes(k));

async function staffCounts(roleIds) {
  const rows = await prisma.tbl_admin_user.groupBy({ by: ['role_id', 'status'], where: { role_id: { in: roleIds }, is_deleted: false }, _count: { _all: true } });
  const out = new Map();
  for (const r of rows) {
    const c = out.get(r.role_id) ?? { active: 0, total: 0 };
    c.total += r._count._all;
    if (r.status === 'active') c.active += r._count._all;
    out.set(r.role_id, c);
  }
  return out;
}

function roleView(r, counts) {
  const permissions = sortKeys(r.permissions.map((p) => p.permission_key));
  const c = counts.get(r.role_id) ?? { active: 0, total: 0 };
  const builtIn = BUILT_IN_ROLES.has(r.role_key);
  const defaults = builtIn ? sortKeys(ROLES[r.role_key].permissions) : null;
  return {
    roleId: r.role_id.toString(),
    key: r.role_key,
    name: r.name,
    description: r.description,
    active: r.is_activated !== false,
    builtIn,
    locked: r.role_key === LOCKED_ROLE,
    privileged: isPrivilegedRole(r.role_key, permissions),
    permissions,
    // Built-in roles: whether staff changed the permissions away from the shipped defaults.
    customised: builtIn ? defaults.length !== permissions.length || defaults.some((p) => !permissions.includes(p)) : null,
    staff: c,
    createdAt: r.created_date,
    updatedAt: r.updated_date,
  };
}

async function loadRole(key) {
  const role = await prisma.tbl_admin_role.findUnique({ where: { role_key: parse(KEY, key) }, include: { permissions: true } });
  if (!role) throw notFound('ROLE_NOT_FOUND', 'No such role');
  return role;
}

const assertUnlocked = (role) => {
  if (role.role_key === LOCKED_ROLE) throw forbidden('ROLE_LOCKED', 'The super administrator role always holds every permission and cannot be changed');
};

/** Replaces a role's permissions inside a transaction. */
async function setPermissions(tx, roleId, keys) {
  await tx.tbl_admin_role_permission.deleteMany({ where: { role_id: roleId, permission_key: { notIn: keys } } });
  await tx.tbl_admin_role_permission.createMany({ data: keys.map((permission_key) => ({ role_id: roleId, permission_key })), skipDuplicates: true });
}

/**
 * Checks a permission change against the guard rails; returns what was added and removed.
 * `me` is the acting administrator.
 */
async function checkPermissionChange(role, next, me) {
  const current = role.permissions.map((p) => p.permission_key);
  const added = next.filter((p) => !current.includes(p));
  const removed = current.filter((p) => !next.includes(p));
  if (role.role_id === me.role_id && removed.includes('admin.manage')) {
    throw forbidden('ROLE_SELF_LOCKOUT', 'You cannot remove staff management from your own role');
  }
  const sensitive = added.filter((p) => SENSITIVE_PERMISSIONS.includes(p));
  if (sensitive.length && (await prisma.tbl_admin_user.count({ where: heldBy(role.role_id) }))) {
    throw conflict(
      'ROLE_SENSITIVE_HELD',
      `${sensitive.map((p) => PERMISSIONS[p]).join('; ')}: this can only be added to a role nobody holds yet. Give it to a new role, then move people to it through an approved role change.`,
    );
  }
  return { added, removed };
}

/** The permission catalogue, grouped, for the editor. */
rolesRouter.get('/roles/catalogue', guard, (req, res) => {
  ok(res, {
    groups: PERMISSION_GROUPS.map((g) => ({
      key: g.key,
      label: g.label,
      permissions: g.permissions.map((key) => ({ key, description: PERMISSIONS[key], sensitive: SENSITIVE_PERMISSIONS.includes(key) })),
    })),
    total: Object.keys(PERMISSIONS).length,
  });
});

rolesRouter.get('/roles', guard, async (req, res) => {
  const { skip, limit, q, status, permission } = parse(
    pageQuery.extend({
      q: z.string().trim().max(80).optional(),
      status: z.enum(['active', 'inactive', 'all']).default('all'),
      permission: z.enum(Object.keys(PERMISSIONS)).optional(),
    }),
    req.query,
  );
  const where = {
    ...(q && { OR: [{ name: { contains: q, mode: 'insensitive' } }, { role_key: { contains: q.toLowerCase() } }, { description: { contains: q, mode: 'insensitive' } }] }),
    ...(status === 'active' && { is_activated: { not: false } }),
    ...(status === 'inactive' && { is_activated: false }),
    ...(permission && { permissions: { some: { permission_key: permission } } }),
  };
  const { rows, meta } = await paginate(prisma.tbl_admin_role, { where, include: { permissions: true }, orderBy: { role_id: 'asc' }, skip, limit });
  const counts = await staffCounts(rows.map((r) => r.role_id));
  ok(res, { ...meta, items: rows.map((r) => roleView(r, counts)) });
});

/** Every active role against every permission: the access matrix. Roles are few; capped at 100. */
rolesRouter.get('/roles/matrix', guard, async (req, res) => {
  const roles = await prisma.tbl_admin_role.findMany({ where: { is_activated: { not: false } }, include: { permissions: true }, orderBy: { role_id: 'asc' }, take: 100 });
  const counts = await staffCounts(roles.map((r) => r.role_id));
  ok(res, { roles: roles.map((r) => roleView(r, counts)) });
});

rolesRouter.get('/roles/:key', guard, async (req, res) => {
  const role = await loadRole(req.params.key);
  const view = roleView(role, await staffCounts([role.role_id]));
  const editor = role.updated_by ? await prisma.tbl_admin_user.findUnique({ where: { admin_id: role.updated_by }, select: { full_name: true } }) : null;
  ok(res, { ...view, updatedBy: editor?.full_name ?? null, isMyRole: role.role_id === req.admin.role_id, defaults: view.builtIn ? sortKeys(ROLES[role.role_key].permissions) : null });
});

/** People holding a role, paged. */
rolesRouter.get('/roles/:key/staff', guard, async (req, res) => {
  const role = await loadRole(req.params.key);
  const { skip, limit } = parse(pageQuery, req.query);
  const { rows, meta } = await paginate(prisma.tbl_admin_user, {
    where: heldBy(role.role_id),
    select: { admin_id: true, full_name: true, email: true, status: true, last_login_at: true },
    orderBy: { admin_id: 'asc' },
    skip,
    limit,
  });
  ok(res, {
    ...meta,
    items: rows.map((a) => ({ adminId: a.admin_id.toString(), fullName: a.full_name, email: a.email, status: a.status, lastLoginAt: a.last_login_at, isMe: a.admin_id === req.admin.admin_id })),
  });
});

rolesRouter.post('/roles', guard, async (req, res) => {
  const b = parse(z.object({ key: KEY, ...describe, permissions: permissionList, reason }).strict(), req.body);
  if (!b.permissions.length) throw badRequest('ROLE_EMPTY', 'Choose at least one permission');
  if (await prisma.tbl_admin_role.findUnique({ where: { role_key: b.key } })) throw conflict('ROLE_KEY_EXISTS', 'A role with this key already exists');
  const role = await prisma.$transaction(async (tx) => {
    const r = await tx.tbl_admin_role.create({ data: { role_key: b.key, name: b.name, description: b.description || null, updated_by: req.admin.admin_id } });
    await setPermissions(tx, r.role_id, b.permissions);
    await audit(
      { actorType: 'admin', actorId: req.admin.admin_id, action: 'role.created', objectType: 'admin_role', objectId: r.role_id, reason: b.reason, metadata: { key: b.key, name: b.name, permissions: b.permissions }, req },
      tx,
    );
    return tx.tbl_admin_role.findUnique({ where: { role_id: r.role_id }, include: { permissions: true } });
  });
  ok(res, roleView(role, new Map()), 201);
});

/** Rename, describe, or change a role's permissions. */
rolesRouter.patch('/roles/:key', guard, async (req, res) => {
  const role = await loadRole(req.params.key);
  assertUnlocked(role);
  const b = parse(
    z.object({ name: describe.name.optional(), description: describe.description, permissions: permissionList.optional(), reason }).strict(),
    req.body,
  );
  if (b.permissions && !b.permissions.length) throw badRequest('ROLE_EMPTY', 'A role needs at least one permission; switch it off instead');
  const change = b.permissions ? await checkPermissionChange(role, b.permissions, req.admin) : { added: [], removed: [] };
  const renamed = b.name !== undefined && b.name !== role.name;
  const redescribed = b.description !== undefined && (b.description || null) !== role.description;
  if (!renamed && !redescribed && !change.added.length && !change.removed.length) throw badRequest('ROLE_UNCHANGED', 'Nothing to change');

  const updated = await prisma.$transaction(async (tx) => {
    await tx.tbl_admin_role.update({
      where: { role_id: role.role_id },
      data: { ...(renamed && { name: b.name }), ...(redescribed && { description: b.description || null }), updated_by: req.admin.admin_id },
    });
    if (b.permissions) await setPermissions(tx, role.role_id, b.permissions);
    await audit(
      {
        actorType: 'admin',
        actorId: req.admin.admin_id,
        action: change.added.length || change.removed.length ? 'role.permissions_changed' : 'role.updated',
        objectType: 'admin_role',
        objectId: role.role_id,
        reason: b.reason,
        metadata: { key: role.role_key, added: change.added, removed: change.removed, ...(renamed && { name: { from: role.name, to: b.name } }), ...(redescribed && { description: true }) },
        req,
      },
      tx,
    );
    return tx.tbl_admin_role.findUnique({ where: { role_id: role.role_id }, include: { permissions: true } });
  });
  ok(res, roleView(updated, await staffCounts([role.role_id])));
});

/** Built-in roles: back to the permissions the product ships with. */
rolesRouter.post('/roles/:key/reset', guard, async (req, res) => {
  const role = await loadRole(req.params.key);
  assertUnlocked(role);
  if (!BUILT_IN_ROLES.has(role.role_key)) throw badRequest('ROLE_NOT_BUILT_IN', 'Only built-in roles have defaults');
  const { reason: why } = parse(z.object({ reason }), req.body);
  const defaults = ROLES[role.role_key].permissions;
  const change = await checkPermissionChange(role, defaults, req.admin);
  await prisma.$transaction(async (tx) => {
    await tx.tbl_admin_role.update({ where: { role_id: role.role_id }, data: { name: ROLES[role.role_key].name, updated_by: null } });
    await setPermissions(tx, role.role_id, defaults);
    await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'role.reset', objectType: 'admin_role', objectId: role.role_id, reason: why, metadata: { key: role.role_key, ...change }, req }, tx);
  });
  ok(res, roleView(await loadRole(role.role_key), await staffCounts([role.role_id])));
});

/** Switching a role off removes every permission from whoever holds it, so only an unused role can be switched off. */
const setActive = (activate) => async (req, res) => {
  const role = await loadRole(req.params.key);
  assertUnlocked(role);
  const { reason: why } = parse(z.object({ reason }), req.body);
  if (activate === (role.is_activated !== false)) return ok(res, roleView(role, await staffCounts([role.role_id])));
  if (!activate) {
    const holders = await prisma.tbl_admin_user.count({ where: heldBy(role.role_id) });
    if (holders) throw conflict('ROLE_IN_USE', `${holders} staff account${holders === 1 ? '' : 's'} still hold this role. Move them to another role first.`);
    const pending = await prisma.tbl_admin_role_change_request.count({ where: { to_role_id: role.role_id, status: 'pending_approval' } });
    if (pending) throw conflict('ROLE_CHANGE_PENDING', 'A role change to this role is waiting for approval. Decide it first.');
  }
  await prisma.$transaction(async (tx) => {
    await tx.tbl_admin_role.update({ where: { role_id: role.role_id }, data: { is_activated: activate, updated_by: req.admin.admin_id } });
    await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: activate ? 'role.activated' : 'role.deactivated', objectType: 'admin_role', objectId: role.role_id, reason: why, metadata: { key: role.role_key }, req }, tx);
  });
  ok(res, roleView(await loadRole(role.role_key), await staffCounts([role.role_id])));
};
rolesRouter.post('/roles/:key/activate', guard, setActive(true));
rolesRouter.post('/roles/:key/deactivate', guard, setActive(false));

/** Deletes a custom role nobody holds or has ever held (former staff keep their role for the record). */
rolesRouter.delete('/roles/:key', guard, async (req, res) => {
  const role = await loadRole(req.params.key);
  if (BUILT_IN_ROLES.has(role.role_key)) throw forbidden('ROLE_BUILT_IN', 'Built-in roles cannot be deleted; switch it off instead');
  const { reason: why } = parse(z.object({ reason }), req.body ?? {});
  if (await prisma.tbl_admin_user.count({ where: { role_id: role.role_id } })) {
    throw conflict('ROLE_IN_USE', 'Staff accounts, current or former, hold this role. Switch it off instead.');
  }
  if (await prisma.tbl_admin_role_change_request.count({ where: { OR: [{ to_role_id: role.role_id }, { from_role_id: role.role_id }] } })) {
    throw conflict('ROLE_IN_HISTORY', 'Role-change records refer to this role. Switch it off instead.');
  }
  await prisma.$transaction(async (tx) => {
    await tx.tbl_admin_role.delete({ where: { role_id: role.role_id } });
    await audit(
      { actorType: 'admin', actorId: req.admin.admin_id, action: 'role.deleted', objectType: 'admin_role', objectId: role.role_id, reason: why, metadata: { key: role.role_key, name: role.name, permissions: role.permissions.map((p) => p.permission_key) }, req },
      tx,
    );
  });
  ok(res, { deleted: true });
});
