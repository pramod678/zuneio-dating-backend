import { env } from '../../config/env.js';

/**
 * GIPHY adapter for GIFs in chat. Only GIFs rated pg-13 or milder are offered or accepted, and a GIF
 * is looked up again by ID when sent, so a client can't pass off any other URL as a GIF. The app loads
 * the images from GIPHY's CDN and shows "Powered by GIPHY", as GIPHY's terms require.
 *
 *   attribution              the credit line the picker must show
 *   enabled()                → boolean
 *   trending(offset)         → { items: Gif[], next: number | null }
 *   search(query, offset)    → { items: Gif[], next: number | null }
 *   get(id)                  → Gif | null
 *   Gif = { provider: 'giphy', id, title, url, stillUrl, width, height }
 */
const API = 'https://api.giphy.com/v1/gifs';
const RATING = 'pg-13';
const ALLOWED_RATINGS = new Set(['g', 'pg', 'pg-13']);
const PAGE = 24;

const fromGiphyCdn = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'giphy.com' || u.hostname.endsWith('.giphy.com'));
  } catch {
    return false;
  }
};

function toGif(g) {
  const img = g?.images?.fixed_width;
  const still = g?.images?.fixed_width_still;
  const url = img?.webp || img?.url;
  if (!g?.id || !url || !fromGiphyCdn(url) || !ALLOWED_RATINGS.has(g.rating)) return null;
  return {
    provider: 'giphy',
    id: String(g.id),
    title: String(g.title ?? '').slice(0, 140),
    url,
    stillUrl: still?.url && fromGiphyCdn(still.url) ? still.url : null,
    width: Number(img.width) || 200,
    height: Number(img.height) || 200,
  };
}

export const giphy = {
  attribution: 'Powered by GIPHY',
  /** Replaceable in tests. */
  key: env.GIPHY_API_KEY ?? null,
  async fetchJson(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GIPHY ${res.status}`);
    return res.json();
  },

  enabled() {
    return Boolean(this.key);
  },

  async list(path, params, offset = 0) {
    const qs = new URLSearchParams({ api_key: this.key, limit: String(PAGE), offset: String(offset), rating: RATING, bundle: 'messaging_non_clips', ...params });
    const body = await this.fetchJson(`${API}/${path}?${qs}`);
    const items = (body?.data ?? []).map(toGif).filter(Boolean);
    const total = body?.pagination?.total_count ?? 0;
    const next = offset + PAGE < Math.min(total, 500) ? offset + PAGE : null;
    return { items, next };
  },

  trending(offset) {
    return this.list('trending', {}, offset);
  },

  search(query, offset) {
    return this.list('search', { q: query, lang: 'en' }, offset);
  },

  async get(id) {
    const qs = new URLSearchParams({ api_key: this.key, rating: RATING });
    const body = await this.fetchJson(`${API}/${encodeURIComponent(id)}?${qs}`);
    return body ? toGif(body.data) : null;
  },
};
