import { list, lower, sentence, shuffled } from './text.js';

export const TONES = ['warm', 'playful', 'direct'];

const GOAL = {
  warm: { long_term: 'Hoping to find something that lasts.', dating: 'Here to meet someone kind and see where it goes.', friendship: 'Here to meet good people and make new friends.' },
  playful: { long_term: 'Looking for someone to still be laughing with in ten years.', dating: 'Let’s start with a coffee and see what happens.', friendship: 'There’s always room for one more friend.' },
  direct: { long_term: 'Looking for a long-term relationship.', dating: 'Looking to date and get to know someone.', friendship: 'Looking for friends.' },
};

/** Each line uses only what the member entered; a line whose facts are missing is skipped. */
const LINES = {
  warm: [
    (f) => f.three && `Big on ${f.three}.`,
    (f) => f.one && `${f.One} ${f.two === f.one ? 'always makes my week better' : `and ${f.second} always make my week better`}.`,
    (f) => f.one && `Ask me about ${f.one}, and tell me what you love.`,
    (f) => f.job && f.one && `${f.job} by day, ${f.one} whenever I can.`,
  ],
  playful: [
    (f) => f.one && `Warning: I can talk about ${f.one} for an hour.`,
    (f) => f.second && `Mostly ${f.one}, with a side of ${f.second}.`,
    (f) => f.second && `Will trade ${f.one} tips for ${f.second} recommendations.`,
    (f) => f.job && f.one && `${f.job} on weekdays, ${f.one} enthusiast all week.`,
  ],
  direct: [
    (f) => f.three && `I like ${f.three}.`,
    (f) => f.job && f.two && `${f.job}. Into ${f.two}.`,
    (f) => f.two && `Free time goes to ${f.two}.`,
    (f) => f.one && `If you like ${f.one} too, we’ll get along.`,
  ],
};

/** Up to three short bios from the member's own facts: { interests, intent, profession }, a tone and a line of their own. */
export function bioIdeas({ interests, intent, profession }, { tone = 'warm', note = '', max = 500, random } = {}) {
  const own = note ? sentence(note) : '';
  const goal = GOAL[tone][intent] ?? '';
  const out = new Set();
  for (const line of shuffled(LINES[tone], random)) {
    const [a, b, c] = shuffled(interests, random).map(lower);
    const facts = {
      one: a,
      One: a && a.charAt(0).toUpperCase() + a.slice(1),
      second: b,
      two: a && list([a, b].filter(Boolean)),
      three: a && list([a, b, c].filter(Boolean)),
      job: profession && sentence(profession).slice(0, -1),
    };
    const text = line(facts);
    if (text) out.add([text, own, goal].filter(Boolean).join(' '));
  }
  // No interests yet: their own line still makes a start.
  if (!out.size && own) out.add([own, goal].filter(Boolean).join(' '));
  return [...out].filter((t) => [...t].length <= max).slice(0, 3);
}
