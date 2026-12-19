import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { openText, sealText } from '../../common/crypto.js';
import { badRequest, forbidden } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { getSettings } from '../../common/settings.js';
import { analyzeMessage } from './chat.safety.js';
import { OFFENSIVE } from './offensiveWords.js';

/**
 * Unwanted message filter: a member chooses what they would rather not be shown without asking (rude words,
 * money and codes, contact details and links, words of their own). It is applied when messages are read and
 * nothing is stored on the message, so switching it off brings everything back. A matching message arrives
 * marked `filtered`: the app covers it with "Show", the inbox doesn't quote it and no notification goes out.
 * The sender is never told, and reporting, warnings and automatic safety checks work as before.
 */
export const WORDS_MAX = 50;
export const WORD_LENGTH = [2, 40];
export const HIDDEN_PREVIEW = 'Message hidden by your filter';

const FLAG_GROUPS = [
  ['money', ['payment_request', 'code_request']],
  ['contact', ['contact_sharing', 'external_link', 'suspicious_link']],
];
const EMPTY = Object.freeze({ offensive: false, money: false, contact: false, words: [] });

const context = (userId) => `message-filter:${userId}`;

/** "F.u.u.u.c.k" and "b1tch" are written to get past word lists. Applied to the text, not to members' own words. */
const LOOKALIKE = { '@': 'a', 0: 'o', 1: 'i', 3: 'e', $: 's' };
export const plain = (text) => text.normalize('NFKC').toLowerCase();
const disguised = (text) => plain(text).replace(/[@013$]/g, (c) => LOOKALIKE[c]).replace(/(\p{L})\1{2,}/gu, '$1');

const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whole words only: "class" is not "ass". Marks count as letters, so Hindi and Gujarati words end where they should. */
export function wordsPattern(words) {
  const parts = words.map((w) => (w.endsWith('*') ? `${escape(w.slice(0, -1))}[\\p{L}\\p{M}]*` : escape(w)).replace(/ /g, '\\s+'));
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${parts.join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'u');
}
const OFFENSIVE_RE = wordsPattern(OFFENSIVE.map((w) => w.normalize('NFKC')));
/** Rude words, also when written to get past a word list. */
export const isOffensive = (text) => OFFENSIVE_RE.test(plain(text)) || OFFENSIVE_RE.test(disguised(text));

function read(row) {
  if (!row) return { ...EMPTY };
  try {
    return { ...EMPTY, ...JSON.parse(openText(row.rules_enc, context(row.user_id))) };
  } catch (err) {
    logger.error({ err, userId: row.user_id.toString() }, 'message filter could not be read');
    return { ...EMPTY };
  }
}

const inUse = (r) => r.offensive || r.money || r.contact || r.words.length > 0;

/** The member's filter ready to test text with, or null when there is nothing to hide. */
export async function filterFor(userId) {
  if ((await getSettings())['messages.filter_enabled'] !== 1) return null;
  const rules = read(await ifMigrated(() => prisma.tbl_message_filter.findUnique({ where: { user_id: userId } }), null));
  return inUse(rules) ? { ...rules, pattern: rules.words.length ? wordsPattern(rules.words) : null } : null;
}

/** Why this text is hidden: words, offensive, money or contact. Null when it isn't. */
export function filterReason(filter, text) {
  if (!filter || !text) return null;
  if (filter.pattern?.test(plain(text))) return 'words';
  if (filter.offensive && isOffensive(text)) return 'offensive';
  if (!filter.money && !filter.contact) return null;
  const flags = analyzeMessage(text);
  return FLAG_GROUPS.find(([rule, hits]) => filter[rule] && hits.some((f) => flags.includes(f)))?.[0] ?? null;
}

/** Marks an incoming message view (chat.service.js) the member's filter hides. Their own messages never are. */
export function applyFilter(view, filter) {
  if (!filter) return view;
  const out = { ...view };
  if (!view.mine && !view.call) out.filtered = filterReason(filter, view.body);
  // A quote of something the other member wrote would otherwise show it after all.
  if (view.replyTo && !view.replyTo.mine && filterReason(filter, view.replyTo.preview)) out.replyTo = { ...view.replyTo, preview: HIDDEN_PREVIEW };
  return out;
}

// ─────────────────────────────────────────────── Settings screen

const settingsView = (rules) => ({ offensive: rules.offensive, money: rules.money, contact: rules.contact, words: rules.words, wordsMax: WORDS_MAX });

export async function messageFilter(userId) {
  return settingsView(read(await ifMigrated(() => prisma.tbl_message_filter.findUnique({ where: { user_id: userId } }), null)));
}

export async function saveMessageFilter(userId, { offensive, money, contact, words }) {
  if ((await getSettings())['messages.filter_enabled'] !== 1) throw forbidden('FILTER_OFF', 'The message filter isn’t available at the moment');
  const clean = [...new Set(words.map((w) => plain(w).replace(/\s+/g, ' ').replace(/\*+$/, '').trim()).filter(Boolean))];
  const [min, max] = WORD_LENGTH;
  if (clean.some((w) => [...w].length < min || [...w].length > max)) throw badRequest('VALIDATION_FAILED', `Use words of ${min} to ${max} letters`);
  if (clean.length > WORDS_MAX) throw badRequest('VALIDATION_FAILED', `You can add up to ${WORDS_MAX} words`);
  const rules = { offensive, money, contact, words: clean };
  if (!inUse(rules)) {
    await prisma.tbl_message_filter.deleteMany({ where: { user_id: userId } });
  } else {
    const rulesEnc = sealText(JSON.stringify(rules), context(userId));
    await prisma.tbl_message_filter.upsert({ where: { user_id: userId }, create: { user_id: userId, rules_enc: rulesEnc }, update: { rules_enc: rulesEnc } });
  }
  return settingsView(rules);
}

/** For the member's copy of their data. */
export const filterForExport = (row) => (row ? settingsView(read(row)) : null);
