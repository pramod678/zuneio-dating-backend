import { prisma } from '../../common/prisma.js';
import { logger } from '../../common/logger.js';
import { badRequest, forbidden, notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { aiProvider, errorReporter } from '../../providers/index.js';
import { isGranted } from '../account/consents.service.js';
import { analyzeMessage } from '../chat/chat.safety.js';
import { isVideo } from '../chat/chat.cards.js';
import { decryptBody } from '../chat/message.codec.js';
import { PUBLIC_PROFILE_INCLUDE } from '../profiles/profile.serializer.js';
import { bioPrompt, datesPrompt, openerPrompt, replyPrompt } from './prompts.js';
import { bioIdeas } from './rules/bios.js';
import { dateIdeas } from './rules/dates.js';
import { openerIdeas, replyIdeas } from './rules/messages.js';

/**
 * Writing help and ideas. Two engines behind one interface:
 *
 * - `rules`: built in, free, on this server; always available.
 * - the AI provider (AI_PROVIDER=anthropic): used only when every member whose words would be sent has agreed
 *   (consent `ai_assistant`) and the month's budget isn't spent. Any failure falls back to the rules.
 *
 * Suggestions are only ever shown to the member who asked. Nothing is sent, saved to a profile or posted
 * until they choose to. Names, photos, contact details and locations never go to the provider.
 */
const REPLY_CONTEXT = 12;

const monthStart = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

export async function monthCostMicros() {
  const sum = await prisma.tbl_ai_usage.aggregate({ where: { created_date: { gte: monthStart() } }, _sum: { cost_micros: true } });
  return Number(sum._sum.cost_micros ?? 0);
}

async function mayUseProvider(provider, subjects, s) {
  if (!provider) return false;
  const agreed = await Promise.all(subjects.map((id) => isGranted(id, 'ai_assistant')));
  if (!agreed.every(Boolean)) return false;
  return (await monthCostMicros()) < s['ai.monthly_budget_usd'] * 1_000_000;
}

const record = (row) => prisma.tbl_ai_usage.create({ data: row }).catch((err) => logger.error({ err }, 'usage could not be recorded'));

export async function start(userId) {
  const s = await getSettings();
  if (s['ai.enabled'] !== 1) throw forbidden('AI_OFF', 'Ideas are switched off at the moment');
  await consume(`ai:day:${userId}`, s['ai.daily_requests'], 86_400, 'AI_DAILY_LIMIT', 'You’ve used all your ideas for today. Try again tomorrow.');
  return s;
}

/**
 * Runs one request. `ai` is { system, input, schema }, `accept(output)` turns the model's answer into a checked
 * result (null = not usable) and `rules()` gives the built-in one. Returns { source: 'ai' | 'rules', ...result }.
 */
export async function suggest({ userId, feature, subjects, ai, accept, rules, settings }, provider = aiProvider) {
  if (await mayUseProvider(provider, subjects, settings)) {
    const began = Date.now();
    const row = (status, usage = {}) =>
      record({
        user_id: userId, feature, engine: provider.name, model: usage.model ?? provider.model, status,
        input_tokens: usage.inputTokens ?? 0, output_tokens: usage.outputTokens ?? 0, cost_micros: usage.costMicros ?? 0, duration_ms: Date.now() - began,
      });
    try {
      const answer = await provider.generate(ai);
      const result = accept(answer.output);
      await row(result ? 'ok' : 'failed', answer);
      if (result) return { source: 'ai', ...result };
    } catch (err) {
      const refused = err.name === 'AiRefused' || err.message === 'declined';
      await row(refused ? 'refused' : 'failed', err.usage);
      if (!refused) errorReporter.capture(err, { kind: 'ai_request', feature });
    }
  }
  const result = rules();
  await record({ user_id: userId, feature, engine: 'rules', status: 'ok' });
  return { source: 'rules', ...result };
}

/** Drops anything a suggestion must never contain (links, contact details, payment or code talk) and tidies the rest. */
export function cleanLines(lines, max, limit) {
  const seen = new Set();
  return lines
    .map((l) => l.trim().replace(/^["“]+|["”]+$/g, '').trim())
    .filter((l) => l && [...l].length <= max && analyzeMessage(l).length === 0 && !seen.has(l.toLowerCase()) && seen.add(l.toLowerCase()))
    .slice(0, limit);
}

// Contact details people write in their own texts stay here: "call me on 98…" becomes "call me on […]".
const CONTACTS = /\+?\d(?:[\s-]?\d){7,13}|\b[\w.+-]+@[\w-]+(?:\.[\w.]{2,})?\b|(?<!\w)@\w{3,}|\b(?:https?:\/\/|www\.)\S+/gi;
export const withoutContacts = (text) => text.replace(CONTACTS, '[…]');

const interestsOf = (u) => u.interests.map((i) => ({ id: i.interest_id, name: i.interest.name, category: i.interest.category }));
const profileOf = (userId) => prisma.tbl_user_master.findUnique({ where: { user_id: userId }, include: PUBLIC_PROFILE_INCLUDE });
const promptsOf = (u) => u.prompt_answers.filter((a) => a.moderation_status === 'approved').map((a) => ({ prompt: a.prompt.prompt_text, answer: withoutContacts(a.answer_text) }));

// ─────────────────────────────────────────────── About me

export async function writeBio(userId, { tone, note }, provider) {
  const settings = await start(userId);
  const u = await profileOf(userId);
  const facts = { interests: interestsOf(u).map((i) => i.name), intent: u.preference?.intent ?? null, profession: u.profile.profession };
  if (!facts.interests.length && !note) throw badRequest('AI_NEEDS_DETAILS', 'Pick a few interests first, or write one line about yourself to start from');
  const max = settings['profile.bio_max'];
  return suggest(
    {
      userId,
      feature: 'bio',
      subjects: [userId],
      settings,
      ai: bioPrompt({ facts: { ...facts, prompts: promptsOf(u) }, tone, note: note ? withoutContacts(note) : '', max }),
      accept: (o) => {
        const suggestions = cleanLines(o.suggestions, max, 3);
        return suggestions.length ? { suggestions } : null;
      },
      rules: () => ({ suggestions: cleanLines(bioIdeas(facts, { tone, note: note ? withoutContacts(note) : '', max }), max, 3) }),
    },
    provider,
  );
}

// ─────────────────────────────────────────────── In a chat

/** The active match `matchId` seen from `me`: both profiles and what they share. */
export async function pairFor(me, matchId) {
  const match = await prisma.tbl_match_master.findFirst({
    where: { match_id: matchId, status: 'active', OR: [{ user_low_id: me }, { user_high_id: me }] },
    include: { conversation: true },
  });
  if (!match?.conversation?.is_open) throw notFound();
  const otherId = match.user_low_id === me ? match.user_high_id : match.user_low_id;
  const [mine, theirs] = await Promise.all([profileOf(me), profileOf(otherId)]);
  const a = interestsOf(mine);
  const b = interestsOf(theirs);
  const ids = new Set(a.map((i) => i.id));
  return { otherId, conversationId: match.conversation.conversation_id, theirs, a, b, shared: b.filter((i) => ids.has(i.id)).map((i) => i.name) };
}

/** Openers for an empty chat, replies once the other member has written. */
export async function messageIdeas(userId, matchId, provider) {
  const settings = await start(userId);
  const p = await pairFor(userId, matchId);
  const max = Math.min(settings['messages.max_length'], 300);
  const rows = await prisma.tbl_message.findMany({
    where: { conversation_id: p.conversationId, is_deleted: false, unsent_at: null, call_id: null, NOT: { hidden_for_user_ids: { has: userId } } },
    orderBy: { message_id: 'desc' },
    take: REPLY_CONTEXT,
  });
  const recent = rows.reverse().map((m) => ({ mine: m.sender_user_id === userId, text: m.kind === 'text' && !isVideo(m) ? decryptBody(m) : null, kind: isVideo(m) ? 'video' : m.kind, flags: m.safety_flags }));
  const fromThem = recent.filter((m) => !m.mine);
  const accept = (o) => {
    const suggestions = cleanLines(o.suggestions, max, 4);
    return suggestions.length ? { suggestions } : null;
  };

  if (!fromThem.length) {
    const prompts = promptsOf(p.theirs);
    const templates = (await prisma.tbl_icebreaker_master.findMany({ where: { is_activated: true, is_deleted: false } })).map((t) => t.template);
    return {
      kind: 'opener',
      ...(await suggest(
        {
          userId,
          feature: 'opener',
          subjects: [userId, p.otherId],
          settings,
          ai: openerPrompt({ shared: p.shared, them: { interests: p.b.map((i) => i.name), bio: p.theirs.profile.bio && withoutContacts(p.theirs.profile.bio), prompts } }),
          accept,
          rules: () => ({ suggestions: openerIdeas({ shared: p.shared, theirs: p.b.map((i) => i.name), prompts: prompts.map((x) => x.prompt), templates }) }),
        },
        provider,
      )),
    };
  }

  const last = fromThem.at(-1);
  return {
    kind: 'reply',
    ...(await suggest(
      {
        userId,
        feature: 'reply',
        subjects: [userId, p.otherId],
        settings,
        ai: replyPrompt({ shared: p.shared, messages: recent.map((m) => ({ from: m.mine ? 'me' : 'them', text: m.text ? withoutContacts(m.text) : `[${m.kind}]` })) }),
        accept,
        // The last few of their messages: "send me the code" followed by "please?" is still a request for a code.
        rules: () => ({ suggestions: replyIdeas({ lastFromThem: last.text ?? '', flags: fromThem.slice(-3).flatMap((m) => m.flags), shared: p.shared }).suggestions }),
      },
      provider,
    )),
  };
}

export async function dateSuggestions(userId, matchId, provider) {
  const settings = await start(userId);
  const p = await pairFor(userId, matchId);
  const result = await suggest(
    {
      userId,
      feature: 'dates',
      subjects: [userId, p.otherId],
      settings,
      ai: datesPrompt({ mine: p.a.map((i) => i.name), theirs: p.b.map((i) => i.name) }),
      accept: (o) => {
        const safe = (t, max) => cleanLines([t], max, 1)[0];
        const ideas = o.ideas.map((i) => ({ title: safe(i.title, 80), activity: i.activity, tip: safe(i.tip, 160), why: safe(i.why, 90) })).filter((i) => i.title && i.tip && i.why);
        return ideas.length ? { ideas: ideas.slice(0, 4) } : null;
      },
      rules: () => ({ ideas: dateIdeas({ a: p.a, b: p.b }) }),
    },
    provider,
  );
  return { ...result, safety: 'Meet somewhere public, tell a friend where you’ll be, and get there and back on your own.' };
}
