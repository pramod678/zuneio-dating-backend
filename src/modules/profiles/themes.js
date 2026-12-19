import { prisma } from '../../common/prisma.js';
import { badRequest, forbidden } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { getSettings } from '../../common/settings.js';
import { hasFeature, membersWithFeature, requireFeature } from '../billing/billing.service.js';

/**
 * The colours a member can choose for their profile and card. The app holds the colours themselves, so each has
 * a light and a dark version that keeps text readable; an app that doesn't know a key shows the usual ones.
 */
export const THEMES = [
  { key: 'sunrise', name: 'Sunrise' },
  { key: 'berry', name: 'Berry' },
  { key: 'ocean', name: 'Ocean' },
  { key: 'forest', name: 'Forest' },
  { key: 'lavender', name: 'Lavender' },
  { key: 'gold', name: 'Gold' },
  { key: 'midnight', name: 'Midnight' },
  { key: 'rose', name: 'Rose' },
];
const KEYS = new Set(THEMES.map((t) => t.key));

const on = (s) => s['profiles.themes_enabled'] === 1;

/** user_id → theme key for those whose theme shows now: they chose one, and their plan includes it. */
export async function themesOf(ids, now = new Date()) {
  if (!ids.length || !on(await getSettings())) return new Map();
  const rows = await ifMigrated(() => prisma.tbl_profile_theme.findMany({ where: { user_id: { in: ids } } }), []);
  if (!rows.length) return new Map();
  const included = await membersWithFeature(rows.map((r) => r.user_id), 'profileThemes', now);
  return new Map(rows.filter((r) => included.has(r.user_id) && KEYS.has(r.theme_key)).map((r) => [r.user_id, r.theme_key]));
}

/** For the picker: what they chose, and whether others see it. A choice waits while the plan doesn't include it. */
export async function themeSettings(userId) {
  const s = await getSettings();
  const [row, included] = await Promise.all([ifMigrated(() => prisma.tbl_profile_theme.findUnique({ where: { user_id: userId } }), null), hasFeature(userId, 'profileThemes')]);
  const theme = row && KEYS.has(row.theme_key) ? row.theme_key : null;
  return { theme, showing: Boolean(theme) && included && on(s), available: on(s), included, themes: THEMES };
}

/** Null goes back to the usual colours, which always works. */
export async function setTheme(userId, theme) {
  if (theme === null) {
    await ifMigrated(() => prisma.tbl_profile_theme.deleteMany({ where: { user_id: userId } }), null);
    return themeSettings(userId);
  }
  if (!on(await getSettings())) throw forbidden('THEMES_OFF', 'Profile themes aren’t available at the moment');
  if (!KEYS.has(theme)) throw badRequest('VALIDATION_FAILED', 'Choose one of the themes');
  await requireFeature(userId, 'profileThemes', 'Profile themes are included with our paid plans. Upgrade to use one.');
  await prisma.tbl_profile_theme.upsert({ where: { user_id: userId }, create: { user_id: userId, theme_key: theme }, update: { theme_key: theme } });
  return themeSettings(userId);
}
