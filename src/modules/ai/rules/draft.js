import { analyzeMessage } from '../../chat/chat.safety.js';
import { isOffensive } from '../../chat/messageFilter.js';
import { lower, sentence } from './text.js';

/**
 * "Check my message": what a friend might say before the member sends it. Plain rules about the text itself,
 * never about the person it is for. `stop` is something to leave out, `tip` would make it easier to answer.
 * Nothing is refused here: whether and what to send stays the member's choice.
 */
const GREETING = /^(?:hi+|hey+|hello+|hiya|yo|sup|what'?s up|wass?up|namaste|namaskar|kem cho|kaise ho|good (?:morning|afternoon|evening|night)|gm|gn)(?:[\s,]+(?:there|dear|how are you|how r u|how’s it going|how's it going))?[\s!.,?😊👋🙂]*$/iu;
const PRESSURE =
  /\b(?:why (?:aren['’]?t|are|don['’]?t|didn['’]?t|r) (?:you|u)(?: not)? (?:repl|answer|respond|text|talk)\w*|(?:reply|answer|respond|text)(?: to)? me\b|reply (?:fast|now|asap|quickly)|(?:are )?(?:you|u) (?:are )?ignoring|ignoring me|seen (?:it )?(?:and|but) no(?:t)? repl\w*)|\?{3,}/i;
const LOOKS = /\b(?:sexy|hottie|so hot|very hot|hot (?:body|pic|photo|girl|guy)s?|(?:your|ur) (?:body|figure|curves|legs|lips|butt|ass)|babe|jaan|jaanu)\b/i;
const ABOUT_ME = /^(?:i|i['’]?m|i am|my|we)\b/i;

const words = (t) => t.split(/\s+/).filter(Boolean).length;
const count = (t, re) => (t.match(re) ?? []).length;

/** Mostly capitals, in a text long enough to mean it ("OK" and "LOL" are fine). */
function shouting(text) {
  const cased = [...text].filter((c) => c.toLowerCase() !== c.toUpperCase());
  return cased.length >= 12 && cased.filter((c) => c === c.toUpperCase()).length / cased.length > 0.7;
}

const STOPS = [
  ['offensive', (text) => isOffensive(text), 'This has a word that could hurt them. Leave it out.'],
  ['code', (_, flags) => flags.includes('code_request'), 'This asks for a code. They will see a safety warning, and nobody should share one.'],
  ['money', (_, flags) => flags.includes('payment_request'), 'This mentions money. They will see a safety warning, because that is how most scams start.'],
];

/**
 * { verdict: 'good' | 'tip' | 'stop', notes: [{ key, tone, text }], suggestions }. `unanswered` is how many messages
 * the member has sent since the other one last wrote, `theyAsked` whether that last message was a question.
 */
export function reviewDraft({ text, shared = [], unanswered = 0, theyAsked = false }) {
  const body = text.trim();
  const flags = analyzeMessage(body);
  const notes = STOPS.filter(([, when]) => when(body, flags)).map(([key, , note]) => ({ key, tone: 'stop', text: note }));
  const suggestions = [];
  const tip = (key, note, suggestion) => {
    notes.push({ key, tone: 'tip', text: note });
    if (suggestion) suggestions.push(suggestion);
  };
  const good = (key, note) => notes.push({ key, tone: 'good', text: note });

  const questions = count(body, /\?+|؟/g);
  const named = shared.find((i) => body.toLowerCase().includes(i.toLowerCase()));
  const greeting = GREETING.test(body);

  if (PRESSURE.test(body)) tip('pressure', 'This can feel like pressure. People answer when they have time.');
  else if (unanswered >= 2) tip('waiting', `You’ve sent ${unanswered} messages since they last wrote. Giving them a day often works better than one more.`);
  if (LOOKS.test(body)) tip('looks', 'A compliment about something they chose, like a trip or an answer, lands better than one about their looks.');
  if (flags.includes('contact_sharing')) tip('contact', 'This shares a number or another app. You can’t take it back, and calls here keep your number private.');
  if (flags.includes('external_link')) tip('link', 'Links come with a warning on their side. Say what it is about as well.');

  if (greeting) {
    const about = shared[0];
    tip('greeting', 'A hello on its own is hard to answer. Add one thing from their profile.', about ? `Hi! We both like ${lower(about)}. What got you into it?` : 'Hi! What’s been the best part of your week?');
  } else {
    if (shouting(body)) {
      const calm = body.split(/(?<=[.!?])\s+/).map((s) => sentence(s.toLowerCase())).join(' ').replace(/\bi\b/g, 'I');
      tip('capitals', 'All capitals can read as shouting.', calm);
    }
    if ([...body].length > 400) tip('long', 'It’s quite long. One thought at a time is easier to answer.');
    if (questions >= 3) tip('questions', `That’s ${questions} questions at once. Pick the one you most want to know.`);
    else if (theyAsked && questions === 0 && words(body) <= 2) tip('short', 'They asked you something. A little more than a word gives them something to go on.');
    else if (questions === 0 && !theyAsked && words(body) >= 3 && !notes.some((n) => n.tone === 'stop' || n.key === 'pressure')) {
      tip('question', 'End with a question, so they know what to say next.', ABOUT_ME.test(body) && !shouting(body) ? `${sentence(body)} What about you?` : null);
    } else if (questions > 0 && !notes.length) good('asks', 'You ask something they can answer.');
  }
  if (named && !notes.some((n) => n.tone === 'stop')) good('shared', `You mention ${lower(named)}, which you both like.`);
  if (!notes.length) good('fine', 'Clear and easy to answer.');

  const verdict = notes.some((n) => n.tone === 'stop') ? 'stop' : notes.some((n) => n.tone === 'tip') ? 'tip' : 'good';
  return { verdict, notes: notes.slice(0, 4), suggestions: verdict === 'stop' ? [] : [...new Set(suggestions)].slice(0, 2) };
}
