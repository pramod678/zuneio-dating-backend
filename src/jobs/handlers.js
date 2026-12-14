import { matchOwnerPhotos, mediaSweep, processMedia } from '../modules/media/media.processor.js';
import { deliverPush } from '../modules/notifications/notifications.service.js';
import { buildExport, sweepAccounts } from '../modules/account/account.service.js';
import { growthSweep, notifyCityOpened } from '../modules/growth/growth.service.js';
import { autoCheckVerification, verificationSweep } from '../modules/verification/verification.service.js';
import { reconcileSubscriptions } from '../modules/billing/billing.service.js';
import { ifMigrated } from '../common/ifMigrated.js';
import { datesSweep } from '../modules/chat/chat.dates.js';
import { checkinSweep } from '../modules/safety/dateCheckin.service.js';
import { payInvites } from '../modules/growth/inviteRewards.js';
import { travelSweep } from '../modules/travel/travel.service.js';
import { campaignSweep, runCampaign } from '../modules/notifications/campaigns.service.js';

/** Job name → handler. Handlers must be idempotent: jobs can be retried. */
export const handlers = {
  'media.process': ({ mediaId }) => processMedia(BigInt(mediaId)),
  // Scheduled: photos whose processing job was lost.
  'media.sweep': () => mediaSweep(),
  // After a member is verified: their profile photos must show the verified face.
  'media.match_owner': ({ userId }) => matchOwnerPhotos(BigInt(userId)),
  'notification.push': ({ notificationId }) => deliverPush(BigInt(notificationId)),
  'account.export': ({ exportId }) => buildExport(BigInt(exportId)),
  // Scheduled (see worker.js): due account deletions and expired export files.
  'account.sweep': () => sweepAccounts(),
  'growth.city_opened': ({ cityId }) => notifyCityOpened(BigInt(cityId)),
  'growth.sweep': () => growthSweep(),
  'verification.sweep': () => verificationSweep(),
  // VERIFICATION_PROVIDER=local: face match of a submitted selfie against the approved profile photos.
  'verification.autocheck': ({ verificationId }) => autoCheckVerification(BigInt(verificationId)),
  'billing.reconcile': () => reconcileSubscriptions(),
  // Scheduled: "your date starts in about an hour" reminders.
  'dates.sweep': () => datesSweep(),
  // Scheduled: points for invited friends who have settled in.
  'invites.sweep': () => ifMigrated(() => payInvites()),
  // Scheduled: trips that are over bring the member back to their own area.
  'travel.sweep': () => ifMigrated(() => travelSweep()),
  // Scheduled: asks members who wanted a check-in after a date, and tells their contact if they don't answer.
  'checkins.sweep': () => ifMigrated(() => checkinSweep()),
  // Staff notification campaigns (admin Notifications page) and the sweep that starts scheduled ones.
  'notification.campaign': ({ campaignId }) => runCampaign(BigInt(campaignId)),
  'notifications.sweep': () => campaignSweep(),
};
