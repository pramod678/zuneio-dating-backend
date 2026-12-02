/**
 * Sets a staff account's password from SEED_SUPERADMIN_EMAIL / SEED_SUPERADMIN_PASSWORD,
 * clears failed attempts and lockout, and signs out its existing sessions.
 * MFA enrolment is left unchanged. Usage: npm run admin:reset-password
 */
import { PrismaClient } from '@prisma/client';
import { audit } from '../src/common/audit.js';
import { hashPassword } from '../src/modules/admin/password.js';

const prisma = new PrismaClient();

async function main() {
  const email = process.env.SEED_SUPERADMIN_EMAIL?.toLowerCase();
  const password = process.env.SEED_SUPERADMIN_PASSWORD;
  if (!email || !password) throw new Error('Set SEED_SUPERADMIN_EMAIL and SEED_SUPERADMIN_PASSWORD in .env');
  if (password.length < 12) throw new Error('SEED_SUPERADMIN_PASSWORD must be at least 12 characters');

  const admin = await prisma.tbl_admin_user.findUnique({ where: { email } });
  if (!admin) throw new Error(`No staff account for ${email}. Run npm run db:seed to create it.`);

  await prisma.$transaction([
    prisma.tbl_admin_user.update({
      where: { admin_id: admin.admin_id },
      data: { password_hash: await hashPassword(password), failed_attempts: 0, locked_until: null, updated_date: new Date() },
    }),
    prisma.tbl_admin_session.updateMany({ where: { admin_id: admin.admin_id, revoked_at: null }, data: { revoked_at: new Date() } }),
  ]);
  await audit({ actorType: 'system', action: 'admin.password_reset_cli', objectType: 'admin_user', objectId: admin.admin_id });
  console.log(`Password updated for ${email}. Lockout cleared; existing sessions signed out.`);
}

main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
