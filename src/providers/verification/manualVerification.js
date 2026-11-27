/**
 * Verification provider interface (FR-PROF-09, decision D-03):
 *
 *   verification.submit({ verificationId, userId, poseCode, selfie }) -> { status: 'pending', providerRef? }
 *   verification.fetchDecision(providerRef) -> { decision: 'approve'|'reject'|null, reason? }   (optional)
 *
 * `manual` hands every case to the staff verification queue. It never decides on its own: there is
 * no automatic approval. A vendor adapter (liveness / face match) would return its own reference and
 * deliver decisions through fetchDecision or a webhook.
 */
export const manualVerification = {
  name: 'manual',
  async submit() {
    return { status: 'pending', providerRef: null };
  },
};
