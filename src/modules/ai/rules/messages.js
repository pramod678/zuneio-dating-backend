import { lower, shuffled } from './text.js';

const pick = (items, n, random) => shuffled(items, random).slice(0, n);

/**
 * Openers for a chat nobody has started. `templates` are the staff-managed icebreakers ({interest}, {prompt}).
 * Facts about the other member come from their public profile only.
 */
export function openerIdeas({ shared, theirs, prompts, templates }, { random } = {}) {
  const mine = new Set(shared);
  const unshared = theirs.filter((i) => !mine.has(i));
  const fill = (t) => t.replace('{interest}', () => lower(pick(shared, 1, random)[0])).replace('{prompt}', () => pick(prompts, 1, random)[0]);
  const specific = [
    ...shared.map((i) => `We both like ${lower(i)}. What got you into it?`),
    ...prompts.map((p) => `Your answer to “${p}” caught my eye. What’s the story behind it?`),
    ...unshared.map((i) => `I’d love to know more about ${lower(i)}. Where should a beginner start?`),
  ];
  const general = templates.filter((t) => (!t.includes('{interest}') || shared.length) && (!t.includes('{prompt}') || prompts.length)).map(fill);
  return [...new Set([...pick(specific, 3, random), ...pick(general, 3, random)])].slice(0, 5);
}

const GREETING = /^(?:hi+|hey+|hello+|hiya|namaste|good (?:morning|afternoon|evening))\b[\s!.,?]*(?:there|how are you|how’s it going|how's it going)?[\s!.?]*$/i;
const MEETING = /\b(?:meet(?: up)?|coffee|dinner|lunch|brunch|movie|this weekend|are you free|hang ?out|grab a|go out)\b/i;
const RISKY = new Set(['payment_request', 'code_request', 'suspicious_link']);

const REPLIES = {
  risky: [
    'Sorry, that’s something I never do with people I haven’t met. Hope you understand.',
    'I’d rather keep things here on Zuneio for now.',
    'That’s not something I’m comfortable with.',
  ],
  greeting: ['Hey! How’s your week going?', 'Hi! What’s been the best part of your day?', 'Hey, good to hear from you. What are you up to this weekend?'],
  meeting: ['I’d like that. What day works for you?', 'Sounds fun! Somewhere public and easy to get to?', 'I’d rather chat a little longer first, if that’s okay with you.', 'How about a quick video call first?'],
  question: ['Good question! Let me think… What about you?', 'Ha, that’s a fun one. What made you ask?', 'Honestly, it depends on the day. How about you?'],
  statement: ['That sounds great. How did that come about?', 'I’d love to hear more about that.', 'Ha, I like that. What happened next?', 'Really? Tell me more!'],
};

/**
 * Ideas for answering the latest message: { kind, suggestions }. `flags` are the chat safety flags of the other
 * member's recent messages (see chat.safety.js); asking for money or codes gets ways to say no.
 */
export function replyIdeas({ lastFromThem, flags = [], shared }, { random } = {}) {
  const text = lastFromThem?.trim() ?? '';
  const kind = flags.some((f) => RISKY.has(f)) ? 'risky' : GREETING.test(text) ? 'greeting' : MEETING.test(text) ? 'meeting' : /\?\s*$/.test(text) ? 'question' : 'statement';
  const named = kind === 'risky' ? null : shared.find((i) => text.toLowerCase().includes(i.toLowerCase()));
  const extra = named ? [`You mentioned ${lower(named)}. What’s your favourite thing about it?`] : kind === 'greeting' && shared.length ? [`Hey! I saw you’re into ${lower(pick(shared, 1, random)[0])} too. Done any lately?`] : [];
  return { kind, suggestions: [...extra, ...pick(REPLIES[kind], 3, random)].slice(0, 4) };
}
