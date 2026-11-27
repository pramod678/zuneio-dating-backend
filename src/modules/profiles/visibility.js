import { prisma } from '../../common/prisma.js';
import { badRequest } from '../../common/errors.js';

/**
 * Optional profile details a member can hide from everyone else (FR-PROF-08). Name, age, photos and
 * prompts stay visible: they are what a profile is, and hiding age would weaken the 18+ safety
 * signal other members rely on.
 */
export const HIDEABLE_FIELDS = {
  pronouns: 'Pronouns',
  profession: 'Work',
  education: 'Education',
  lifestyle: 'Lifestyle details (languages, habits)',
  distance: 'Distance',
};

export const HIDEABLE_KEYS = Object.keys(HIDEABLE_FIELDS);

export async function hiddenFieldsOf(userId) {
  const row = await prisma.tbl_user_visibility_setting.findUnique({ where: { user_id: userId } });
  return row?.hidden_fields ?? [];
}

export async function setHiddenFields(userId, fields) {
  const unknown = fields.filter((f) => !HIDEABLE_FIELDS[f]);
  if (unknown.length) throw badRequest('PROF_UNKNOWN_FIELD', `“${unknown[0]}” can’t be hidden`);
  const hidden = HIDEABLE_KEYS.filter((k) => fields.includes(k));
  await prisma.tbl_user_visibility_setting.upsert({
    where: { user_id: userId },
    create: { user_id: userId, hidden_fields: hidden },
    update: { hidden_fields: hidden },
  });
  return hidden;
}

export const visibilityView = (hidden) => ({
  hiddenFields: hidden,
  fields: HIDEABLE_KEYS.map((key) => ({ key, label: HIDEABLE_FIELDS[key], hidden: hidden.includes(key) })),
});
