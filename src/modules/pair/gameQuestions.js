/**
 * Questions for the games in "You & …". Light, and answerable by anyone: nothing about religion, caste, money,
 * politics, health, family or sex. Never change what a key means or the order of its options, because answers are
 * stored by key and position; add a new key instead.
 */
const pick = (key, ...options) => ({ key, text: null, options });
const ask = (key, text, ...options) => ({ key, text, options });

/** "This or that": both pick, then they see where they agree. */
const THIS_OR_THAT = [
  pick('tea_coffee', 'Tea', 'Coffee'),
  pick('beach_hills', 'Beach', 'Mountains'),
  pick('early_late', 'Early morning', 'Late night'),
  pick('call_text', 'Phone call', 'Long texts'),
  pick('sweet_spicy', 'Something sweet', 'Something spicy'),
  pick('film_series', 'One good film', 'A whole series'),
  pick('book_podcast', 'A book', 'A podcast'),
  pick('plan_wing', 'Plan everything', 'See what happens'),
  pick('city_country', 'Busy city', 'Quiet village'),
  pick('cook_order', 'Cook together', 'Order in'),
  pick('rain_sun', 'Rainy day', 'Sunny day'),
  pick('street_fancy', 'Street food', 'Fancy restaurant'),
  pick('window_aisle', 'Window seat', 'Aisle seat'),
  pick('dogs_cats', 'Dogs', 'Cats'),
  pick('train_plane', 'Long train ride', 'Quick flight'),
  pick('photos_moment', 'Take the photo', 'Just enjoy it'),
  pick('concert_stadium', 'Live music', 'Live sport'),
  pick('board_video', 'Board games', 'Video games'),
  pick('museum_market', 'Museum', 'Local market'),
  pick('sunrise_sunset', 'Sunrise', 'Sunset'),
  pick('dance_watch', 'On the dance floor', 'Watching from the side'),
  pick('gift_surprise', 'Know my gift', 'Be surprised'),
  pick('loud_soft', 'Sing along loudly', 'Hum quietly'),
  pick('pack_early', 'Pack days before', 'Pack an hour before'),
  pick('map_lost', 'Follow the map', 'Happily get lost'),
  pick('party_two', 'Big party', 'Just a few people'),
  pick('old_new', 'Old songs', 'New songs'),
  pick('first_last', 'Arrive first', 'Arrive last'),
  pick('mild_bold', 'My usual order', 'Something I’ve never tried'),
  pick('walk_drive', 'Evening walk', 'Night drive'),
  pick('scary_funny', 'Scary film', 'Comedy'),
  pick('handwritten_voice', 'Handwritten note', 'Voice message'),
  pick('mango_icecream', 'Mangoes', 'Ice cream'),
  pick('jeans_dressup', 'Jeans every day', 'Any excuse to dress up'),
  pick('debate_agree', 'A friendly debate', 'Easy agreement'),
];

/** "How well do you know me?": each answers for themselves and guesses the other's answer. */
const KNOW_ME = [
  ask('sunday', 'Perfect Sunday', 'Sleeping in', 'Out with friends', 'A long drive', 'A book or a show at home'),
  ask('stress', 'After a hard day', 'Talk about it', 'Time alone', 'Good food', 'Exercise'),
  ask('love_show', 'Shows they care by', 'Saying it', 'Doing helpful things', 'Little gifts', 'Spending time'),
  ask('party', 'At a party', 'Talking to everyone', 'In the kitchen with one person', 'Dancing', 'Leaving early'),
  ask('phone', 'Phone battery right now', 'Always charged', 'Around half', 'Usually on 5%'),
  ask('late', 'For a 7 o’clock plan, arrives at', '6:45', '7:00 exactly', '7:15', '“On my way” at 7:30'),
  ask('holiday', 'Dream holiday', 'Beach and nothing else', 'Trekking', 'Exploring a city', 'Visiting people they love'),
  ask('superpower', 'Would choose to', 'Fly', 'Be invisible', 'Stop time', 'Read minds'),
  ask('kitchen', 'In the kitchen', 'Great cook', 'A few good dishes', 'Instant noodles expert', 'Official taster'),
  ask('photos', 'Photos on their phone', 'Under 500', 'A few thousand', 'Over 10,000', 'Mostly screenshots'),
  ask('morning', 'First thing in the morning', 'Check the phone', 'Tea or coffee', 'Exercise', 'Snooze, again'),
  ask('film', 'Goes for', 'Romance', 'Action', 'Comedy', 'Something that makes you think'),
  ask('text_back', 'Replies to messages', 'Straight away', 'Within the hour', 'When they remember', 'In their head, then forgets'),
  ask('decision', 'Makes decisions with', 'A list', 'A feeling', 'Advice from friends', 'A coin toss'),
  ask('weather', 'Favourite weather', 'First rain', 'Winter morning', 'Summer evening', 'Cloudy and cool'),
  ask('snack', 'Can’t say no to', 'Chaat', 'Chocolate', 'Chips', 'Fresh fruit'),
  ask('music', 'Plays most', 'Film songs', 'Indie', 'Pop or hip-hop', 'Whatever is on'),
  ask('shopping', 'Shopping means', 'A list and done', 'Hours of looking', 'Online at midnight', 'Please, no'),
  ask('argue', 'After a small argument', 'Says sorry first', 'Needs an hour', 'Makes a joke', 'Wants to talk it through'),
  ask('gift', 'Best kind of gift', 'Something useful', 'Something handmade', 'A surprise plan', 'Anything wrapped'),
];

export const GAMES = {
  this_or_that: { title: 'This or that', about: 'Seven quick picks each. See where you agree.', questions: THIS_OR_THAT, count: 7, guesses: false },
  know_me: { title: 'How well do you know me?', about: 'Answer five questions about yourself, then guess each other’s answers.', questions: KNOW_ME, count: 5, guesses: true },
};

export const questionOf = (game, key) => GAMES[game]?.questions.find((q) => q.key === key) ?? null;
