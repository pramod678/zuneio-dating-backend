import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { idParam, pageQuery, paginate, parse } from '../../../common/validate.js';
import { badRequest, conflict, forbidden, notFound } from '../../../common/errors.js';
import { randomToken } from '../../../common/crypto.js';
import { audit } from '../../../common/audit.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { isPrivilegedRole, PERMISSIONS } from '../permissions.js';
import { hashPassword } from '../password.js';

/**
 * Staff management (SRS §4). Least privilege by construction: new accounts get a standard
 * role and a one-time password they must replace; any role change, including every route to
 * a privileged role, needs approval by a second administrator ("four-eyes").
 */
export const staffRouter = Router();
const guard = requirePermission('admin.manage');

/** Privileged roles (super_admin, administrator, or any role holding a sensitive permission) are reached only through an approved role change. */
const privileged = (role) => isPrivilegedRole(role.role_key, role.permissions.map((p) => p.permission_key));
const reasonBody = z.object({ reason: z.string().trim().min(5).max(500) });

const activeSessions = () => ({ where: { revoked_at: null, expires_at: { gt: new Date() } } });

function staffView(a, me) {
  return {
    adminId: a.admin_id.toString(),
    email: a.email,
    fullName: a.full_name,
    role: { key: a.role.role_key, name: a.role.name },
    status: a.status,
    mfaEnrolled: a.mfa_enabled,
    mustChangePassword: a.must_change_password,
    locked: Boolean(a.locked_until && a.locked_until > new Date()),
    activeSessions: a._count?.sessions ?? 0,
    lastLoginAt: a.last_login_at,
    createdAt: a.created_date,
    isMe: a.admin_id === me,
  };
}

const staffInclude = () => ({ role: true, _count: { select: { sessions: activeSessions() } } });

/** Loads another staff account; acting on your own account here is refused. */
async function loadTarget(req) {
  const id = parse(idParam, req.params.id);
  if (id === req.admin.admin_id) throw badRequest('STAFF_SELF_ACTION', 'Use your own account settings for this');
  const target = await prisma.tbl_admin_user.findFirst({ where: { admin_id: id, is_deleted: false }, include: { role: true } });
  if (!target) throw notFound();
  return target;
}

async function assertNotLastSuperAdmin(target) {
  if (target.role.role_key !== 'super_admin' || target.status !== 'active') return;
  const remaining = await prisma.tbl_admin_user.count({
    where: { status: 'active', is_deleted: false, role: { role_key: 'super_admin' }, admin_id: { not: target.admin_id } },
  });
  if (!remaining) throw conflict('STAFF_LAST_SUPER_ADMIN', 'This is the last active super administrator');
}

const temporaryPassword = () => `${randomToken(9)}-${randomToken(6)}`;
const revokeSessions = (adminId) =>
  prisma.tbl_admin_session.updateMany({ where: { admin_id: adminId, revoked_at: null }, data: { revoked_at: new Date() } });

staffRouter.get('/staff', guard, async (req, res) => {
  // adminId narrows to one person (the staff detail page).
  const { skip, limit, adminId } = parse(pageQuery.extend({ adminId: idParam.optional() }), req.query);
  const { rows, meta } = await paginate(prisma.tbl_admin_user, {
    where: { is_deleted: false, ...(adminId && { admin_id: adminId }) },
    include: staffInclude(),
    orderBy: { admin_id: 'asc' },
    skip,
    limit,
  });
  ok(res, { ...meta, items: rows.map((a) => staffView(a, req.admin.admin_id)) });
});

staffRouter.get('/staff/roles', guard, async (req, res) => {
  const roles = await prisma.tbl_admin_role.findMany({ where: { is_activated: true }, include: { permissions: true }, orderBy: { role_id: 'asc' } });
  ok(res, {
    items: roles.map((r) => ({
      key: r.role_key,
      name: r.name,
      description: r.description,
      privileged: privileged(r),
      permissions: r.permissions.map((p) => ({ key: p.permission_key, description: PERMISSIONS[p.permission_key] ?? p.permission_key })),
    })),
  });
});

staffRouter.post('/staff', guard, async (req, res) => {
  const b = parse(
    z.object({ email: z.string().trim().toLowerCase().email().max(254), fullName: z.string().trim().min(2).max(120), roleKey: z.string().max(64) }),
    req.body,
  );
  const role = await prisma.tbl_admin_role.findFirst({ where: { role_key: b.roleKey, is_activated: true }, include: { permissions: true } });
  if (!role) throw badRequest('VALIDATION_FAILED', 'Choose a role');
  if (privileged(role)) {
    throw badRequest('STAFF_ROLE_NEEDS_APPROVAL', 'Create the account with a standard role, then request a role change for a second administrator to approve');
  }
  if (await prisma.tbl_admin_user.findUnique({ where: { email: b.email } })) throw conflict('STAFF_EMAIL_EXISTS', 'A staff account with this email already exists');

  const password = temporaryPassword();
  const created = await prisma.$transaction(async (tx) => {
    const a = await tx.tbl_admin_user.create({
      data: {
        email: b.email,
        full_name: b.fullName,
        password_hash: await hashPassword(password),
        role_id: role.role_id,
        must_change_password: true,
        created_by: req.admin.admin_id,
      },
      include: staffInclude(),
    });
    await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'staff.created', objectType: 'admin_user', objectId: a.admin_id, metadata: { role: role.role_key }, req }, tx);
    return a;
  });
  // The one-time password is returned once, never stored in clear or logged.
  ok(res, { staff: staffView(created, req.admin.admin_id), temporaryPassword: password }, 201);
});

/** Corrects a colleague's name or sign-in email. The role changes only through an approved role change. */
staffRouter.patch('/staff/:id', guard, async (req, res) => {
  const b = parse(
    reasonBody.extend({
      fullName: z.string().trim().min(2).max(120).optional(),
      email: z.string().trim().toLowerCase().email().max(254).optional(),
    }),
    req.body,
  );
  const target = await loadTarget(req);
  const data = {};
  if (b.fullName !== undefined && b.fullName !== target.full_name) data.full_name = b.fullName;
  if (b.email !== undefined && b.email !== target.email) {
    if (await prisma.tbl_admin_user.findUnique({ where: { email: b.email } })) throw conflict('STAFF_EMAIL_EXISTS', 'A staff account with this email already exists');
    data.email = b.email;
  }
  if (!Object.keys(data).length) throw badRequest('STAFF_UNCHANGED', 'Nothing was changed');

  const updated = await prisma.$transaction(async (tx) => {
    const a = await tx.tbl_admin_user.update({ where: { admin_id: target.admin_id }, data: { ...data, updated_by: req.admin.admin_id }, include: staffInclude() });
    // Field names only: the old and new values are personal data.
    await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'staff.updated', objectType: 'admin_user', objectId: target.admin_id, reason: b.reason, metadata: { fields: Object.keys(data) }, req }, tx);
    return a;
  });
  ok(res, { staff: staffView(updated, req.admin.admin_id) });
});

staffRouter.post('/staff/:id/deactivate', guard, async (req, res) => {
  const { reason } = parse(reasonBody, req.body);
  const target = await loadTarget(req);
  if (target.status !== 'active') throw conflict('STAFF_ALREADY_DISABLED', 'This account is already deactivated');
  await assertNotLastSuperAdmin(target);
  await prisma.$transaction([
    prisma.tbl_admin_user.update({ where: { admin_id: target.admin_id }, data: { status: 'disabled', updated_by: req.admin.admin_id } }),
    prisma.tbl_admin_session.updateMany({ where: { admin_id: target.admin_id, revoked_at: null }, data: { revoked_at: new Date() } }),
  ]);
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'staff.deactivated', objectType: 'admin_user', objectId: target.admin_id, reason, req });
  ok(res, { status: 'disabled' });
});

staffRouter.post('/staff/:id/reactivate', guard, async (req, res) => {
  const { reason } = parse(reasonBody, req.body);
  const target = await loadTarget(req);
  if (target.status === 'active') throw conflict('STAFF_ALREADY_ACTIVE', 'This account is already active');
  // A returning account proves possession again: new one-time password and fresh MFA enrolment.
  const password = temporaryPassword();
  await prisma.tbl_admin_user.update({
    where: { admin_id: target.admin_id },
    data: {
      status: 'active',
      password_hash: await hashPassword(password),
      must_change_password: true,
      mfa_enabled: false,
      mfa_secret_enc: null,
      failed_attempts: 0,
      locked_until: null,
      updated_by: req.admin.admin_id,
    },
  });
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'staff.reactivated', objectType: 'admin_user', objectId: target.admin_id, reason, req });
  ok(res, { status: 'active', temporaryPassword: password });
});

staffRouter.post('/staff/:id/reset-password', guard, async (req, res) => {
  const { reason } = parse(reasonBody, req.body);
  const target = await loadTarget(req);
  const password = temporaryPassword();
  await prisma.$transaction([
    prisma.tbl_admin_user.update({
      where: { admin_id: target.admin_id },
      data: { password_hash: await hashPassword(password), must_change_password: true, failed_attempts: 0, locked_until: null, updated_by: req.admin.admin_id },
    }),
    revokeSessions(target.admin_id),
  ]);
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'staff.password_reset', objectType: 'admin_user', objectId: target.admin_id, reason, req });
  ok(res, { temporaryPassword: password });
});

staffRouter.post('/staff/:id/reset-mfa', guard, async (req, res) => {
  const { reason } = parse(reasonBody, req.body);
  const target = await loadTarget(req);
  await prisma.$transaction([
    prisma.tbl_admin_user.update({ where: { admin_id: target.admin_id }, data: { mfa_enabled: false, mfa_secret_enc: null, updated_by: req.admin.admin_id } }),
    revokeSessions(target.admin_id),
  ]);
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'staff.mfa_reset', objectType: 'admin_user', objectId: target.admin_id, reason, req });
  ok(res, { mfaEnrolled: false });
});

staffRouter.post('/staff/:id/revoke-sessions', guard, async (req, res) => {
  const { reason } = parse(reasonBody, req.body);
  const target = await loadTarget(req);
  const r = await revokeSessions(target.admin_id);
  await audit({ actorType: 'admin', actorId: req.admin.admin_id, action: 'staff.sessions_revoked', objectType: 'admin_user', objectId: target.admin_id, reason, metadata: { count: r.count }, req });
  ok(res, { revoked: r.count });
});

// ───────────────────────────────────────────── Role changes (four-eyes)

function roleChangeView(r, adminsById, rolesById, me) {
  const name = (id) => (id ? (adminsById.get(id)?.full_name ?? 'Unknown') : null);
  return {
    requestId: r.request_id.toString(),
    status: r.status,
    reason: r.reason,
    staff: { adminId: r.admin_id.toString(), fullName: name(r.admin_id), email: adminsById.get(r.admin_id)?.email ?? null },
    fromRole: rolesById.get(r.from_role_id)?.name ?? null,
    toRole: rolesById.get(r.to_role_id)?.name ?? null,
    toRoleKey: rolesById.get(r.to_role_id)?.role_key ?? null,
    requestedBy: { adminId: r.requested_by.toString(), fullName: name(r.requested_by) },
    decidedBy: r.decided_by ? { adminId: r.decided_by.toString(), fullName: name(r.decided_by) } : null,
    decidedAt: r.decided_at,
    createdAt: r.created_date,
    requestedByMe: r.requested_by === me,
    canApprove: r.status === 'pending_approval' && r.requested_by !== me && r.admin_id !== me,
  };
}

async function roleChangeViews(rows, me) {
  const adminIds = [...new Set(rows.flatMap((r) => [r.admin_id, r.requested_by, r.decided_by].filter(Boolean)))];
  const [admins, roles] = await Promise.all([
    prisma.tbl_admin_user.findMany({ where: { admin_id: { in: adminIds } }, select: { admin_id: true, full_name: true, email: true } }),
    prisma.tbl_admin_role.findMany(),
  ]);
  const adminsById = new Map(admins.map((a) => [a.admin_id, a]));
  const rolesById = new Map(roles.map((r) => [r.role_id, r]));
  return rows.map((r) => roleChangeView(r, adminsById, rolesById, me));
}

staffRouter.post('/staff/:id/role-change', guard, async (req, res) => {
  const b = parse(reasonBody.extend({ roleKey: z.string().max(64) }), req.body);
  const target = await loadTarget(req);
  const role = await prisma.tbl_admin_role.findFirst({ where: { role_key: b.roleKey, is_activated: true } });
  if (!role) throw badRequest('VALIDATION_FAILED', 'Choose a role');
  if (role.role_id === target.role_id) throw badRequest('STAFF_ROLE_UNCHANGED', 'This person already has that role');
  if (target.role.role_key === 'super_admin') await assertNotLastSuperAdmin(target);
  if (await prisma.tbl_admin_role_change_request.findFirst({ where: { admin_id: target.admin_id, status: 'pending_approval' } })) {
    throw conflict('STAFF_ROLE_CHANGE_PENDING', 'A role change for this person is already waiting for approval');
  }
  const request = await prisma.tbl_admin_role_change_request.create({
    data: { admin_id: target.admin_id, from_role_id: target.role_id, to_role_id: role.role_id, reason: b.reason, requested_by: req.admin.admin_id },
  });
  await audit({
    actorType: 'admin',
    actorId: req.admin.admin_id,
    action: 'staff.role_change_requested',
    objectType: 'admin_user',
    objectId: target.admin_id,
    reason: b.reason,
    metadata: { requestId: request.request_id.toString(), from: target.role.role_key, to: role.role_key },
    req,
  });
  ok(res, (await roleChangeViews([request], req.admin.admin_id))[0], 201);
});

staffRouter.get('/staff/role-changes', guard, async (req, res) => {
  const { status, skip, limit, adminId } = parse(
    pageQuery.extend({ status: z.enum(['pending_approval', 'approved', 'rejected']).default('pending_approval'), adminId: idParam.optional() }),
    req.query,
  );
  const { rows, meta } = await paginate(prisma.tbl_admin_role_change_request, { where: { status, ...(adminId && { admin_id: adminId }) }, orderBy: { request_id: status === 'pending_approval' ? 'asc' : 'desc' }, skip, limit });
  ok(res, { ...meta, items: await roleChangeViews(rows, req.admin.admin_id) });
});

/** Approval needs someone other than the requester and the person concerned; anyone may reject, including the requester (withdraw). */
staffRouter.post('/staff/role-changes/:id/decision', guard, async (req, res) => {
  const id = parse(idParam, req.params.id);
  const { approve, notes } = parse(z.object({ approve: z.boolean(), notes: z.string().trim().max(500).optional() }), req.body);
  const request = await prisma.tbl_admin_role_change_request.findUnique({ where: { request_id: id } });
  if (!request) throw notFound();
  if (request.status !== 'pending_approval') throw conflict('STAFF_ROLE_CHANGE_DECIDED', 'This request has already been decided');
  if (approve && (request.requested_by === req.admin.admin_id || request.admin_id === req.admin.admin_id)) {
    throw forbidden('STAFF_FOUR_EYES', 'Another administrator must approve this role change');
  }

  await prisma.$transaction(async (tx) => {
    const target = await tx.tbl_admin_user.findUnique({ where: { admin_id: request.admin_id }, include: { role: true } });
    if (approve && target.role_id !== request.from_role_id) throw conflict('STAFF_ROLE_CHANGED', 'This person\'s role changed after the request was made');
    if (approve && target.role.role_key === 'super_admin') await assertNotLastSuperAdmin(target);
    const updated = await tx.tbl_admin_role_change_request.updateMany({
      where: { request_id: id, status: 'pending_approval' },
      data: { status: approve ? 'approved' : 'rejected', decided_by: req.admin.admin_id, decided_at: new Date() },
    });
    if (!updated.count) throw conflict('STAFF_ROLE_CHANGE_DECIDED', 'This request has already been decided');
    if (approve) {
      await tx.tbl_admin_user.update({ where: { admin_id: request.admin_id }, data: { role_id: request.to_role_id, updated_by: req.admin.admin_id } });
      // New permissions apply after a fresh, MFA-verified sign-in.
      await tx.tbl_admin_session.updateMany({ where: { admin_id: request.admin_id, revoked_at: null }, data: { revoked_at: new Date() } });
    }
    await audit(
      {
        actorType: 'admin',
        actorId: req.admin.admin_id,
        action: approve ? 'staff.role_change_approved' : 'staff.role_change_rejected',
        objectType: 'admin_user',
        objectId: request.admin_id,
        reason: notes ?? null,
        metadata: { requestId: id.toString(), toRoleId: request.to_role_id.toString() },
        req,
      },
      tx,
    );
  });
  const fresh = await prisma.tbl_admin_role_change_request.findUnique({ where: { request_id: id } });
  ok(res, (await roleChangeViews([fresh], req.admin.admin_id))[0]);
});
