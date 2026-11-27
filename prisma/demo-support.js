/**
 * DEV ONLY: shared by the demo scripts. Import it first: it stops the process in production
 * before any other module loads.
 */
import { parsePhoneNumberFromString } from 'libphonenumber-js';

if (process.env.NODE_ENV === 'production') {
  console.error('The demo tools are for development only.');
  process.exit(1);
}

/** Seeded demo members, and only they, use this email domain. */
export const DEMO_EMAIL_DOMAIN = '@example.test';

/** A member by phone number (as typed at sign-in), email or user ID, with what discovery needs. */
export async function findAccount(prisma, ref) {
  const value = String(ref ?? '').trim();
  const include = { profile: true, preference: true, location_cell: true };
  if (/^\d{1,9}$/.test(value)) return prisma.tbl_user_master.findUnique({ where: { user_id: BigInt(value) }, include });
  if (value.includes('@')) return prisma.tbl_user_master.findUnique({ where: { email: value.toLowerCase() }, include });
  const phone = parsePhoneNumberFromString(value, 'IN');
  return phone?.isValid() ? prisma.tbl_user_master.findUnique({ where: { phone_e164: phone.number }, include }) : null;
}
