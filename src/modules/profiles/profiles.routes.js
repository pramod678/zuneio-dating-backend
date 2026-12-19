import { Router } from 'express';
import { z } from 'zod';
import ngeohash from 'ngeohash';
import { prisma } from '../../common/prisma.js';
import { getSettings } from '../../common/settings.js';
import { ok } from '../../common/response.js';
import { parse } from '../../common/validate.js';
import { badRequest, forbidden, unauthorized } from '../../common/errors.js';
import { audit } from '../../common/audit.js';
import { notSuspended, restrictionOf } from '../../middleware/auth.js';
import { completenessOf, recomputeEligibility } from './profile.helpers.js';
import { ownMedia, publicProfile, PUBLIC_PROFILE_INCLUDE } from './profile.serializer.js';
import { lookupCatalogue, ownLifestyle, setMemberLookups } from '../masters/lookups.service.js';
import { masterImageUrl } from '../masters/masters.service.js';
import { recordConsent } from '../account/consents.service.js';
import { assignCity } from '../growth/growth.service.js';
import { hiddenFieldsOf, HIDEABLE_KEYS, setHiddenFields, visibilityView } from './visibility.js';
import { advancedFiltersBody, filtersActive, filtersOf, filtersView, setFilters } from '../discovery/filters.js';
import { requireFeature } from '../billing/billing.service.js';
import { saveHomeCell } from '../travel/travel.service.js';
import { profileExtras } from './profileExtras.js';
import { setTheme, themeSettings } from './themes.js';

const GENDERS = ['woman', 'man', 'non_binary', 'other'];
const INTENTS = ['dating', 'friendship', 'long_term', 'other'];
/** ~4.9 km × 4.9 km cells: coarse enough that no precise position is ever stored. */
const GEOHASH_PRECISION = 5;

/** Legal minimum: members must be adults, so this is never a setting. */
export const MIN_AGE = 18;

const profilePatch = (s) => z
  .object({
    displayName: z.string().trim().min(1).max(s['profile.name_max']),
    gender: z.enum(GENDERS),
    pronouns: z.string().trim().max(s['profile.pronouns_max']).nullable(),
    bio: z.string().trim().max(s['profile.bio_max']).nullable(),
    education: z.string().trim().max(s['profile.education_max']).nullable(),
    profession: z.string().trim().max(s['profile.profession_max']).nullable(),
    onboardingStep: z.string().max(40),
    discoveryPaused: z.boolean(),
  })
  .partial()
  .strict();

const preferencesBody = (s) => z
  .object({
    intent: z.enum(INTENTS),
    ageMin: z.number().int().min(MIN_AGE).max(s['preferences.age_max']),
    ageMax: z.number().int().min(MIN_AGE).max(s['preferences.age_max']),
    distanceKm: z.number().int().min(s['preferences.distance_min_km']).max(s['preferences.distance_max_km']),
    genderPreferences: z.array(z.enum(GENDERS)).max(4),
    intentPreferences: z.array(z.enum(INTENTS)).max(4),
    /// Optional: left out, the saved advanced filters stay as they are (older app versions).
    advanced: advancedFiltersBody.optional(),
  })
  .refine((p) => p.ageMin <= p.ageMax, { message: 'Minimum age must not exceed maximum age', path: ['ageMin'] });

function maskPhone(phone) {
  return phone ? `${phone.slice(0, 3)}••••••${phone.slice(-2)}` : null;
}

export async function meView(userId) {
  const c = await completenessOf(userId);
  const u = await prisma.tbl_user_master.findUnique({
    where: { user_id: userId },
    include: {
      ...PUBLIC_PROFILE_INCLUDE,
      media: { where: { is_deleted: false }, orderBy: { display_order: 'asc' } },
      prompt_answers: { include: { prompt: true }, orderBy: { display_order: 'asc' } },
      deletion_requests: { where: { status: 'pending' }, take: 1 },
      preference_lookups: { select: { lookup_type: true, lookup: { select: { code: true } } }, orderBy: { lookup_id: 'asc' } },
    },
  });
  const p = u.profile;
  // A sign-up that stopped part-way left no profile: signing in again asks for the date of birth and repairs it.
  if (!p) throw unauthorized('AUTH_SIGNUP_INCOMPLETE', 'Your sign-up didn’t finish. Please sign in again to complete it.');
  return {
    userId: u.user_id.toString(),
    phone: maskPhone(u.phone_e164),
    email: u.email,
    accountStatus: u.account_status,
    discoveryEligible: u.discovery_eligible,
    restriction: restrictionOf(c.user),
    profile: {
      displayName: p.display_name,
      dateOfBirth: p.date_of_birth.toISOString().slice(0, 10),
      gender: p.gender,
      pronouns: p.pronouns,
      bio: p.bio,
      education: p.education,
      profession: p.profession,
      onboardingStep: p.onboarding_step,
      discoveryPaused: p.discovery_paused,
    },
    preferences: { ...preferenceView(u.preference), advanced: filtersView(u.preference, u.preference_lookups) },
    hiddenFields: u.visibility?.hidden_fields ?? [],
    deletionDueAt: u.deletion_requests[0]?.due_at ?? null,
    photoVerified: Boolean(u.photo_verified_at),
    interests: u.interests.map((ui) => ({ id: ui.interest_id.toString(), name: ui.interest.name, icon: ui.interest.icon })),
    lifestyle: ownLifestyle(u.lookups),
    prompts: u.prompt_answers.map((a) => ({
      promptId: a.prompt_id.toString(),
      prompt: a.prompt.prompt_text,
      answer: a.answer_text,
      status: a.moderation_status,
    })),
    // An upload that never finished isn't a photo.
    photos: u.media.filter((m) => m.moderation_status !== 'pending_upload').map(ownMedia),
    hasLocation: Boolean(c.user.location_cell),
    completeness: { percent: c.percent, blocking: c.blocking, suggestions: c.suggestions },
  };
}

function preferenceView(pref) {
  return {
    intent: pref.intent,
    ageMin: pref.age_min,
    ageMax: pref.age_max,
    distanceKm: pref.distance_km,
    genderPreferences: pref.gender_preferences,
    intentPreferences: pref.intent_preferences,
  };
}

export const meRouter = Router();
meRouter.use(notSuspended);

meRouter.get('/', async (req, res) => {
  ok(res, await meView(req.user.user_id));
});

meRouter.patch('/profile', async (req, res) => {
  const b = parse(profilePatch(await getSettings()), req.body);
  const map = {
    displayName: 'display_name',
    gender: 'gender',
    pronouns: 'pronouns',
    bio: 'bio',
    education: 'education',
    profession: 'profession',
    onboardingStep: 'onboarding_step',
    discoveryPaused: 'discovery_paused',
  };
  const data = Object.fromEntries(Object.entries(b).map(([k, v]) => [map[k], v]));
  await prisma.tbl_user_profile.update({ where: { user_id: req.user.user_id }, data: { ...data, updated_by: req.user.user_id } });
  await recomputeEligibility(req.user.user_id);
  ok(res, await meView(req.user.user_id));
});

meRouter.get('/preferences', async (req, res) => {
  const pref = await prisma.tbl_user_preference.findUnique({ where: { user_id: req.user.user_id } });
  ok(res, { ...preferenceView(pref), advanced: await filtersOf(req.user.user_id) });
});

meRouter.put('/preferences', async (req, res) => {
  const b = parse(preferencesBody(await getSettings()), req.body);
  // Turning filters on needs the plan feature; turning them off never does (enforced here, not in the app).
  if (b.advanced && filtersActive(b.advanced)) await requireFeature(req.user.user_id, 'advancedFilters', 'Advanced filters are part of our paid plans. Upgrade to use them.');
  // Saved first: it validates the lifestyle values, so a refused request changes nothing.
  const advanced = b.advanced ? await setFilters(req.user.user_id, b.advanced) : await filtersOf(req.user.user_id);
  const pref = await prisma.tbl_user_preference.update({
    where: { user_id: req.user.user_id },
    data: {
      intent: b.intent,
      age_min: b.ageMin,
      age_max: b.ageMax,
      distance_km: b.distanceKm,
      gender_preferences: b.genderPreferences,
      intent_preferences: b.intentPreferences,
    },
  });
  await recomputeEligibility(req.user.user_id);
  ok(res, { ...preferenceView(pref), advanced });
});

meRouter.put('/interests', async (req, res) => {
  const s = await getSettings();
  const { interestIds } = parse(
    z.object({ interestIds: z.array(z.string().regex(/^\d+$/)).min(1).max(s['profile.interests_max']) }),
    req.body,
  );
  const ids = [...new Set(interestIds)].map(BigInt);
  const valid = await prisma.tbl_interest_master.count({ where: { interest_id: { in: ids }, is_activated: true, is_deleted: false } });
  if (valid !== ids.length) throw badRequest('PROF_INVALID_INTEREST', 'One or more interests are not available');
  await prisma.$transaction([
    prisma.tbl_user_interest.deleteMany({ where: { user_id: req.user.user_id } }),
    prisma.tbl_user_interest.createMany({ data: ids.map((interest_id) => ({ user_id: req.user.user_id, interest_id })) }),
  ]);
  ok(res, await meView(req.user.user_id));
});

/** Optional lifestyle details from the admin-managed option lists (FR-PROF-05). */
meRouter.put('/lookups', async (req, res) => {
  const { selections } = parse(
    z.object({ selections: z.record(z.string().max(40), z.array(z.string().max(40)).max(20)) }).strict(),
    req.body,
  );
  await setMemberLookups(req.user.user_id, selections);
  ok(res, await meView(req.user.user_id));
});

meRouter.put('/prompts', async (req, res) => {
  const s = await getSettings();
  const { answers } = parse(
    z.object({
      answers: z
        .array(z.object({ promptId: z.string().regex(/^\d+$/), answer: z.string().trim().min(1).max(s['profile.prompt_answer_max']) }))
        .max(s['profile.prompts_max']),
    }),
    req.body,
  );
  const ids = [...new Set(answers.map((a) => a.promptId))].map(BigInt);
  if (ids.length !== answers.length) throw badRequest('PROF_DUPLICATE_PROMPT', 'Each prompt can be answered once');
  const valid = await prisma.tbl_prompt_master.count({ where: { prompt_id: { in: ids }, is_activated: true, is_deleted: false } });
  if (valid !== ids.length) throw badRequest('PROF_INVALID_PROMPT', 'One or more prompts are not available');
  await prisma.$transaction([
    prisma.tbl_user_prompt_answer.deleteMany({ where: { user_id: req.user.user_id } }),
    prisma.tbl_user_prompt_answer.createMany({
      data: answers.map((a, i) => ({
        user_id: req.user.user_id,
        prompt_id: BigInt(a.promptId),
        answer_text: a.answer,
        display_order: i,
      })),
    }),
  ]);
  ok(res, await meView(req.user.user_id));
});

/**
 * Accepts device coordinates but stores only a coarse geohash cell; the raw values are
 * discarded immediately and never logged (FR-DISC-05, SRS §6.2).
 */
meRouter.put('/location', async (req, res) => {
  const { latitude, longitude } = parse(
    z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }),
    req.body,
  );
  const cell = ngeohash.encode(latitude, longitude, GEOHASH_PRECISION);
  await saveHomeCell(req.user.user_id, cell);
  // Sharing a location (after the device permission prompt) is the consent; it is recorded when the
  // latest choice is not already "granted", including after a withdrawal in the consent centre.
  await recordConsent(req.user.user_id, 'location', true, { source: 'device_permission', req });
  await assignCity(req.user.user_id, cell);
  await recomputeEligibility(req.user.user_id);
  ok(res, { updated: true });
});

/** Finish onboarding: the member becomes active; discovery still waits for photo approval. */
meRouter.post('/onboarding/complete', async (req, res) => {
  const c = await completenessOf(req.user.user_id);
  const blocking = [...c.blocking];
  // verification.onboarding_mode 2: new members complete the face scan before finishing (approved, or still
  // being checked; a rejected scan has to be retaken).
  // Only onboarding checks this; existing members' discovery is not affected when the setting changes.
  if (req.user.account_status === 'onboarding' && (await getSettings())['verification.onboarding_mode'] === 2 && !c.user.photo_verified_at) {
    const sent = await prisma.tbl_user_verification.count({ where: { user_id: req.user.user_id, status: { in: ['pending', 'approved'] } } });
    if (!sent) blocking.push({ key: 'verification', label: 'Complete the face scan' });
  }
  if (blocking.length) throw badRequest('PROFILE_INCOMPLETE', `Still needed: ${blocking.map((b) => b.label).join('; ')}`, blocking);
  if (req.user.account_status === 'onboarding') {
    await prisma.tbl_user_master.update({ where: { user_id: req.user.user_id }, data: { account_status: 'active' } });
    await prisma.tbl_user_profile.update({ where: { user_id: req.user.user_id }, data: { onboarding_step: 'complete' } });
    await audit({ actorType: 'user', actorId: req.user.user_id, action: 'user.onboarding_completed' });
  }
  await recomputeEligibility(req.user.user_id);
  ok(res, await meView(req.user.user_id));
});

/** Preview exactly what other members see (FR-PROF-11), with the list of fields the member hid. */
meRouter.get('/preview', async (req, res) => {
  const u = await prisma.tbl_user_master.findUnique({ where: { user_id: req.user.user_id }, include: PUBLIC_PROFILE_INCLUDE });
  if (!u.profile.display_name) throw forbidden('PROFILE_INCOMPLETE', 'Finish setting up your profile first');
  ok(res, { ...publicProfile(u, { distanceBand: 'Nearby', ...(await profileExtras(null, [u]))(u.user_id) }), hiddenFields: u.visibility?.hidden_fields ?? [] });
});

/** The colours of the member's profile and card. */
meRouter.get('/profile-theme', async (req, res) => {
  ok(res, await themeSettings(req.user.user_id));
});

meRouter.put('/profile-theme', async (req, res) => {
  const { theme } = parse(z.object({ theme: z.string().max(30).nullable() }).strict(), req.body);
  ok(res, await setTheme(req.user.user_id, theme));
});

/** Field-level visibility (FR-PROF-08). */
meRouter.get('/visibility', async (req, res) => {
  ok(res, visibilityView(await hiddenFieldsOf(req.user.user_id)));
});

meRouter.put('/visibility', async (req, res) => {
  const { hiddenFields } = parse(z.object({ hiddenFields: z.array(z.string().max(40)).max(HIDEABLE_KEYS.length) }).strict(), req.body);
  const hidden = await setHiddenFields(req.user.user_id, [...new Set(hiddenFields)]);
  await audit({ actorType: 'user', actorId: req.user.user_id, action: 'user.visibility_changed', metadata: { hiddenFields: hidden } });
  ok(res, visibilityView(hidden));
});

// ── Catalogues
export const catalogueRouter = Router();

catalogueRouter.get('/interests', async (req, res) => {
  const rows = await prisma.tbl_interest_master.findMany({
    where: { is_activated: true, is_deleted: false },
    orderBy: [{ display_order: 'asc' }, { name: 'asc' }],
  });
  ok(res, rows.map((r) => ({ id: r.interest_id.toString(), name: r.name, category: r.category, icon: r.icon, imageUrl: masterImageUrl(r.image_key) })));
});

catalogueRouter.get('/prompts', async (req, res) => {
  const rows = await prisma.tbl_prompt_master.findMany({
    where: { is_activated: true, is_deleted: false },
    orderBy: [{ display_order: 'asc' }, { prompt_id: 'asc' }],
  });
  ok(res, rows.map((r) => ({ id: r.prompt_id.toString(), text: r.prompt_text, category: r.category })));
});

/** Profile option lists (languages, education level, habits) with their active values. */
catalogueRouter.get('/lookups', async (req, res) => {
  ok(res, await lookupCatalogue());
});
