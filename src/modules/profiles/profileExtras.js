import { blurredFor } from '../privacy/photoBlur.js';
import { visitingOf } from '../travel/travel.service.js';
import { vouchesOf } from '../vouches/vouches.service.js';
import { themesOf } from './themes.js';

/**
 * What is shown with a profile but kept elsewhere: the city they are visiting, blurred photos, their colours and
 * what friends wrote. Loads it for all of `users` at once and returns id → options for publicProfile().
 * `viewerId` null: as a stranger sees them.
 */
export async function profileExtras(viewerId, users, now = new Date()) {
  const ids = users.map((u) => u.user_id);
  const [visiting, blurred, themes, vouches] = await Promise.all([visitingOf(ids), blurredFor(viewerId, users), themesOf(ids, now), vouchesOf(ids)]);
  return (id) => ({ visiting: visiting.get(id), blurred: blurred.get(id), theme: themes.get(id), vouches: vouches.get(id) });
}
