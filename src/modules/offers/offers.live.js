/** What members can see now. On its own, because the list of extra features needs nothing else from here. */
export const liveOffers = (now = new Date()) => ({ is_published: true, starts_at: { lte: now }, ends_at: { gt: now } });
