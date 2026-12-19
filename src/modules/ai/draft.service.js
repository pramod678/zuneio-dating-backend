import { prisma } from '../../common/prisma.js';
import { badRequest, forbidden } from '../../common/errors.js';
import { getSettings } from '../../common/settings.js';
import { requireFeature } from '../billing/billing.service.js';
import { decryptBody } from '../chat/message.codec.js';
import { cleanLines, pairFor, start, suggest, withoutContacts } from './ai.service.js';
import { draftPrompt } from './prompts.js';
import { reviewDraft } from './rules/draft.js';

/**
 * "Check my message": notes on what the member is about to send, and perhaps another way to put it. The draft is
 * never stored and never sent from here. With the AI provider on, only the member's own words go to it (they
 * agreed to that), not the other member's messages.
 */
export async function checkDraft(userId, matchId, draft, provider) {
  if ((await getSettings())['ai.draft_enabled'] !== 1) throw forbidden('DRAFT_OFF', 'This isn’t available at the moment');
  await requireFeature(userId, 'draftFeedback');
  const text = draft.trim();
  if (!text) throw badRequest('MSG_EMPTY', 'Write your message first');
  const settings = await start(userId);
  const p = await pairFor(userId, matchId);
  const max = settings['messages.max_length'];
  if ([...text].length > max) throw badRequest('MSG_TOO_LONG', `Messages can be up to ${max} characters`);

  const rows = await prisma.tbl_message.findMany({
    where: { conversation_id: p.conversationId, is_deleted: false, unsent_at: null, call_id: null, NOT: { hidden_for_user_ids: { has: userId } } },
    orderBy: { message_id: 'desc' },
    take: 20,
  });
  const theirLast = rows.findIndex((m) => m.sender_user_id !== userId);
  const unanswered = theirLast === -1 ? rows.length : theirLast;
  const last = rows[theirLast];
  const theyAsked = unanswered === 0 && last?.kind === 'text' && /[?؟]\s*$/.test(decryptBody(last) ?? '');

  const built = reviewDraft({ text, shared: p.shared, unanswered, theyAsked });
  const stops = built.notes.filter((n) => n.tone === 'stop');
  return suggest(
    {
      userId,
      feature: 'draft',
      subjects: [userId],
      settings,
      ai: draftPrompt({ draft: withoutContacts(text), shared: p.shared, unanswered, theyAsked }),
      accept: (o) => {
        const notes = o.notes.map((n) => ({ key: 'ai', tone: n.tone, text: cleanLines([n.text], 220, 1)[0] })).filter((n) => n.text);
        if (!notes.length) return null;
        // What must be left out never depends on the model noticing it.
        const all = [...stops, ...notes].slice(0, 4);
        return { verdict: stops.length ? 'stop' : all.some((n) => n.tone === 'tip') ? 'tip' : 'good', notes: all, suggestions: stops.length ? [] : cleanLines(o.rewrites, max, 2) };
      },
      rules: () => ({ ...built, suggestions: cleanLines(built.suggestions, max, 2) }),
    },
    provider,
  );
}
