import { prisma } from '../../common/prisma.js';
import { badRequest } from '../../common/errors.js';
import { audit } from '../../common/audit.js';
import { env } from '../../config/env.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { recomputeEligibility } from '../profiles/profile.helpers.js';
import { endTrip } from '../travel/travel.service.js';

/**
 * Optional consents a member can grant and withdraw at any time (FR-ACC-04). Every change is a new
 * tbl_consent_record row, so the history is the evidence. `default` is the state before any choice.
 */
export const OPTIONAL_PURPOSES = {
  location: {
    label: 'Approximate location',
    description:
      'Shows you people nearby. Zuneio keeps only a rough area of about 5 km, never your exact position. Turning this off deletes the stored area and hides you from Discover until you share your location again.',
    default: false,
  },
  personalization: {
    label: 'Personalised suggestions',
    description: 'Orders Discover using your interests, prompts and activity. When off, profiles are shown by recent activity only.',
    default: true,
  },
  ai_assistant: {
    label: 'Smarter writing help',
    description:
      'When you ask for ideas, lets us send your interests, job, prompts, bio and the last few messages of that chat to our AI provider, Anthropic. Never your name, photos, contact details or location. Ideas for a chat need your match to agree too. When off, you still get ideas made on our own servers.',
    default: false,
    // Only offered while a provider is connected; otherwise nothing is ever sent.
    available: () => env.AI_PROVIDER !== 'local',
  },
  marketing: {
    label: 'News and offers',
    description: 'Occasional messages about new features, events and offers. Safety and account messages are always sent.',
    default: false,
  },
  analytics: {
    label: 'Usage analytics',
    description: 'Lets us count how features are used, without your messages or profile details, to improve the app.',
    default: false,
  },
};

/** Accepted at sign-up and needed to use the service; shown read-only. */
const REQUIRED_PURPOSES = {
  terms: 'Terms of use',
  privacy: 'Privacy notice',
  age_18_plus: 'Confirmed you are 18 or over',
};

async function latestByPurpose(userId, purposes) {
  const rows = await prisma.tbl_consent_record.findMany({
    where: { user_id: userId, purpose: { in: purposes } },
    orderBy: { consent_id: 'desc' },
  });
  const latest = new Map();
  for (const r of rows) if (!latest.has(r.purpose)) latest.set(r.purpose, r);
  return latest;
}

export async function isGranted(userId, purpose) {
  const latest = (await latestByPurpose(userId, [purpose])).get(purpose);
  return latest ? latest.granted : OPTIONAL_PURPOSES[purpose].default;
}

export async function consentCentre(userId) {
  const purposes = [...Object.keys(OPTIONAL_PURPOSES), ...Object.keys(REQUIRED_PURPOSES)];
  const [latest, history] = await Promise.all([
    latestByPurpose(userId, purposes),
    prisma.tbl_consent_record.findMany({ where: { user_id: userId }, orderBy: { consent_id: 'desc' }, take: 50 }),
  ]);
  const label = (p) => OPTIONAL_PURPOSES[p]?.label ?? REQUIRED_PURPOSES[p] ?? p;
  return {
    optional: Object.entries(OPTIONAL_PURPOSES).filter(([, d]) => d.available?.() ?? true).map(([purpose, d]) => {
      const r = latest.get(purpose);
      return { purpose, label: d.label, description: d.description, granted: r ? r.granted : d.default, updatedAt: r?.created_date ?? null };
    }),
    required: Object.entries(REQUIRED_PURPOSES).map(([purpose, l]) => {
      const r = latest.get(purpose);
      return { purpose, label: l, noticeVersion: r?.notice_version ?? null, acceptedAt: r?.created_date ?? null };
    }),
    history: history.map((r) => ({ purpose: r.purpose, label: label(r.purpose), granted: r.granted, noticeVersion: r.notice_version, at: r.created_date })),
  };
}

/** Records a choice. Withdrawing location also deletes the stored area (data minimisation). */
export async function recordConsent(userId, purpose, granted, { source, req } = {}) {
  if (!OPTIONAL_PURPOSES[purpose]) throw badRequest('ACCOUNT_UNKNOWN_CONSENT', 'This consent can’t be changed here');
  if ((await isGranted(userId, purpose)) === granted) return false;
  // A trip holds their home area too. Ended first, so a failure in between can't leave them in another city.
  if (purpose === 'location' && !granted) await ifMigrated(() => endTrip(userId));
  await prisma.$transaction(async (tx) => {
    await tx.tbl_consent_record.create({
      data: { user_id: userId, purpose, notice_version: env.PRIVACY_VERSION, granted, evidence: { source: source ?? 'consent_centre' } },
    });
    if (purpose === 'location' && !granted) await tx.tbl_user_location_cell.deleteMany({ where: { user_id: userId } });
    await audit({ actorType: 'user', actorId: userId, action: granted ? 'consent.granted' : 'consent.withdrawn', metadata: { purpose }, req }, tx);
  });
  if (purpose === 'location') await recomputeEligibility(userId);
  return true;
}
