import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { env } from '../../config/env.js';
import { esc, htmlPage } from '../../common/htmlPage.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { prisma } from '../../common/prisma.js';
import { consume } from '../../common/rateLimit.js';
import { normalizeCode, spacedCode } from './growth.service.js';

/**
 * /i/<code>: what a shared invite link opens, with the picture and text WhatsApp, Facebook and others preview.
 * It shows the code it was given and never says whether that code exists, so codes can't be probed here.
 */
export const invitePageRouter = Router();

const CARD = fileURLToPath(new URL('./invite-card.jpg', import.meta.url));
const PLAY_STORE = 'https://play.google.com/store/apps/details?id=com.zuneio.dating';
const STORES = { android: 'Get it on Google Play', ios: 'Download on the App Store' };

/** The store pages staff entered for the newest live version of each platform. */
async function storeLinks() {
  const rows = await ifMigrated(
    () => prisma.tbl_app_release.findMany({ where: { is_live: true }, orderBy: { release_id: 'desc' }, distinct: ['platform'], select: { platform: true, store_url: true } }),
    [],
  );
  const links = Object.fromEntries(rows.map((r) => [r.platform, r.store_url]));
  return { android: links.android ?? PLAY_STORE, ios: links.ios };
}

// Other sites show it in link previews, which helmet's default policy for this header would block.
invitePageRouter.get('/card.jpg', (req, res) => res.set({ 'Cache-Control': 'public, max-age=86400', 'Cross-Origin-Resource-Policy': 'cross-origin' }).sendFile(CARD));

invitePageRouter.get('/:code', async (req, res) => {
  await consume(`invite:page:${req.ip}`, 300, 3600);
  const code = normalizeCode(req.params.code);
  if (code.length < 4 || code.length > 20) {
    return res.status(404).type('html').send(htmlPage('This link isn’t complete', '<p>Ask your friend to send the invite again.</p>'));
  }
  const links = await storeLinks();
  const title = 'You’re invited to Zuneio';
  const about = `A dating app for meeting someone real. Join with my invite code ${spacedCode(code)}.`;
  const base = env.PUBLIC_BASE_URL.replace(/\/$/, '');
  const tag = (property, content) => `<meta property="${property}" content="${esc(content)}">`;
  const head = [
    '<meta name="robots" content="noindex">',
    `<meta name="description" content="${esc(about)}">`,
    '<meta name="twitter:card" content="summary_large_image">',
    tag('og:type', 'website'),
    tag('og:site_name', 'Zuneio'),
    tag('og:title', title),
    tag('og:description', about),
    tag('og:url', `${base}/i/${code}`),
    tag('og:image', `${base}/i/card.jpg`),
    tag('og:image:width', '1200'),
    tag('og:image:height', '630'),
  ].join('');
  const buttons = Object.entries(STORES).filter(([p]) => links[p]).map(([p, label]) => `<a class="button main" href="${esc(links[p])}" rel="noopener">${label}</a>`);
  const body = `<img src="/i/card.jpg" width="1200" height="630" alt="" style="height:auto">
<p>A friend uses Zuneio, a dating app, and thinks you might like it too.</p>
<p>Enter this code when you sign up:</p><p class="code">${esc(spacedCode(code))}</p>${buttons.join('')}
<p class="soft" style="margin:18px 0 0">You must be 18 or older. Your friend isn’t told who joined.</p>`;
  return res.set('Cache-Control', 'public, max-age=300').type('html').send(htmlPage(title, body, head));
});
