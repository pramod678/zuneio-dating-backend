/**
 * "How you date": a voluntary ten-statement quiz behind the personality part of the compatibility score.
 * Two statements per scale, answered 1 (not me) to 5 (very me); `reverse` statements count the other way.
 * The scales describe habits people choose to share. They are not a psychological test, and nothing about
 * health, beliefs, background or orientation is asked or inferred.
 *
 * Changing the statements of a scale changes what a saved answer means: raise QUIZ_VERSION, and members are
 * asked again.
 */
export const QUIZ_VERSION = 1;

export const SCALES = {
  social: {
    label: 'Social energy',
    high: 'You both love being around people',
    low: 'You both like quieter company',
    differ: 'How much socialising feels right',
    ask: 'What does a perfect Saturday night look like for you?',
  },
  planning: {
    label: 'Planning',
    high: 'You both like a plan',
    low: 'You’re both spontaneous',
    differ: 'How far ahead to plan things',
    ask: 'Are you a planner, or do you decide on the day?',
  },
  closeness: {
    label: 'Time together',
    high: 'You both like staying in touch every day',
    low: 'You both value your own space',
    differ: 'How much time to spend together',
    ask: 'How often do you like to talk when you’re getting to know someone?',
  },
  openness: {
    label: 'New experiences',
    high: 'You both like trying new things',
    low: 'You both enjoy your familiar favourites',
    differ: 'New places or familiar ones',
    ask: 'What’s the last new thing you tried, and would you do it again?',
  },
  directness: {
    label: 'Talking things through',
    high: 'You both say what’s on your mind',
    low: 'You both let small things go',
    differ: 'How to talk when something’s bothering you',
    ask: 'When something bothers you, do you say it right away or sleep on it?',
  },
};

export const QUESTIONS = [
  { key: 'social_out', scale: 'social', text: 'After a long week, I’d rather go out with people than stay in.' },
  { key: 'planning_ahead', scale: 'planning', text: 'I like plans made well in advance.' },
  { key: 'closeness_daily', scale: 'closeness', text: 'When I’m dating someone, I like to talk every day.' },
  { key: 'openness_unknown', scale: 'openness', text: 'I’d happily try a food or hobby I know nothing about.' },
  { key: 'directness_say', scale: 'directness', text: 'When something bothers me, I bring it up quickly.' },
  { key: 'social_quiet', scale: 'social', reverse: true, text: 'A quiet evening for two beats a party.' },
  { key: 'planning_spontaneous', scale: 'planning', reverse: true, text: 'A last-minute trip sounds better than a planned one.' },
  { key: 'closeness_space', scale: 'closeness', reverse: true, text: 'I need plenty of time to myself, even in a relationship.' },
  { key: 'openness_familiar', scale: 'openness', reverse: true, text: 'I prefer places and routines I already know.' },
  { key: 'directness_pass', scale: 'directness', reverse: true, text: 'I’d rather let a small disagreement pass than discuss it.' },
];

export const ANSWER_MIN = 1;
export const ANSWER_MAX = 5;

/** The five scales, 0-100, from a complete set of answers. */
export function traitsFrom(answers) {
  const traits = {};
  for (const scale of Object.keys(SCALES)) {
    const mine = QUESTIONS.filter((q) => q.scale === scale);
    const total = mine.reduce((sum, q) => {
      const step = (answers[q.key] - ANSWER_MIN) / (ANSWER_MAX - ANSWER_MIN);
      return sum + (q.reverse ? 1 - step : step);
    }, 0);
    traits[scale] = Math.round((total / mine.length) * 100);
  }
  return traits;
}
