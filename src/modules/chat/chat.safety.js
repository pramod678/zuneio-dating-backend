import { prisma } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';
import { audit } from '../../common/audit.js';
import { sha256 } from '../../common/crypto.js';
import { metrics } from '../../common/metrics.js';
import { getSettings } from '../../common/settings.js';
import { dueAtFor, OPEN_CASE_STATUSES } from '../safety/safety.service.js';

/**
 * Rules-based chat safety signals (FR-MSG-07, FR-SAFE-10). They never block a message by
 * themselves: they drive in-chat warnings for the recipient and, when they repeat, open a
 * moderation case for human review. Rules are deliberately transparent so they can be
 * tuned against real reports.
 */

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"]+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|in|io|me|ly|co|xyz|app|link|info|biz|site|online|top|club|shop|live|vip)\b(?:\/[^\s<>"]*)?/gi;
const SHORTENERS = new Set([
  'bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'is.gd', 'cutt.ly', 'rb.gy', 'ow.ly', 'tiny.cc', 'shorturl.at', 'rebrand.ly', 't.ly', 'shorte.st',
]);
const PAYMENT_RE = new RegExp(
  [
    '\\b(?:upi|gpay|google ?pay|phone ?pe|paytm|bhim|ifsc|western union|moneygram)\\b',
    '\\bbank (?:account|details|transfer)\\b',
    '\\b(?:send|transfer|lend|need) (?:me )?(?:some )?(?:money|cash|funds|rs\\.?|inr|rupees)\\b',
    '\\bgift ?cards?\\b',
    '\\b(?:crypto(?:currency)?|bitcoin|btc|usdt|ethereum|forex)\\b',
    '\\b(?:investment|trading) (?:plan|opportunity|platform|returns?|profits?)\\b',
    '\\b(?:customs|hospital|visa|flight) (?:fees?|charges?|bills?)\\b',
    '₹\\s?\\d',
  ].join('|'),
  'i',
);
const CODE_RE = /\b(?:otp|one[- ]time (?:password|code)|verification code|cvv)\b|\b(?:send|share|tell|give|forward) (?:me )?(?:the |that |your )?(?:code|pin)\b/i;
const CONTACT_RE = /(?:\+?\d[\s-]?){10,13}|\b[\w.+-]+@[\w-]+\.[\w.]{2,}\b|\b(?:whats ?app|telegram|snap(?:chat)?|insta(?:gram)?|wechat|kik)\b/i;

/** Flags that count towards automatic escalation. */
const SCAM_FLAGS = new Set(['payment_request', 'code_request', 'suspicious_link', 'mass_messaging']);

function linkFlags(text) {
  const links = text.match(URL_RE) ?? [];
  if (!links.length) return [];
  const suspicious = links.some((raw) => {
    let host;
    try {
      host = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`).hostname.toLowerCase();
    } catch {
      return true;
    }
    return SHORTENERS.has(host) || host.startsWith('xn--') || host.includes('.xn--') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^http:\/\//i.test(raw);
  });
  return suspicious ? ['external_link', 'suspicious_link'] : ['external_link'];
}

/** Safety flags for a message body, in a stable order. */
export function analyzeMessage(text) {
  const flags = [...linkFlags(text)];
  if (PAYMENT_RE.test(text)) flags.push('payment_request');
  if (CODE_RE.test(text)) flags.push('code_request');
  if (CONTACT_RE.test(text.replace(URL_RE, ' '))) flags.push('contact_sharing');
  return flags;
}

const WARNINGS = [
  ['code_request', 'Never share codes sent to your phone. Zuneio will never ask for them, and nor should a match.'],
  ['payment_request', 'Be careful: never send money, gift cards or crypto to someone you have not met in person.'],
  ['suspicious_link', 'This link may not be safe. Do not enter passwords or payment details.'],
  ['external_link', 'Links open outside Zuneio. Only open ones you trust.'],
];

/** The in-chat warning shown to the recipient of a flagged message, if any. */
export function warningFor(flags) {
  return WARNINGS.find(([flag]) => flags.includes(flag))?.[1] ?? null;
}

/**
 * Mass-messaging check: the same long text sent into many conversations within an hour is
 * refused and counted as a signal. Short greetings ("hi!") are normal and ignored.
 * Returns true when the send must be refused.
 */
export async function isMassMessage(userId, conversationId, normalized, limit) {
  if (normalized.length < 20) return false;
  const key = `msg:dup:${userId}:${sha256(normalized.toLowerCase()).slice(0, 32)}`;
  const results = await redis.multi().sadd(key, String(conversationId)).scard(key).expire(key, 3600, 'NX').exec();
  return results[1][1] > limit;
}

/**
 * Records scam signals for a sender and escalates to the moderation queue once they repeat
 * (FR-SAFE-10, SRS §3.5 "auto-flagged cases are prioritized"). Message text never leaves
 * the encrypted store: the case carries counts only.
 */
export async function recordSignals(userId, conversationId, messageId, flags) {
  const hits = flags.filter((f) => SCAM_FLAGS.has(f));
  if (!hits.length) return null;

  const now = Date.now();
  const key = `scam:signals:${userId}`;
  await redis
    .multi()
    .zadd(key, now, `${messageId}|${conversationId}|${hits.join(',')}`)
    .zremrangebyscore(key, 0, now - 86_400_000)
    .expire(key, 86_400)
    .exec();
  const events = await redis.zrange(key, 0, -1);
  const threshold = (await getSettings())['scam.escalation_threshold'];
  if (events.length < threshold) return null;

  const counts = {};
  const conversations = new Set();
  for (const e of events) {
    const [, conv, list] = e.split('|');
    conversations.add(conv);
    for (const f of list.split(',')) counts[f] = (counts[f] ?? 0) + 1;
  }
  const signals = { window: '24h', messages: events.length, conversations: conversations.size, flags: counts, updatedAt: new Date(now).toISOString() };

  const PRIORITY = 2; // scam and fraud: within 24 hours (SRS §3.5)
  const kase = await prisma.$transaction(async (tx) => {
    // Same lock as member reports, so a report and an escalation never open two cases.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${7_206_002}::int, ${Number(BigInt(userId) % 2147483647n)}::int)`;
    const open = await tx.tbl_moderation_case.findFirst({
      where: { subject_user_id: BigInt(userId), status: { in: OPEN_CASE_STATUSES } },
      orderBy: { priority: 'asc' },
    });
    const c = open
      ? await tx.tbl_moderation_case.update({ where: { case_id: open.case_id }, data: { signals } })
      : await tx.tbl_moderation_case.create({
          data: { subject_user_id: BigInt(userId), case_type: 'scam', priority: PRIORITY, status: 'open', origin: 'automated', signals, due_at: dueAtFor(PRIORITY) },
        });
    if (!open) {
      await audit({ actorType: 'system', action: 'case.auto_escalated', objectType: 'moderation_case', objectId: c.case_id, metadata: signals }, tx);
    }
    return { case: c, created: !open };
  });
  if (kase.created) metrics.casesAutoEscalated.inc();
  return kase;
}
