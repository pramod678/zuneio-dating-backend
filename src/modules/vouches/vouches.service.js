import { prisma } from '../../common/prisma.js';
import { env } from '../../config/env.js';
import { randomToken, sha256 } from '../../common/crypto.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { analyzeMessage } from '../chat/chat.safety.js';
import { isOffensive } from '../chat/messageFilter.js';
import { notify } from '../notifications/notifications.service.js';
import { plain } from '../safety/safetyMail.js';
import { memberName } from '../safety/trustedContact.js';

/**
 * Friend vouch: a member shares a link, and a friend writes a few lines about them on a web page, without an
 * account. Nothing shows on the profile until the member says so, and the friend can take it back with the same
 * link at any time. Zuneio doesn't check who wrote it, and the profile says that it doesn't.
 */
export const RELATIONS = { friend: 'Friend', best_friend: 'Best friend', colleague: 'Colleague', family: 'Family', flatmate: 'Flatmate', classmate: 'Classmate' };
export const QUALITIES = ['Kind', 'Funny', 'Loyal', 'Good listener', 'Adventurous', 'Thoughtful', 'Calm', 'Generous', 'Curious', 'Reliable', 'Great cook', 'Always on time'];
export const QUALITIES_MAX = 3;
export const NAME_MAX = 40;
export const TEXT_MIN = 10;
/** Links waiting for an answer at once, and how long each works. */
const OPEN_MAX = 5;
const LINK_DAYS = 14;
/** Answered ones kept, shown or not. */
const KEEP_MAX = 20;
const DAY = 86_400_000;

const on = (s) => s['vouches.enabled'] === 1;
const requireOn = async () => {
  const s = await getSettings();
  if (!on(s)) throw forbidden('VOUCHES_OFF', 'This isn’t available at the moment');
  return s;
};

/** What others read on the profile. */
const shownView = (v) => ({ name: v.friend_name, relation: RELATIONS[v.relation] ?? 'Friend', qualities: v.qualities, text: v.body });
const ownView = (v) => ({ id: v.vouch_id, status: v.status, ...(v.status === 'invited' ? { expiresAt: v.expires_at } : { ...shownView(v), answeredAt: v.answered_at }), createdAt: v.created_date });

/** user_id → what friends wrote, for the profiles of `ids`. */
export async function vouchesOf(ids) {
  const s = await getSettings();
  if (!ids.length || !on(s)) return new Map();
  const rows = await ifMigrated(() => prisma.tbl_friend_vouch.findMany({ where: { user_id: { in: ids }, status: 'shown' }, orderBy: { vouch_id: 'asc' } }), []);
  const out = new Map();
  for (const v of rows) {
    const list = out.get(v.user_id) ?? [];
    if (list.length < s['vouches.shown_max']) out.set(v.user_id, [...list, shownView(v)]);
  }
  return out;
}

/** The member's own page: links that are out, what friends wrote, and what is on the profile. */
export async function myVouches(userId, now = new Date()) {
  const s = await getSettings();
  const rows = await prisma.tbl_friend_vouch.findMany({ where: { user_id: userId, NOT: { status: 'invited', expires_at: { lt: now } } }, orderBy: { vouch_id: 'desc' } });
  return {
    available: on(s),
    shownMax: s['vouches.shown_max'],
    canAsk: on(s) && rows.filter((v) => v.status === 'invited').length < OPEN_MAX && rows.filter((v) => v.status !== 'invited').length < KEEP_MAX,
    items: rows.map(ownView),
  };
}

/** For staff: what friends wrote that is on the profile, or was until staff removed it. */
export async function vouchesForStaff(userId) {
  const rows = await ifMigrated(() => prisma.tbl_friend_vouch.findMany({ where: { user_id: userId, status: { in: ['shown', 'removed'] } }, orderBy: { vouch_id: 'asc' } }), []);
  return rows.map((v) => ({ id: v.vouch_id, status: v.status, ...shownView(v) }));
}

export const vouchLink = (token) => `${env.PUBLIC_BASE_URL.replace(/\/$/, '')}/vouch/${token}`;

/** A link for one friend. It is shown once: only a hash of its key is kept. */
export async function askForVouch(user, now = new Date()) {
  await requireOn();
  await consume(`vouch:ask:${user.user_id}`, 10, 86_400, 'VOUCH_LIMIT', 'You’ve made a lot of links today. Try again tomorrow.');
  const token = randomToken();
  const row = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_041}::int, ${Number(user.user_id % 2147483647n)}::int)`;
    const [open, kept] = await Promise.all([
      tx.tbl_friend_vouch.count({ where: { user_id: user.user_id, status: 'invited', expires_at: { gt: now } } }),
      tx.tbl_friend_vouch.count({ where: { user_id: user.user_id, status: { not: 'invited' } } }),
    ]);
    if (open >= OPEN_MAX) throw conflict('VOUCH_WAITING', `${OPEN_MAX} friends haven’t answered yet. Cancel one of those links to make another.`);
    if (kept >= KEEP_MAX) throw conflict('VOUCH_FULL', 'Delete one of the ones you have to ask for another.');
    return tx.tbl_friend_vouch.create({ data: { user_id: user.user_id, token_hash: sha256(token), expires_at: new Date(now.getTime() + LINK_DAYS * DAY) } });
  });
  return { ...ownView(row), url: vouchLink(token) };
}

/** Puts one on the profile, or takes it off. */
export async function showVouch(userId, id, shown) {
  const s = shown ? await requireOn() : await getSettings();
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_041}::int, ${Number(userId % 2147483647n)}::int)`;
    const row = await tx.tbl_friend_vouch.findFirst({ where: { vouch_id: id, user_id: userId, status: { not: 'invited' } } });
    if (!row) throw notFound();
    if (row.status === 'removed') throw conflict('VOUCH_REMOVED', 'Our team removed this one, so it can’t be shown.');
    if (shown && row.status !== 'shown' && (await tx.tbl_friend_vouch.count({ where: { user_id: userId, status: 'shown' } })) >= s['vouches.shown_max']) {
      throw conflict('VOUCH_SHOWN_MAX', `Your profile shows up to ${s['vouches.shown_max']}. Hide one first.`);
    }
    return ownView(await tx.tbl_friend_vouch.update({ where: { vouch_id: id }, data: { status: shown ? 'shown' : 'hidden' } }));
  });
}

/** Cancels a link, or deletes what a friend wrote. */
export async function removeVouch(userId, id) {
  const r = await prisma.tbl_friend_vouch.deleteMany({ where: { vouch_id: id, user_id: userId } });
  if (!r.count) throw notFound();
}

// ─────────────────────────────────────────────── The friend's page (no account, only the link)

const byToken = (token) => prisma.tbl_friend_vouch.findUnique({ where: { token_hash: sha256(token) }, include: { user: { select: { is_deleted: true, banned_at: true } } } });

/** What the page shows: { member, status, ...what they wrote }, or null when the link is over. */
export async function vouchFor(token, now = new Date()) {
  const row = await byToken(token);
  if (!row || row.user.is_deleted || row.user.banned_at) return null;
  if (row.status === 'invited' && (row.expires_at <= now || !on(await getSettings()))) return null;
  return { member: await memberName(row.user_id), status: row.status, textMax: (await getSettings())['vouches.text_max'], ...(row.status === 'invited' ? {} : shownView(row)) };
}

/** The friend's text as it is kept, or an error that says what to change. */
export function cleanVouch(input, textMax) {
  const name = plain(input.name, NAME_MAX);
  const text = String(input.text ?? '').replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').trim();
  const length = [...text].length;
  const qualities = [...new Set([input.qualities ?? []].flat())];
  if (!/\p{L}/u.test(name)) throw badRequest('VOUCH_NAME', 'Enter your first name.');
  if (!Object.hasOwn(RELATIONS, input.relation ?? '')) throw badRequest('VOUCH_RELATION', 'Choose how you know each other.');
  if (qualities.some((q) => !QUALITIES.includes(q)) || qualities.length > QUALITIES_MAX) throw badRequest('VOUCH_QUALITIES', `Choose up to ${QUALITIES_MAX} words.`);
  if (length < TEXT_MIN) throw badRequest('VOUCH_SHORT', 'Write a sentence or two.');
  if (length > textMax) throw badRequest('VOUCH_LONG', `Keep it to ${textMax} characters. You have ${length}.`);
  if (isOffensive(text) || isOffensive(name)) throw badRequest('VOUCH_WORDS', 'Please leave out rude words.');
  // Strangers read it: no way to reach someone, and nothing about money.
  if (analyzeMessage(text).length || analyzeMessage(name).length) throw badRequest('VOUCH_CONTACT', 'Please leave out links, phone numbers, social accounts and anything about money.');
  if (input.sure !== 'yes') throw badRequest('VOUCH_SURE', 'Tick the box to confirm.');
  return { friend_name: name, relation: input.relation, qualities: QUALITIES.filter((q) => qualities.includes(q)), body: text };
}

/** Saves it once. The member decides whether it shows. */
export async function writeVouch(token, input, now = new Date()) {
  const s = await requireOn();
  const row = await byToken(token);
  if (!row || row.user.is_deleted || row.user.banned_at) return null;
  const data = cleanVouch(input, s['vouches.text_max']);
  const { count } = await prisma.tbl_friend_vouch.updateMany({ where: { vouch_id: row.vouch_id, status: 'invited', expires_at: { gt: now } }, data: { ...data, status: 'waiting', answered_at: now } });
  if (count) {
    await notify(row.user_id, { category: 'account', title: 'A friend wrote about you', body: 'Read it and choose whether it shows on your profile.', deepLink: 'zuneio://vouches' });
  }
  return vouchFor(token, now);
}

/** The friend takes it back: it is gone, from the profile too. */
export async function withdrawVouch(token) {
  const r = await prisma.tbl_friend_vouch.deleteMany({ where: { token_hash: sha256(token), status: { not: 'invited' } } });
  return r.count > 0;
}

/** Scheduled: links nobody answered. */
export async function vouchesSweep(now = new Date()) {
  return { links: (await prisma.tbl_friend_vouch.deleteMany({ where: { status: 'invited', expires_at: { lt: now } } })).count };
}

/** For the member's copy of their data, and for staff. */
export const vouchRecord = (v) => ({ status: v.status, ...(v.status === 'invited' ? {} : { ...shownView(v), writtenAt: v.answered_at }) });
