/**
 * No automated classifier configured: every image goes to the human review queue.
 * This is a real (conservative) policy, not a simulated approval.
 */
export const manualModeration = {
  name: 'manual',
  async checkImage() {
    return { decision: 'review', labels: {} };
  },
};
