import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { emailProvider } from '../../providers/index.js';
import { notify } from '../notifications/notifications.service.js';
import { mail, plain } from '../safety/safetyMail.js';

/** Signed in before, but never on this device. Unknown when the app didn't say which device it is. */
export async function isNewDevice(userId, deviceId) {
  if (!deviceId) return false;
  const [named, here] = await Promise.all([
    prisma.tbl_user_session.count({ where: { user_id: userId, device_id: { not: null } } }),
    prisma.tbl_user_session.count({ where: { user_id: userId, device_id: deviceId } }),
  ]);
  return named > 0 && here === 0;
}

/** Tells the owner, in the app and by email, so a sign-in that wasn't theirs doesn't go unnoticed. Never stops a sign-in. */
export async function announceNewDevice(user, device) {
  try {
    await notify(user.user_id, { category: 'account', title: 'New sign-in to your account', body: 'Your account was opened on a new device. If it wasn’t you, sign it out.', deepLink: 'zuneio://security' });
  } catch (err) {
    logger.error({ err }, 'new device notice failed');
  }
  if (!emailProvider || !user.email) return;
  const name = plain(device.deviceName, 60);
  emailProvider
    .send({
      to: user.email,
      ...mail('New sign-in to your Zuneio account', [
        `Your Zuneio account was just opened on a new device${name ? `: ${name}` : ''}.`,
        'If this was you, there is nothing to do.',
        'If it wasn’t you, open Zuneio, go to Settings → Security, and choose “Sign out all other devices”.',
      ]),
    })
    .catch((err) => logger.warn({ err: err.message }, 'new device email failed'));
}
