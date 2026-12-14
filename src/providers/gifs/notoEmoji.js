/**
 * The built-in GIFs for chat, used when there is no GIPHY key: a fixed, hand-picked set of Google's Noto
 * Animated Emoji. No account or key is needed and nothing is looked up, so it can't fail or run out. The
 * app loads the pictures from Google's font CDN. The artwork is CC BY 4.0, so the picker shows the credit.
 * Pictures over 1 MB are left out to spare slow connections. Same interface as giphy.js. IDs are the
 * emoji's code points without separators (message IDs allow only letters and digits).
 */
const CDN = 'https://fonts.gstatic.com/s/e/notoemoji/latest';
const PAGE = 24;

/** [code points, title, search words]. The order is what "Trending" shows. Titles are searched too. */
const EMOJI = [
  ['1f44b', 'Waving hand', 'hello hi hey hii hola wave bye goodbye'],
  ['1f602', 'Tears of joy', 'haha lol laugh laughing funny joke crying'],
  ['2764_fe0f', 'Red heart', 'love heart i love you ily pyaar'],
  ['1f970', 'Smiling with hearts', 'love adore sweet cute happy crush hug pyaar'],
  ['1f618', 'Blowing a kiss', 'love kiss muah flirt good night'],
  ['1f917', 'Hug', 'hugs hugging hello welcome comfort'],
  ['1f60d', 'Heart eyes', 'love wow beautiful gorgeous crush cute'],
  ['1f44d', 'Thumbs up', 'yes ok okay good great agree like haan done'],
  ['1f64f', 'Folded hands', 'thank you thanks please namaste hello sorry pray shukriya dhanyavaad'],
  ['1f973', 'Party time', 'party yay celebrate birthday congratulations congrats yes'],
  ['1f31e', 'Smiling sun', 'good morning sunshine day gm suprabhat'],
  ['1f31b', 'Sleepy moon', 'good night moon gn sweet dreams shubh ratri'],
  ['1f389', 'Party popper', 'party yay celebrate congratulations congrats birthday'],
  ['1f60a', 'Blushing smile', 'blush shy happy smile hello thank you thanks'],
  ['1f923', 'Rolling on the floor', 'haha lol rofl laugh laughing funny'],
  ['1f339', 'Rose', 'flower love romantic date good morning thank you valentine'],
  ['1f609', 'Wink', 'flirt winking joke'],
  ['1fac2', 'Two people hugging', 'hug hugs comfort miss you sorry friends'],
  ['1f525', 'Fire', 'hot lit amazing wow'],
  ['1faf6', 'Heart hands', 'love thank you thanks support hug'],
  ['2615', 'Hot coffee', 'coffee tea chai good morning date cafe'],
  ['1f634', 'Sleeping', 'good night sleep tired sweet dreams zzz gn bed'],
  ['1f60e', 'Cool sunglasses', 'cool awesome nice swag'],
  ['1f495', 'Two hearts', 'love hearts cute pyaar'],
  ['1f44f', 'Clapping', 'clap bravo well done congratulations congrats great'],
  ['1f642_200d_2195_fe0f', 'Nodding yes', 'yes nod ok okay agree haan sure'],
  ['1f642_200d_2194_fe0f', 'Shaking head no', 'no nope disagree nahi never'],
  ['1f606', 'Laughing hard', 'haha lol laugh funny'],
  ['1f605', 'Nervous laugh', 'haha oops awkward sweat phew'],
  ['1f62d', 'Crying loudly', 'cry sad tears miss you'],
  ['1f914', 'Thinking', 'think hmm maybe wonder question'],
  ['1f929', 'Star struck', 'wow amazing excited omg'],
  ['1f496', 'Sparkling heart', 'love heart sparkle pyaar'],
  ['1f48b', 'Kiss mark', 'kiss love lips muah'],
  ['1f498', 'Heart with arrow', 'love cupid crush valentine'],
  ['1f48c', 'Love letter', 'love letter valentine note message'],
  ['1f493', 'Beating heart', 'love heart heartbeat crush'],
  ['1f490', 'Bouquet', 'flowers love thank you congratulations birthday date'],
  ['1f304', 'Sunrise over mountains', 'good morning sun gm suprabhat'],
  ['1f337', 'Tulip', 'flower good morning pretty spring love'],
  ['1f31f', 'Glowing star', 'star good night shine great'],
  ['1f31d', 'Full moon smile', 'good night moon gn shubh ratri'],
  ['1f4af', 'One hundred', 'yes 100 perfect agree hundred true'],
  ['1f44c', 'OK hand', 'ok okay yes perfect fine'],
  ['2705', 'Check mark', 'yes done ok okay correct agree'],
  ['1f64c', 'Raising hands', 'yay hooray yes celebrate thank you'],
  ['1f91e', 'Fingers crossed', 'luck good luck hope wish'],
  ['1faf0', 'Finger heart', 'love korean heart thank you cute'],
  ['1f483', 'Dancing', 'dance party celebrate happy yay'],
  ['1f382', 'Birthday cake', 'birthday happy birthday cake party'],
  ['1f381', 'Gift', 'present birthday surprise'],
  ['1f942', 'Clinking glasses', 'cheers toast celebrate date party'],
  ['1f355', 'Pizza', 'food hungry dinner lunch date'],
  ['1f37f', 'Popcorn', 'movie film cinema date drama'],
  ['1f415', 'Happy dog', 'dog puppy cute pet'],
  ['1f43c', 'Panda', 'bear hug cute pet'],
  ['1f63b', 'Cat with heart eyes', 'cat love cute pet'],
  ['1f648', 'See no evil monkey', 'shy oops embarrassed monkey blush'],
  ['1f633', 'Flushed face', 'blush shy omg shocked embarrassed'],
  ['1f92d', 'Giggling', 'haha giggle shy oops chuckle'],
  ['1f644', 'Rolling eyes', 'whatever seriously annoyed'],
  ['1f92f', 'Mind blown', 'wow omg shocked amazing'],
  ['1f632', 'Astonished', 'wow omg surprised shocked'],
  ['1f622', 'Crying', 'sad cry tear sorry miss you'],
  ['1f614', 'Feeling down', 'sad sorry upset'],
  ['1f494', 'Broken heart', 'sad heartbroken hurt'],
  ['1fae1', 'Salute', 'yes sir ok okay respect'],
  ['1f4aa', 'Strong arm', 'strong gym workout power you can do it'],
  ['1f308', 'Rainbow', 'happy colours colors pride'],
  ['2728', 'Sparkles', 'magic shine wow pretty'],
  ['1f98b', 'Butterfly', 'butterflies pretty crush nature'],
  ['1f37d_fe0f', 'Plate with fork and knife', 'food dinner lunch hungry date eat'],
];

/** Google's still picture of these has wrong colours (dark or white smudges), so they have none. */
const BAD_STILL = new Set(['1f970', '1f31e', '1fac2']);

const toGif = ([code, title]) => ({
  provider: 'noto',
  id: code.replaceAll('_', ''),
  title,
  url: `${CDN}/${code}/512.webp`,
  stillUrl: BAD_STILL.has(code) ? null : `${CDN}/${code}/512.png`,
  width: 512,
  height: 512,
});

const words = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const GIFS = EMOJI.map(([code, title, tags]) => ({ gif: toGif([code, title]), words: words(`${title} ${tags}`) }));
const BY_ID = new Map(GIFS.map(({ gif }) => [gif.id, gif]));
/** Too common to find anything by on their own ("thank you" shouldn't find every "miss you"). */
const FILLER = new Set(['a', 'an', 'and', 'good', 'i', 'is', 'it', 'me', 'my', 'so', 'the', 'to', 'u', 'you', 'your', 'very']);

const page = (list, offset = 0) => ({ items: list.slice(offset, offset + PAGE), next: offset + PAGE < list.length ? offset + PAGE : null });

export const notoEmoji = {
  attribution: 'Noto Animated Emoji by Google · CC BY 4.0',

  enabled: () => true,

  trending: async (offset) => page(GIFS.map((g) => g.gif), offset),

  /** Emoji matching every word typed (a word's start is enough); failing that, any of the words that matter. */
  async search(query, offset) {
    const typed = words(query);
    const has = (g, w) => g.words.some((x) => x.startsWith(w));
    let found = typed.length ? GIFS.filter((g) => typed.every((w) => has(g, w))) : [];
    if (!found.length) {
      const telling = typed.filter((w) => w.length > 1 && !FILLER.has(w));
      found = GIFS.filter((g) => telling.some((w) => has(g, w)));
    }
    return page(found.map((g) => g.gif), offset);
  },

  get: async (id) => BY_ID.get(id) ?? null,
};
