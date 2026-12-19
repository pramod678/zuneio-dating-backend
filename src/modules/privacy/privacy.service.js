import { prisma } from '../../common/prisma.js';
import { forbidden } from '../../common/errors.js';
import { audit } from '../../common/audit.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { getSettings } from '../../common/settings.js';
import { consentCentre } from '../account/consents.service.js';
import { hasFeature } from '../billing/billing.service.js';
import { messageFilter } from '../chat/messageFilter.js';
import { hiddenFieldsOf } from '../profiles/visibility.js';
import { prepareBlur } from './photoBlur.js';

/** The three choices kept in tbl_privacy_setting, by the name the app uses. */
const CHOICES = { blurPhotos: 'blur_photos', blurChatPhotos: 'blur_chat_photos', shareVisits: 'share_visits' };

const choicesView = (row) => Object.fromEntries(Object.entries(CHOICES).map(([key, column]) => [key, row?.[column] ?? false]));

const rowOf = (userId) => prisma.tbl_privacy_setting.findUnique({ where: { user_id: userId } });

/** Whether photos this member receives in chat start covered. */
export const coversChatPhotos = async (userId) => Boolean((await ifMigrated(() => rowOf(userId), null))?.blur_chat_photos);

/** Everything about the member's privacy in one answer. Choices and counts only. */
export async function privacyOverview(user) {
  const userId = user.user_id;
  const s = await getSettings();
  const now = new Date();
  const [row, hiddenFields, visibility, profile, preference, blocked, filter, consents, location, incognitoIncluded] = await Promise.all([
    rowOf(userId),
    hiddenFieldsOf(userId),
    prisma.tbl_user_visibility_setting.findUnique({ where: { user_id: userId }, select: { incognito_until: true } }),
    prisma.tbl_user_profile.findUnique({ where: { user_id: userId }, select: { discovery_paused: true } }),
    prisma.tbl_user_preference.findUnique({ where: { user_id: userId }, select: { read_receipts_enabled: true, show_active_status: true } }),
    prisma.tbl_user_block.count({ where: { blocker_user_id: userId } }),
    messageFilter(userId),
    consentCentre(userId),
    prisma.tbl_user_location_cell.findUnique({ where: { user_id: userId }, select: { updated_date: true } }),
    hasFeature(userId, 'incognito'),
  ]);
  return {
    choices: choicesView(row),
    // What can be switched on at the moment. Something already on can always be switched off.
    available: { blurPhotos: s['privacy.photo_blur_enabled'] === 1, blurChatPhotos: true, shareVisits: s['visits.enabled'] === 1 },
    profile: {
      paused: profile?.discovery_paused ?? false,
      hiddenFields,
      incognito: Boolean(visibility?.incognito_until && visibility.incognito_until > now),
      incognitoIncluded,
    },
    chat: {
      readReceipts: preference?.read_receipts_enabled ?? true,
      activeStatus: preference?.show_active_status ?? true,
      filterOn: filter.offensive || filter.money || filter.contact || filter.words.length > 0,
    },
    blockedMembers: blocked,
    consents: consents.optional.map(({ purpose, label, granted }) => ({ purpose, label, granted })),
    // Only whether an area is stored and since when; never where.
    location: { stored: Boolean(location), updatedAt: location?.updated_date ?? null },
  };
}

export async function savePrivacy(user, changes) {
  const userId = user.user_id;
  const s = await getSettings();
  if (changes.blurPhotos && s['privacy.photo_blur_enabled'] !== 1) throw forbidden('PHOTO_BLUR_OFF', 'Blurring your photos isn’t available at the moment');
  if (changes.shareVisits && s['visits.enabled'] !== 1) throw forbidden('VISITS_OFF', 'Profile visitors aren’t available at the moment');
  const data = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined).map(([key, v]) => [CHOICES[key], v]));
  const row = await prisma.tbl_privacy_setting.upsert({ where: { user_id: userId }, create: { user_id: userId, ...data }, update: data });
  await audit({ actorType: 'user', actorId: userId, action: 'user.privacy_changed', metadata: changes });
  if (changes.blurPhotos) await prepareBlur(userId);
  return choicesView(row);
}

export const privacyForExport = (row) => choicesView(row);
