import { encodeTemplate, localVision } from '../local/localVision.js';

/**
 * Self-hosted face check (VERIFICATION_PROVIDER=local). Runs in this process (see
 * ../local/localVision.js) and decides automatically.
 *
 * Face scan (the app's live scan): a frame looking straight at the camera plus two frames with the
 * head turned to each side.
 * 1. Liveness: each turned frame shows exactly one face, the same person as the straight frame
 *    (descriptor distance <= SAME_PERSON), and the two turns go in opposite directions far enough
 *    (TURN). A printed photo or a picture on a screen can't turn its head.
 * 2. Match: the straight frame's face matches a face in at least one approved profile photo
 *    (distance <= MATCH_DISTANCE, stricter than the usual 0.6, so a look-alike is not enough).
 * Older single-selfie cases skip step 1.
 *
 * approve when every step passes; otherwise reject with the reason the member sees:
 * face_not_visible (no face, several faces, face too small), scan_incomplete (the turns are missing,
 * too small, or show someone else) or not_matching_photos (no close match, or no approved photo
 * shows a face). The member can scan again. Errors throw; the case then stays with staff.
 */
const MATCH_DISTANCE = 0.5;
// A turned head changes the descriptor more than a different photo does: 0.5 rejected real members'
// own turns. 0.6 is face-api's usual same-person line; the straight frame is still matched at 0.5.
const SAME_PERSON = 0.6;
const MIN_FACE_HEIGHT = 0.15;
const TURN = 0.18; // each turned frame's yaw must differ from the straight frame's by this much

const reject = (reason, rejectReason, extra = {}) => ({ decision: 'reject', reason, rejectReason, distance: null, photosCompared: 0, ...extra });

async function liveness(face, turns) {
  if (turns.length < 2) return reject('scan_missing_turns', 'scan_incomplete');
  const yaws = [];
  for (const turn of turns) {
    const faces = await localVision.faceDescriptors(turn);
    if (faces.length !== 1) return reject(faces.length ? 'scan_several_faces' : 'scan_no_face', 'scan_incomplete');
    if (localVision.distance(face.descriptor, faces[0].descriptor) > SAME_PERSON) return reject('scan_different_person', 'scan_incomplete');
    if (faces[0].yaw == null) return reject('scan_no_turn', 'scan_incomplete');
    yaws.push(faces[0].yaw - (face.yaw ?? 0));
  }
  const [a, b] = yaws;
  const opposite = Math.sign(a) !== Math.sign(b);
  if (!opposite || Math.abs(a) < TURN || Math.abs(b) < TURN) return reject('scan_no_turn', 'scan_incomplete', { turns: yaws.map((y) => Math.round(y * 100) / 100) });
  return null;
}

export const localVerification = {
  name: 'local',
  async submit() {
    return { status: 'pending', providerRef: null };
  },

  /** The face template of a selfie with exactly one face (for a staff approval), or null. */
  async template(selfie) {
    const faces = await localVision.faceDescriptors(selfie);
    return faces.length === 1 ? encodeTemplate(faces[0].descriptor) : null;
  },

  /**
   * { decision: 'approve'|'reject', reason, rejectReason?, distance, photosCompared } for the straight
   * frame, the profile photo buffers and, for a face scan, the two turned frames.
   */
  async compare(selfie, photos, { turns = null } = {}) {
    const selfieFaces = await localVision.faceDescriptors(selfie);
    if (selfieFaces.length !== 1) return reject(selfieFaces.length ? 'several_faces' : 'no_face', 'face_not_visible');
    const [face] = selfieFaces;
    if (face.height < MIN_FACE_HEIGHT) return reject('face_too_small', 'face_not_visible');

    if (turns) {
      const failed = await liveness(face, turns);
      if (failed) return failed;
    }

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
    if (!compared) return reject('no_photo_face', 'not_matching_photos', { distance });
    if (best <= MATCH_DISTANCE) return { decision: 'approve', reason: 'match', distance, photosCompared: compared, live: Boolean(turns), template: encodeTemplate(face.descriptor) };
    return reject('no_match', 'not_matching_photos', { distance, photosCompared: compared });
  },
};
