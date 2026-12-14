import { prisma } from '../../common/prisma.js';
import { badRequest, notFound } from '../../common/errors.js';
import { openText, randomToken, sealText, sha256 } from '../../common/crypto.js';
import { consume } from '../../common/rateLimit.js';
import { audit } from '../../common/audit.js';
import { logger } from '../../common/logger.js';
import { emailProvider } from '../../providers/index.js';
import { riskSubject } from '../auth/auth.service.js';
import { notify } from '../notifications/notifications.service.js';
import { inviteMail, plain } from './safetyMail.js';

/**
 * The person a member wants told when a date check-in is missed. They are not a member, so:
 * nothing but one invitation is sent until they say yes themselves, every email links to a page where they
 * can stop, an address that stopped is never emailed again, and members never learn why one was refused.
 */
const context = (userId) => `trusted-contact:${userId}`;
const NAME_MAX = 40;

const open = (row) => JSON.parse(openText(row.details_enc, context(row.user_id)));

export const memberName = async (userId) =>
  plain((await prisma.tbl_user_profile.findUnique({ where: { user_id: userId }, select: { display_name: true } }))?.display_name, NAME_MAX) || 'Someone you know';

/** What the member sees. "No" and "stop" both read as declined. */
export function contactView(row) {
  if (!row) return null;
  const { name, email } = open(row);
  return { name, email, status: row.status, invitedAt: row.invited_at, respondedAt: row.responded_at };
}

export const contactOf = (userId) => prisma.tbl_trusted_contact.findUnique({ where: { user_id: userId } });

/** Where to send this member's alerts: { name, email, token }, or null unless the contact said yes. */
export async function alertTarget(userId) {
  const row = await contactOf(userId);
  if (row?.status !== 'confirmed') return null;
  const { name, email, token } = open(row);
  return { name, email, token };
}

/** Saves the contact and emails the invitation. Changing only the name of someone who said yes sends nothing. */
export async function saveContact(user, input) {
  const name = plain(input.name, NAME_MAX);
  const email = input.email.trim().toLowerCase();
  if (!name) throw badRequest('CONTACT_NAME', 'Enter your contact’s name');
  if (email === user.email) throw badRequest('CONTACT_SELF', 'Choose someone else: this is your own email address');
  const hash = riskSubject(email);
  const current = await contactOf(user.user_id);
  if (current?.email_hash === hash && current.status === 'confirmed') {
    const details_enc = sealText(JSON.stringify({ ...open(current), name }), context(user.user_id));
    return contactView(await prisma.tbl_trusted_contact.update({ where: { user_id: user.user_id }, data: { details_enc } }));
  }
  await consume(`contact:invite:${user.user_id}`, 5, 86_400, 'CONTACT_LIMIT', 'You’ve changed your contact a few times today. Try again tomorrow.');
  const refused = () => badRequest('CONTACT_UNAVAILABLE', 'We can’t email that address. Choose someone else.');
  if (await prisma.tbl_contact_opt_out.findUnique({ where: { email_hash: hash } })) throw refused();
  // Across all members: nobody's inbox fills up because several accounts add the same address.
  await consume(`contact:to:${hash}`, 4, 7 * 86_400).catch(() => {
    throw refused();
  });

  const token = randomToken();
  const { subject, text, html } = inviteMail({ member: await memberName(user.user_id), contact: name, token });
  try {
    await emailProvider.send({ to: email, subject, text, html });
  } catch (err) {
    logger.error({ err }, 'safety contact invitation could not be sent');
    throw badRequest('CONTACT_EMAIL_FAILED', 'We couldn’t send the invitation. Check the address and try again.');
  }
  const data = {
    details_enc: sealText(JSON.stringify({ name, email, token }), context(user.user_id)),
    email_hash: hash,
    token_hash: sha256(token),
    status: 'pending',
    invited_at: new Date(),
    responded_at: null,
  };
  const row = await prisma.tbl_trusted_contact.upsert({ where: { user_id: user.user_id }, create: { user_id: user.user_id, ...data }, update: data });
  await audit({ actorType: 'user', actorId: user.user_id, action: 'safety.contact_invited', objectType: 'user', objectId: user.user_id });
  return contactView(row);
}

export async function removeContact(userId) {
  const r = await prisma.tbl_trusted_contact.deleteMany({ where: { user_id: userId } });
  if (!r.count) throw notFound();
  await audit({ actorType: 'user', actorId: userId, action: 'safety.contact_removed', objectType: 'user', objectId: userId });
}

// ─────────────────────────────────────────────── The contact's own page (no account, only the link)

export async function invitationFor(token) {
  const row = await prisma.tbl_trusted_contact.findUnique({ where: { token_hash: sha256(token) } });
  return row && { status: row.status, name: open(row).name, member: await memberName(row.user_id) };
}

/** yes = accept; no = not for this member; stop = never email this address again, whoever adds it. */
export async function answerInvitation(token, answer) {
  const row = await prisma.tbl_trusted_contact.findUnique({ where: { token_hash: sha256(token) } });
  if (!row) return null;
  const now = new Date();
  const status = answer === 'yes' ? 'confirmed' : 'declined';
  await prisma.$transaction(async (tx) => {
    if (answer === 'stop') {
      await tx.tbl_contact_opt_out.upsert({ where: { email_hash: row.email_hash }, create: { email_hash: row.email_hash }, update: {} });
      await tx.tbl_trusted_contact.updateMany({ where: { email_hash: row.email_hash }, data: { status: 'declined', responded_at: now } });
    } else {
      await tx.tbl_trusted_contact.update({ where: { user_id: row.user_id }, data: { status, responded_at: now } });
    }
    await audit({ actorType: 'system', action: `safety.contact_${status}`, objectType: 'user', objectId: row.user_id }, tx);
  });
  if (row.status !== status) {
    await notify(row.user_id, {
      category: 'safety',
      title: status === 'confirmed' ? 'Your safety contact said yes' : 'Your safety contact can’t help',
      body: status === 'confirmed' ? 'We’ll tell them if you miss a date check-in.' : 'Open the Safety Centre to choose someone else.',
      deepLink: 'zuneio://safety',
    });
  }
  return invitationFor(token);
}
