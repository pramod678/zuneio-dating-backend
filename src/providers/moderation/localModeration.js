import { localVision } from '../local/localVision.js';

/**
 * Self-hosted photo check (MODERATION_PROVIDER=local): face detection plus the NSFWJS content
 * classifier, both running in this process (see ../local/localVision.js). Free, no external call.
 *
 * Profile photos (requireFace, the default) are decided automatically: a photo is approved only when
 * every check passes, otherwise it is rejected with the reason the member sees:
 * - nudity_or_sexual: Porn or Hentai >= 0.30, or Sexy >= 0.60.
 * - not_a_real_photo: Drawing >= 0.80 (a cartoon, illustration or screenshot).
 * - no_face_visible: no face found.
 * - face_too_small: the largest face is under 8% of the photo's height (a crowd, a far-off figure).
 *
 * - not_the_member: the owner has a verified face template (`owner`) and no face in the photo matches
 *   it (descriptor distance <= OWNER_MATCH). So once a member is verified, every profile photo must
 *   show them.
 *
 * Chat photos pass requireFace: false: a photo of food or a place is fine to send. Only a clear breach
 * (Porn or Hentai >= 0.85) is refused; anything else borderline is delivered blurred ('review').
 * Errors throw; callers then send the image to a person (never approve unchecked).
 */
const FACE_MIN_HEIGHT = 0.08;
const OWNER_MATCH = 0.5;

/** { decision, reason } for the content scores and face result (exported for tests). */
export function decide(s, faces = null) {
  const p = (k) => s?.[k] ?? 0;
  if (p('Porn') >= 0.85 || p('Hentai') >= 0.85) return { decision: 'reject', reason: 'nudity_or_sexual' };
  const strict = Boolean(faces); // profile photo: anything short of a clean pass is rejected
  const fail = (reason) => ({ decision: strict ? 'reject' : 'review', reason });
  if (p('Porn') >= 0.3 || p('Hentai') >= 0.3 || p('Sexy') >= 0.6) return fail('nudity_or_sexual');
  if (p('Drawing') >= 0.8) return fail('not_a_real_photo');
  if (faces && !faces.count) return fail('no_face_visible');
  if (faces && faces.largest < FACE_MIN_HEIGHT) return fail('face_too_small');
  return { decision: 'approve', reason: null };
}

export const localModeration = {
  name: 'local',
  /** owner: the member's verified face template (Float32Array), when they have one. */
  async checkImage(buffer, { requireFace = true, owner = null } = {}) {
    const { scores, faces } = await localVision.analyse(buffer, { faces: requireFace });
    let { decision, reason } = decide(scores, faces);
    let ownerDistance;
    if (decision === 'approve' && requireFace && owner) {
      const found = await localVision.faceDescriptors(buffer);
      const best = found.reduce((m, f) => Math.min(m, localVision.distance(owner, f.descriptor)), Infinity);
      ownerDistance = Number.isFinite(best) ? Math.round(best * 1000) / 1000 : null;
      if (!(best <= OWNER_MATCH)) ({ decision, reason } = { decision: 'reject', reason: 'not_the_member' });
    }
    return {
      decision,
      reason,
      labels: {
        model: 'face-api-tiny+nsfwjs',
        ...(reason && { reason }),
        ...(ownerDistance !== undefined && { ownerDistance }),
        ...(faces && { faces: faces.count, faceHeight: faces.largest, faceScore: faces.score }),
        ...scores,
      },
    };
  },
};
