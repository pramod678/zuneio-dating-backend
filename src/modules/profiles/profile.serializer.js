import { storage } from '../../providers/index.js';
import { ageFromDob } from './profile.helpers.js';
import { publicLifestyle } from '../masters/lookups.service.js';
import { masterImageUrl } from '../masters/masters.service.js';

export const PUBLIC_PROFILE_INCLUDE = {
  profile: true,
  preference: true,
  interests: { include: { interest: true } },
  lookups: { include: { lookup: true } },
  visibility: true,
  prompt_answers: { include: { prompt: true }, orderBy: { display_order: 'asc' } },
  media: {
    where: { is_deleted: false, moderation_status: 'approved' },
    orderBy: { display_order: 'asc' },
  },
};

/** For approved photos: uses the bucket's public domain when there is one. */
export function photoUrl(media) {
  return storage.createPublicUrl(media.public_key);
}

/**
 * What another member may see. Never includes DOB, contact details, coordinates or
 * unapproved media (FR-PROF-*, FR-MSG-06, QA §13). Fields the member hid (FR-PROF-08) come back
 * empty, the same as fields they never filled in, so hiding is not itself visible.
 * The other options come from profileExtras.js.
 * `blurred` (see privacy/photoBlur.js): media_id → the blurred copy to show instead; a photo without one is left out.
 */
export function publicProfile(user, { viewerInterestIds = new Set(), distanceBand = null, visiting = null, blurred = null, theme = null, vouches = [] } = {}) {
  const p = user.profile;
  const hidden = new Set(user.visibility?.hidden_fields ?? []);
  const shown = (field, value) => (hidden.has(field) ? null : value);
  return {
    userId: user.user_id.toString(),
    displayName: p.display_name,
    age: ageFromDob(p.date_of_birth),
    gender: p.gender,
    pronouns: shown('pronouns', p.pronouns),
    bio: p.bio,
    education: shown('education', p.education),
    profession: shown('profession', p.profession),
    lifestyle: hidden.has('lifestyle') ? [] : publicLifestyle(user.lookups),
    intent: user.preference?.intent ?? null,
    // Photo verified (FR-PROF-09): the selfie matched their photos when reviewed. Not an identity check.
    verified: Boolean(user.photo_verified_at),
    // Travel mode: the city they are visiting. It takes the place of the distance (which app versions without
    // travel mode show too), and shows even if distance is hidden: a visitor is never passed off as a local.
    visiting,
    distanceBand: visiting ? `Visiting ${visiting}` : shown('distance', distanceBand),
    interests: user.interests.map((ui) => ({
      id: ui.interest_id.toString(),
      name: ui.interest.name,
      icon: ui.interest.icon,
      imageUrl: masterImageUrl(ui.interest.image_key),
      shared: viewerInterestIds.has(ui.interest_id),
    })),
    prompts: user.prompt_answers
      .filter((a) => a.moderation_status === 'approved')
      .map((a) => ({ promptId: a.prompt_id.toString(), prompt: a.prompt.prompt_text, answer: a.answer_text })),
    photos: user.media.filter((m) => !blurred || blurred.has(m.media_id)).map((m) => ({ id: m.media_id.toString(), url: blurred ? storage.createPublicUrl(blurred.get(m.media_id)) : photoUrl(m) })),
    // They show their photos clearly only to matches.
    photosBlurred: Boolean(blurred),
    // The colours they chose (profiles/themes.js), or null for the usual ones.
    theme,
    // What friends wrote and the member chose to show (modules/vouches).
    vouches,
  };
}

/** The member's own view of a photo includes moderation status. */
export function ownMedia(m) {
  return {
    id: m.media_id.toString(),
    status: m.moderation_status,
    rejectionReason: m.rejection_reason,
    order: m.display_order,
    // Photos still in review or rejected are never given a public link.
    url: m.public_key ? (m.moderation_status === 'approved' ? photoUrl(m) : storage.createDownloadUrl(m.public_key)) : null,
  };
}
