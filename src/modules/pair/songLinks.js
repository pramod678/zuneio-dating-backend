import { badRequest } from '../../common/errors.js';
import { logger } from '../../common/logger.js';

/**
 * Links members can put in a shared playlist: songs on known music sites only, so the list can't be used to pass
 * on other links. The name is looked up where the site offers it free and without a key (oEmbed); the request
 * carries the song's link and nothing about the member.
 */
const SITES = [
  { site: 'spotify', name: 'Spotify', hosts: ['open.spotify.com'], path: /^\/(?:intl-[a-z-]+\/)?(track|album|playlist)\/[A-Za-z0-9]{10,40}$/, lookup: (url) => `https://open.spotify.com/oembed?url=${encodeURIComponent(url)}` },
  { site: 'youtube', name: 'YouTube', hosts: ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'], lookup: (url) => `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url.replace('//music.', '//www.'))}` },
  { site: 'soundcloud', name: 'SoundCloud', hosts: ['soundcloud.com', 'www.soundcloud.com', 'm.soundcloud.com'], path: /^\/[\w-]+\/(?:sets\/)?[\w-]+$/, short: { host: 'on.soundcloud.com', path: /^\/[A-Za-z0-9]{4,40}$/ }, lookup: (url) => `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(url)}` },
  { site: 'apple', name: 'Apple Music', hosts: ['music.apple.com'], path: /^\/[a-z]{2}\/(?:song|album|playlist)\/.+/, keep: ['i'] },
  { site: 'jiosaavn', name: 'JioSaavn', hosts: ['www.jiosaavn.com', 'jiosaavn.com'], path: /^\/(?:song|album|featured)\/.+/ },
  { site: 'gaana', name: 'Gaana', hosts: ['gaana.com', 'www.gaana.com'], path: /^\/(?:song|album|playlist)\/.+/ },
];
export const SITE_NAMES = 'Spotify, YouTube, Apple Music, JioSaavn, Gaana or SoundCloud';
const LINK_MAX = 500;
const LOOKUP_MS = 3000;

const siteFor = (host) => SITES.find((x) => x.hosts.includes(host) || x.short?.host === host);

const refused = () => badRequest('SONG_LINK_UNKNOWN', `Use a song’s link from ${SITE_NAMES}`);

function youtube(u) {
  const id = u.hostname === 'youtu.be' ? u.pathname.slice(1) : u.pathname === '/watch' ? u.searchParams.get('v') : (u.pathname.match(/^\/shorts\/([\w-]+)$/)?.[1] ?? null);
  if (!/^[\w-]{11}$/.test(id ?? '')) throw refused();
  return `https://${u.hostname === 'music.youtube.com' ? 'music' : 'www'}.youtube.com/watch?v=${id}`;
}

/** The plain link to the song, without tracking parts, and its site. Throws SONG_LINK_UNKNOWN for anything else. */
export function songLink(raw) {
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    throw refused();
  }
  const site = siteFor(u.hostname);
  if (!site || !['https:', 'http:'].includes(u.protocol) || u.port || u.username || u.password) throw refused();
  if (site.site === 'youtube') return { site: 'youtube', url: youtube(u) };
  // The app's own share button gives a short link.
  if (!(u.hostname === site.short?.host ? site.short.path : site.path).test(u.pathname)) throw refused();
  const kept = (site.keep ?? []).filter((k) => /^\d{1,20}$/.test(u.searchParams.get(k) ?? '')).map((k) => `${k}=${u.searchParams.get(k)}`);
  const url = `https://${u.hostname}${u.pathname}${kept.length ? `?${kept.join('&')}` : ''}`;
  if (url.length > LINK_MAX) throw refused();
  return { site: site.site, url };
}

export const siteOf = (url) => siteFor(new URL(url).hostname);

/** YouTube names its artists' own channels "Arijit Singh - Topic". */
const artistOf = (author) => author.replace(/ - Topic$/, '').trim();

/** The song's name and artist, or nulls when the site doesn't say in time: the member types them instead. */
export async function lookUp(url, fetchImpl = fetch) {
  const site = siteOf(url);
  const nothing = { title: null, artist: null };
  if (!site?.lookup) return nothing;
  try {
    const res = await fetchImpl(site.lookup(url), { signal: AbortSignal.timeout(LOOKUP_MS), redirect: 'error' });
    if (!res.ok) return nothing;
    const { title, author_name: author } = await res.json();
    return { title: typeof title === 'string' ? title : null, artist: typeof author === 'string' ? artistOf(author) : null };
  } catch (err) {
    logger.warn({ err: err.message, site: site.site }, 'song name lookup failed');
    return nothing;
  }
}
