import { localVision } from '../local/localVision.js';

/**
 * Self-hosted selfie check (VERIFICATION_PROVIDER=local). Compares the face in the selfie with the
 * faces in the member's approved profile photos, in this process (see ../local/localVision.js), and
 * decides automatically:
 * - approve: exactly one clear face in the selfie, and it matches a face in at least one approved
 *   profile photo with a descriptor distance at or under MATCH_DISTANCE (stricter than the usual
 *   0.6, so a look-alike is not enough).
 * - reject, with the reason the member sees: face_not_visible (no face, several faces, or the face is
 *   too small) or not_matching_photos (no close match, or no approved photo shows a face). The member
 *   can try again.
 * The requested pose is not checked automatically. Errors throw; the case then stays with staff.
 */
const MATCH_DISTANCE = 0.45;
const MIN_FACE_HEIGHT = 0.15;

export const localVerification = {
  name: 'local',
  async submit() {
    return { status: 'pending', providerRef: null };
  },

  /** { decision: 'approve'|'reject', reason, rejectReason?, distance, photosCompared } for a selfie and photo buffers. */
  async compare(selfie, photos) {
    const selfieFaces = await localVision.faceDescriptors(selfie);
    if (selfieFaces.length !== 1) return { decision: 'reject', reason: selfieFaces.length ? 'several_faces' : 'no_face', rejectReason: 'face_not_visible', distance: null, photosCompared: 0 };
    const [face] = selfieFaces;
    if (face.height < MIN_FACE_HEIGHT) return { decision: 'reject', reason: 'face_too_small', rejectReason: 'face_not_visible', distance: null, photosCompared: 0 };

    let best = Infinity;
    let compared = 0;
    for (const photo of photos) {
      const photoFaces = await localVision.faceDescriptors(photo);
      if (!photoFaces.length) continue;
      compared += 1;
      for (const f of photoFaces) best = Math.min(best, localVision.distance(face.descriptor, f.descriptor));
      if (best <= MATCH_DISTANCE) break;
    }
    const distance = Number.isFinite(best) ? Math.round(best * 1000) / 1000 : null;
    if (!compared) return { decision: 'reject', reason: 'no_photo_face', rejectReason: 'not_matching_photos', distance, photosCompared: 0 };
    if (best <= MATCH_DISTANCE) return { decision: 'approve', reason: 'match', distance, photosCompared: compared };
    return { decision: 'reject', reason: 'no_match', rejectReason: 'not_matching_photos', distance, photosCompared: compared };
  },
};
