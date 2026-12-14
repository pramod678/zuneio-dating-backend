/**
 * Profile and chat coach: plain rules over the member's own numbers. It never names or ranks the people who
 * didn't answer, and "going well" always comes with the advice. `action` is where the app takes the member.
 */
const RULES = [
  { key: 'photos', when: (f) => f.photos < 3, title: 'Add another photo or two', body: (f) => `You have ${f.photos}. Profiles with three or more give people something to ask about.`, action: 'photos', weight: 10 },
  { key: 'bio', when: (f) => f.bioLength === 0, title: 'Write a short bio', body: () => 'Two lines are enough. We can suggest a few to start from.', action: 'bio', weight: 9 },
  { key: 'bio_short', when: (f) => f.bioLength > 0 && f.bioLength < 40, title: 'Say a little more in your bio', body: () => 'One more detail gives people an easy first question.', action: 'bio', weight: 5 },
  { key: 'prompts', when: (f) => f.prompts < 2, title: 'Answer a prompt', body: () => 'Prompts are the easiest thing to reply to.', action: 'prompts', weight: 7 },
  { key: 'interests', when: (f) => f.interests < 5, title: 'Pick a few more interests', body: () => 'They help us suggest people you’ll have something in common with.', action: 'interests', weight: 6 },
  { key: 'verification', when: (f) => !f.verified && f.verificationOffered, title: 'Verify your photos', body: () => 'A quick face scan shows people it’s really you.', action: 'verification', weight: 6 },
  { key: 'quiz', when: (f) => !f.quizDone && f.quizOffered, title: 'Take the two-minute quiz', body: () => 'Ten statements about how you like to date. It makes your suggestions and scores more accurate.', action: 'quiz', weight: 6 },
  { key: 'waiting', when: (f) => f.waiting > 0, title: (f) => (f.waiting === 1 ? 'Someone is waiting for your reply' : `${f.waiting} people are waiting for your reply`), body: () => 'A short answer is fine. If it isn’t a fit, a kind goodbye is better than silence.', action: 'chats', weight: 8 },
  { key: 'unopened', when: (f) => f.newMatches > 0, title: (f) => (f.newMatches === 1 ? 'Say hello to your new match' : `Say hello to ${f.newMatches} new matches`), body: () => 'Ask about something on their profile instead of just “hi”.', action: 'chats', weight: 7 },
  { key: 'notes', when: (f) => f.likes30 >= 10 && f.likesWithNote30 / f.likes30 < 0.1, title: 'Add a note to a like', body: () => 'Pick a photo or prompt you liked and say why. It stands out more than a like on its own.', action: 'discover', weight: 4 },
  { key: 'plan', when: (f) => f.readyForDate > 0, title: 'Maybe it’s time to meet', body: (f) => (f.readyForDate === 1 ? 'One of your chats is going strong. Suggest a coffee or a short video call.' : `${f.readyForDate} of your chats are going strong. Suggest a coffee or a short video call.`), action: 'chats', weight: 5 },
];

const GOOD = [
  { key: 'photos', when: (f) => f.photos >= 3, text: (f) => `${f.photos} photos on your profile` },
  { key: 'verified', when: (f) => f.verified, text: () => 'Your photos are verified' },
  { key: 'bio', when: (f) => f.bioLength >= 40, text: () => 'Your bio says something about you' },
  { key: 'prompts', when: (f) => f.prompts >= 2, text: (f) => `${f.prompts} prompts answered` },
  { key: 'quiz', when: (f) => f.quizDone, text: () => 'You’ve taken the quiz' },
  { key: 'replies', when: (f) => f.waiting === 0 && f.openChats > 0, text: () => 'You’re up to date with your replies' },
];

const textOf = (t, f) => (typeof t === 'function' ? t(f) : t);

/** { tips: [{ key, title, body, action }], goingWell: [{ key, text }] }, the most useful first. */
export function coach(facts, { limit = 5 } = {}) {
  return {
    tips: RULES.filter((r) => r.when(facts))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, limit)
      .map((r) => ({ key: r.key, title: textOf(r.title, facts), body: r.body(facts), action: r.action })),
    goingWell: GOOD.filter((g) => g.when(facts)).map((g) => ({ key: g.key, text: g.text(facts) })),
  };
}
