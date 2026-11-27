/**
 * Bootstrap and recovery only: makes an existing, active staff account a super administrator
 * without the in-console four-eyes approval (needed when fewer than two super administrators
 * exist). Requires server access, records a system audit entry and signs the account out.
 * Usage: npm run admin:grant-super-admin -- person@example.com "reason for the grant"
 */
import { PrismaClient } from '@prisma/client';
import { audit } from '../src/common/audit.js';

const prisma = new PrismaClient();

async function main() {
  const [email, reason] = process.argv.slice(2);
  if (!email || !reason || reason.trim().length < 10) {
    throw new Error('Usage: npm run admin:grant-super-admin -- <email> "<reason, at least 10 characters>"');
  }
  const admin = await prisma.tbl_admin_user.findUnique({ where: { email: email.toLowerCase() }, include: { role: true } });
  if (!admin || admin.is_deleted || admin.status !== 'active') throw new Error(`No active staff account for ${email}. Create it in the console first.`);
  if (admin.role.role_key === 'super_admin') throw new Error(`${email} is already a super administrator`);
  const role = await prisma.tbl_admin_role.findUnique({ where: { role_key: 'super_admin' } });

  await prisma.$transaction([
    prisma.tbl_admin_user.update({ where: { admin_id: admin.admin_id }, data: { role_id: role.role_id } }),
    prisma.tbl_admin_session.updateMany({ where: { admin_id: admin.admin_id, revoked_at: null }, data: { revoked_at: new Date() } }),
  ]);
  await audit({
    actorType: 'system',
    action: 'staff.super_admin_granted_cli',
    objectType: 'admin_user',
    objectId: admin.admin_id,
    reason: reason.trim(),
    metadata: { from: admin.role.role_key, operator: process.env.USER ?? null },
  });
  console.log(`${email} is now a super administrator (was ${admin.role.name}). Their sessions were signed out.`);
}

main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
