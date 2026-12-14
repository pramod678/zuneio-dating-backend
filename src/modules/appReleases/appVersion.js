/**
 * Version rules for app updates. No database or environment here, so they can be tested on their own.
 * A version is { version: '1.2.0', build: 14 }. The version name is compared first, then the build number.
 */
const parts = (version) => version.split('.').map(Number);

/** Negative when a is older than b, positive when newer, 0 when the same. Missing parts count as 0 (1.2 = 1.2.0). */
export function compareVersions(a, b) {
  const x = parts(a.version);
  const y = parts(b.version);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff) return diff;
  }
  return a.build - b.build;
}

/** The newest of `releases`, or null when there are none. */
export const newest = (releases) => releases.reduce((top, r) => (!top || compareVersions(r, top) > 0 ? r : top), null);

/**
 * What the app should do, given the live releases of its platform:
 * `required` when any newer release is mandatory (even if the newest one is optional), `optional` when
 * there is only an optional newer release, `none` when the app is up to date.
 */
export function updateFor(installed, liveReleases) {
  const newer = liveReleases.filter((r) => compareVersions(r, installed) > 0);
  if (newer.length === 0) return { status: 'none', latest: null };
  return { status: newer.some((r) => r.mandatory) ? 'required' : 'optional', latest: newest(newer) };
}
