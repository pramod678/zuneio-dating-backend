import { shuffled } from './text.js';

/**
 * First-date ideas. `activity` is the kind the in-chat date planner knows (chat.dates.js); `likes` are interest
 * names from the master list and `categories` their groups. Every idea is somewhere public, or a video call.
 */
export const DATE_IDEAS = [
  { title: 'Coffee and a slow walk', activity: 'coffee', likes: ['Coffee', 'Podcasts'], categories: ['Food'], tip: 'Easy to keep short, easy to make longer.', easy: true },
  { title: 'Street food crawl', activity: 'dinner', likes: ['Street food', 'Trying new restaurants', 'Vegetarian food'], categories: ['Food'], tip: 'Pick three stalls and share everything.' },
  { title: 'Try a restaurant neither of you knows', activity: 'dinner', likes: ['Trying new restaurants', 'Cooking'], categories: ['Food'], tip: 'Let each person order one dish for the other.' },
  { title: 'A cooking or baking class', activity: 'activity', likes: ['Cooking', 'Baking'], categories: ['Food'], tip: 'Having something to do takes the pressure off talking.' },
  { title: 'Bookshop, then coffee', activity: 'coffee', likes: ['Books', 'Writing'], categories: ['Culture'], tip: 'Choose a book for each other.' },
  { title: 'A museum or gallery', activity: 'activity', likes: ['Museums', 'Painting', 'Design'], categories: ['Culture', 'Creative'], tip: 'Find the strangest thing in the room.' },
  { title: 'A film, and a drink after to argue about it', activity: 'activity', likes: ['Movies', 'Theatre'], categories: ['Culture'], tip: 'Leave time after: the talking is the date.' },
  { title: 'Stand-up comedy night', activity: 'activity', likes: ['Stand-up comedy', 'Theatre'], categories: ['Culture'], tip: 'Don’t sit in the front row.' },
  { title: 'Live music somewhere small', activity: 'activity', likes: ['Music', 'Dancing'], categories: ['Creative'], tip: 'Early sets are quieter, so you can still talk.' },
  { title: 'A beginners’ dance class', activity: 'activity', likes: ['Dancing'], categories: ['Creative'], tip: 'Nobody looks good at first. That’s the fun.' },
  { title: 'Photo walk', activity: 'walk', likes: ['Photography', 'Travel'], categories: ['Creative', 'Outdoors'], tip: 'Same street, ten photos each, then compare.', easy: true },
  { title: 'Easy daytime hike on a busy trail', activity: 'walk', likes: ['Hiking', 'Trekking', 'Camping'], categories: ['Outdoors'], tip: 'Go in daylight and tell a friend your route.' },
  { title: 'Cycle to somewhere with good snacks', activity: 'activity', likes: ['Cycling', 'Running'], categories: ['Outdoors', 'Sports'], tip: 'Rented bikes count.' },
  { title: 'Beach walk at sunset', activity: 'walk', likes: ['Beach days', 'Swimming'], categories: ['Outdoors'], tip: 'Pick a busy stretch and bring something to share.' },
  { title: 'Watch a match together', activity: 'activity', likes: ['Cricket', 'Football'], categories: ['Sports'], tip: 'Different teams make it better.' },
  { title: 'Badminton or a quick game', activity: 'activity', likes: ['Badminton', 'Gym'], categories: ['Sports'], tip: 'Loser buys the juice.' },
  { title: 'A morning yoga class', activity: 'activity', likes: ['Yoga', 'Meditation'], categories: ['Sports', 'Lifestyle'], tip: 'Breakfast afterwards is the real plan.' },
  { title: 'Games café or arcade', activity: 'activity', likes: ['Gaming'], categories: ['Lifestyle'], tip: 'Pick one game you’re both bad at.' },
  { title: 'Walk a dog, or visit a pet café', activity: 'walk', likes: ['Pets'], categories: ['Lifestyle'], tip: 'Instant conversation starter.' },
  { title: 'Volunteer for a morning', activity: 'activity', likes: ['Volunteering', 'Gardening'], categories: ['Lifestyle'], tip: 'You learn a lot about someone this way.' },
  { title: 'Plant market and a park bench', activity: 'walk', likes: ['Gardening'], categories: ['Lifestyle', 'Outdoors'], tip: 'Buy each other something hard to kill.' },
  { title: 'Plan an imaginary trip over coffee', activity: 'coffee', likes: ['Travel'], categories: ['Lifestyle'], tip: 'One city each, then swap.', easy: true },
  { title: 'A 20-minute video call', activity: 'video', likes: [], categories: [], tip: 'A good first step before meeting in person.', easy: true },
];

/** Four ideas, best fit first, each saying why; one is always low-key. `a`/`b`: [{ name, category }]. */
export function dateIdeas({ a, b }, { count = 4, random } = {}) {
  const mine = new Set(a.map((i) => i.name));
  const theirs = new Set(b.map((i) => i.name));
  const cats = new Set([...a, ...b].map((i) => i.category));
  const ranked = shuffled(DATE_IDEAS, random)
    .map((idea) => {
      const both = idea.likes.filter((n) => mine.has(n) && theirs.has(n));
      const one = idea.likes.filter((n) => mine.has(n) !== theirs.has(n));
      const score = both.length * 4 + one.length * 1.5 + idea.categories.filter((c) => cats.has(c)).length * 0.5 + (idea.easy ? 0.25 : 0);
      const why = both.length ? `You both like ${both[0].toLowerCase()}` : one.length ? (theirs.has(one[0]) ? `They’re into ${one[0].toLowerCase()}` : `You’re into ${one[0].toLowerCase()}`) : idea.easy ? 'Relaxed and easy for a first date' : 'Something different';
      return { idea, score, why };
    })
    .sort((x, y) => y.score - x.score);
  const top = ranked.slice(0, count);
  if (!top.some((t) => t.idea.easy)) top[count - 1] = ranked.find((t) => t.idea.easy);
  return top.map(({ idea, why }) => ({ title: idea.title, activity: idea.activity, tip: idea.tip, why }));
}
