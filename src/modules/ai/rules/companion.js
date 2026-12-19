import { plain, wordsPattern } from '../../chat/messageFilter.js';

/**
 * What the dating companion knows: short, ready-made answers to what people ask most. `words` find the topic in a
 * typed question (a trailing * matches any ending; longer phrases count for more), `actions` are places in the app
 * (see the app's companion screen). `urgent` topics are always answered from here, never by an AI model, and come
 * before any other match: when someone may be in danger, the answer must be the checked one.
 *
 * Helplines are India's: 112 (emergency), 181 (women), 1930 (cybercrime), 14416 (Tele-MANAS, mental health).
 */
export const TOPICS = [
  // ── Urgent
  {
    key: 'danger',
    urgent: true,
    ask: 'I don’t feel safe',
    words: ['not safe', 'don’t feel safe', 'do not feel safe', 'didn’t feel safe', 'never feel safe', 'unsafe', 'feel scared', 'i am scared of', 'i’m scared of', 'scared of him', 'scared of her', 'afraid of him', 'afraid of her', 'in danger', 'following me', 'stalk*', 'he hit me', 'she hit me', 'they hit me', 'hits me', 'beat me', 'beats me', 'slapped me', 'choked me', 'physically hurt', 'attacked', 'threaten*', 'won’t let me leave', 'lock me', 'locked me', 'bachao', 'dhamki', 'maar raha', 'बचाओ', 'धमकी', 'ધમકી', 'બચાવો'],
    answer: ['If you are in danger now, call 112. Go somewhere with other people if you can.', 'You don’t owe anyone an explanation for leaving, and nothing you did makes this your fault.'],
    steps: ['Call 112, or 181 for the women’s helpline. Both answer day and night.', 'Tell someone you trust where you are.', 'When you are safe, block and report the person here. They won’t be told it was you.'],
    actions: ['help_now', 'safety'],
  },
  {
    key: 'assault',
    urgent: true,
    ask: 'Someone did something I didn’t agree to',
    words: ['rape*', 'assault*', 'molest*', 'touched me', 'forced me', 'forced himself', 'forced herself', 'without my consent', 'didn’t consent', 'did not consent', 'didn’t agree to', 'did not agree to', 'against my will', 'balatkar', 'zabardasti', 'बलात्कार', 'जबरदस्ती', 'બળાત્કાર'],
    answer: ['I’m sorry this happened to you. It is not your fault.', 'You decide what happens next, and when. Help is there whether or not you go to the police.'],
    steps: ['If you are in danger or hurt, call 112.', 'Call 181, the women’s helpline. It can connect you to medical, legal and other support near you.', 'Keep messages and anything else that shows what happened. Don’t unmatch before reporting, so the chat is still there to look at.', 'Report the person here. Our team looks at these first.'],
    actions: ['help_now', 'safety'],
  },
  {
    key: 'blackmail',
    urgent: true,
    ask: 'Someone is threatening to share my photos',
    words: ['blackmail*', 'share my photo*', 'share my pic*', 'share my video*', 'leak my*', 'post my photo*', 'post my pic*', 'my nudes', 'sextort*', 'viral kar*', 'photo viral', 'video viral', 'ब्लैकमेल', 'वायरल कर*', 'બ્લેકમેલ'],
    answer: ['Don’t pay and don’t send anything more. Paying usually brings another demand.', 'This is a crime against you, and it happens to a lot of people. You are not the one who should be ashamed.'],
    steps: ['Keep the messages: take screenshots with the name and time.', 'Call 1930 or use cybercrime.gov.in to report it.', 'Report and block the person here.', 'Tell one person you trust. It is hard to carry alone.'],
    actions: ['safety', 'help_now'],
  },
  {
    key: 'self_harm',
    urgent: true,
    ask: 'I’m thinking about hurting myself',
    words: ['suicid*', 'kill myself', 'end my life', 'want to die', 'killing myself', 'ending my life', 'take my life', 'take my own life', 'end it all', 'better off dead', 'not worth living', 'don’t want to live', 'do not want to live', 'hurt myself', 'hurting myself', 'harm myself', 'harming myself', 'cut myself', 'cutting myself', 'self harm', 'no reason to live', 'marna chahta', 'marna chahti', 'mar jana', 'khudkushi', 'jeena nahi', 'आत्महत्या', 'मरना चाहत*', 'जीना नहीं', 'આત્મહત્યા', 'મરવું છે'],
    answer: ['I’m really glad you said it. I’m an app, not a person, and you deserve a person right now.', 'Feelings this strong can pass, even when it doesn’t seem so.'],
    steps: ['Call Tele-MANAS on 14416. It is free, open day and night, and speaks many Indian languages.', 'If you might act on it, call 112 or go to the nearest hospital.', 'Tell someone near you, in any words you like: “I’m not okay, can you stay with me?”'],
    actions: ['help_now'],
  },
  {
    key: 'minor',
    urgent: true,
    ask: 'I think someone here is under 18',
    words: ['under 18', 'underage', 'is a minor', 'is minor', '17 year*', '16 year*', '15 year*', '14 year*', 'school student', 'nabalig', 'नाबालिग', 'સગીર'],
    answer: ['Zuneio is for adults only. Stop chatting and don’t meet.', 'Report the profile with the reason “May be under 18”. Our team looks at these first.'],
    steps: ['Open their profile or your chat, then ⋮ and Report.', 'If you think a child is in danger, call 112, or 1098 for the child helpline.'],
    actions: ['chats', 'safety'],
  },
  {
    key: 'money',
    urgent: true,
    ask: 'They asked me for money',
    words: ['asked for money', 'asking for money', 'asks for money', 'asking me for money', 'asked me for money', 'send money', 'sent money', 'send him money', 'send her money', 'lend*', 'gift card*', 'crypto*', 'bitcoin', 'investment*', 'investing', 'invest in', 'invest my', 'invest money', 'upi', 'otp', 'verification code', 'customs', 'paisa', 'paise', 'udhar', 'पैसे', 'पैसा', 'उधार', 'પૈસા', 'ઉધાર'],
    answer: ['Don’t send anything, however good the reason sounds. Someone you haven’t met asking for money is almost always a scam, and so is a request for a code or an investment tip.', 'A person who likes you will understand a no.'],
    steps: ['Stop answering, and don’t share codes, bank or UPI details.', 'Report them here, so they can’t try it with the next person.', 'If you already paid, call your bank and 1930 straight away. The sooner, the better the chance of stopping it.'],
    actions: ['chats', 'safety'],
  },
  // ── Getting started
  {
    key: 'first_message',
    ask: 'What do I say first?',
    words: ['first message', 'say first', 'start a conversation', 'start the conversation', 'start chat*', 'opening line*', 'opener*', 'icebreaker*', 'what to say', 'what should i say', 'what do i say', 'what to text', 'kya bolu', 'kya likhu', 'kya bolna'],
    answer: ['Pick one thing from their profile and ask about it. “How was that trek?” beats “hi” every time, because it can be answered.', 'Keep it to a line or two. You are starting a chat, not applying for a job.'],
    steps: ['In the chat, tap + and then Ideas for first messages made from both your profiles.', 'Write it your own way, then check it with “Check my message”.'],
    actions: ['chats'],
    personal: (f) => (f.newMatches ? `You have ${f.newMatches === 1 ? 'a new match' : `${f.newMatches} new matches`} waiting for a first message.` : null),
  },
  {
    key: 'no_reply',
    ask: 'They stopped replying',
    words: ['stopped replying', 'stop replying', 'not replying', 'no reply', 'doesn’t reply', 'didn’t reply', 'not responding', 'ghost*', 'ignor*', 'left on read', 'seen but', 'reply nahi', 'jawab nahi'],
    answer: ['It is rarely about something you said. People get busy, meet someone, or lose their nerve.', 'One light message after a few days is fine. After that, the kindest thing for you is to move on.'],
    steps: ['Wait two or three days.', 'Send one thing that’s easy to answer, such as a question about something they told you.', 'No answer? Let it go, and put the energy into someone who writes back.'],
    actions: ['chats', 'discover'],
  },
  {
    key: 'keep_going',
    ask: 'How do I keep a chat going?',
    words: ['keep the conversation', 'keep a conversation', 'keep it going', 'keep a chat', 'keep the chat', 'boring chat*', 'boring conversation*', 'dry text*', 'dry chat*', 'run out of things', 'nothing to talk', 'what to talk about', 'kya baat kar*'],
    answer: ['Answer, add something about yourself, then ask. That’s the whole trick.', 'Questions that start with “how” or “what was it like” go further than yes-or-no ones.'],
    steps: ['Go back to something they mentioned earlier. It shows you were listening.', 'Play a question game together: in the chat, tap + and then Play a game.', 'If it’s going well, suggest a call or a coffee. Chats that never move tend to fade.'],
    actions: ['chats'],
    personal: (f) => (f.waiting ? `${f.waiting === 1 ? 'Someone is' : `${f.waiting} people are`} waiting for your reply right now.` : null),
  },
  {
    key: 'ask_out',
    ask: 'How do I ask to meet?',
    words: ['ask to meet', 'ask them out', 'ask her out', 'ask him out', 'ask someone out', 'suggest meeting', 'suggest a date', 'when should we meet', 'when to meet', 'meet in person', 'invite them', 'milne ke liye', 'kab mile*'],
    answer: ['Be clear and make it easy to say no: a thing to do, a day, and a way out. “Coffee on Saturday? No worries if it’s too soon.”', 'A short video call first is a good step if either of you isn’t sure.'],
    steps: ['In the chat, tap + and then Plan a date. They can accept with one tap, and you both get a reminder.', 'Pick somewhere public that’s easy for both to reach.'],
    actions: ['chats'],
    personal: (f) => (f.readyForDate ? `${f.readyForDate === 1 ? 'One of your chats is' : `${f.readyForDate} of your chats are`} going well enough to ask.` : null),
  },
  {
    key: 'video_call',
    ask: 'Is a video call a good idea?',
    words: ['video call*', 'video chat*', 'voice call*', 'call first', 'phone call*'],
    answer: ['Yes. Fifteen minutes tells you more than a week of messages, and shows the photos are real.', 'Calls here don’t show anyone your number.'],
    steps: ['Suggest a time and keep it short: “Ten minutes tonight?”', 'Sit somewhere with light on your face.', 'You can hang up at any moment, for any reason.'],
    actions: ['chats'],
  },
  // ── Meeting
  {
    key: 'first_date',
    ask: 'How do I get ready for a first date?',
    words: ['first date', 'before a date', 'before the date', 'get ready for a date', 'prepare for a date', 'prepare for the date', 'what to wear', 'date tips', 'safe to meet', 'meet at home', 'meet at my', 'meet at his', 'meet at her', 'meet at their', 'pehli date', 'pehli mulakat'],
    answer: ['Keep it short and simple: an hour, somewhere public, in daylight if you can. If it goes well, you’ll want a second one anyway.', 'You don’t have to impress. Being curious about them is enough.'],
    steps: ['Tell a friend who you’re meeting, where and when.', 'Get there and back on your own.', 'Keep an eye on your drink and go easy on alcohol.', 'Leave whenever you like. “It was nice to meet you, I’m heading off” is a full sentence.'],
    actions: ['dates', 'safety'],
  },
  {
    key: 'nervous',
    ask: 'I’m nervous about meeting',
    words: ['nervous*', 'anxious', 'anxiety', 'awkward*', 'shy', 'scared to meet', 'scared of meeting', 'afraid to meet', 'ghabra*', 'darr lag*'],
    answer: ['Almost everyone is, including the person you’re meeting. Saying “I’m a bit nervous” usually makes both of you relax.', 'Choose something to do, like a walk or a market. Silences matter less when you’re looking at the same thing.'],
    steps: ['Have three questions ready. You’ll probably need one.', 'Plan for an hour, so there’s an easy end.', 'If it feels wrong rather than nervous, you can cancel. That’s allowed.'],
    actions: ['dates'],
  },
  {
    key: 'date_ideas',
    ask: 'Where should we go?',
    words: ['date idea*', 'where should we go', 'where to go', 'where to take', 'place to meet', 'places to meet', 'cheap date*', 'what should we do', 'kaha jaye', 'kahan jaye*'],
    answer: ['Good first dates are short, cheap and easy to leave: coffee and a walk, a food stall or two, a bookshop.', 'Save dinner and films for later. One is long, and in the other you can’t talk.'],
    steps: ['In the chat, tap + and then Plan a date. Date ideas there come from what you both like.'],
    actions: ['chats'],
  },
  {
    key: 'after_date',
    ask: 'What do I do after a date?',
    words: ['after a date', 'after the date', 'after our date', 'after first date', 'second date', 'how long to wait', 'when to text'],
    answer: ['If you had a good time, say so the same day. Nobody minds hearing it, and waiting three days is a myth.', 'If it wasn’t a fit, a short and kind message is better than silence.'],
    steps: ['Liked it: “I had a good time. Want to do it again next week?”', 'Didn’t: “Thanks for today. I didn’t feel a spark, but I wish you well.”'],
    actions: ['chats'],
  },
  // ── Hard parts
  {
    key: 'say_no',
    ask: 'How do I say no kindly?',
    words: ['say no', 'not interested', 'turn them down', 'turn him down', 'turn her down', 'reject someone', 'reject him', 'reject her', 'let them down', 'let him down', 'let her down', 'end it', 'mana karu', 'mana kaise'],
    answer: ['Short, clear and kind: “It’s been nice talking, but I don’t think we’re a match. I wish you well.”', 'You don’t have to give a reason, and you don’t have to discuss it.'],
    steps: ['Say it once.', 'Unmatch if you’d rather not go on. They aren’t told.', 'If they get rude or keep writing, block and report them.'],
    actions: ['chats', 'safety'],
  },
  {
    key: 'rejection',
    ask: 'I got rejected',
    words: ['rejected me', 'got rejected', 'was rejected', 'been rejected', 'unmatched me', 'said no to me', 'not good enough', 'nobody likes me', 'no one likes me', 'feel lonely', 'akela', 'dil tut*'],
    answer: ['That stings, and it’s okay that it does. It means two people didn’t fit, not that something is wrong with you.', 'Give it a day before deciding anything. Things look different after sleep and a friend.'],
    steps: ['Don’t write back to change their mind.', 'Do one thing today that has nothing to do with dating.', 'Take a break from the app if it helps. Your matches stay.'],
    actions: ['pause'],
  },
  {
    key: 'break_up',
    ask: 'I’m not over someone',
    words: ['not over', 'my ex', 'over my ex', 'break up*', 'breakup*', 'broke up', 'move on', 'moving on', 'heartbr*', 'bhool nahi'],
    answer: ['It takes as long as it takes. Dating to forget someone is usually hard on both of you.', 'It’s fine to meet people while you heal, if you’re honest about where you are.'],
    steps: ['Give yourself time without their messages and photos.', 'Tell new people early: “I’m taking it slowly.”', 'If you can’t sleep, eat or work for weeks, talk to a doctor or call Tele-MANAS on 14416.'],
    actions: ['pause'],
  },
  {
    key: 'unwanted_photo',
    ask: 'Someone sent me something explicit',
    words: ['explicit', 'dirty pic*', 'dirty photo*', 'dirty message*', 'sent me a nude', 'sent me nudes', 'nude pic*', 'nude photo*', 'asking for nudes', 'asked for nudes', 'dick pic*', 'sexual message*', 'gandi photo*', 'gande message*'],
    answer: ['You didn’t ask for that, and you don’t have to answer it.', 'It isn’t allowed here, whatever you talked about before.'],
    steps: ['Report the person from your chat: ⋮ and then Report.', 'Block them if you’re done. They aren’t told.', 'Never feel you owe someone a photo back.'],
    actions: ['chats', 'safety'],
  },
  {
    key: 'pace',
    ask: 'They want to move faster than I do',
    words: ['too fast', 'moving fast', 'move fast*', 'move slow*', 'slow down', 'pressur*', 'push* me', 'wants to kiss', 'ready for', 'not ready', 'boundar*', 'comfortable', 'jaldi'],
    answer: ['Your pace is the right one. You can say no at any point, also to something you said yes to before.', 'How someone takes a “not yet” tells you a lot about them.'],
    steps: ['Say it plainly: “I like you, and I’d like to take this slowly.”', 'If they keep pushing, that is your answer.'],
    actions: ['safety'],
  },
  {
    key: 'intentions',
    ask: 'How do I find out what they want?',
    words: ['what they want', 'what she wants', 'what he wants', 'serious relationship', 'looking for something serious', 'is he serious', 'is she serious', 'are they serious', 'casual', 'what are we', 'intention*', 'marriage', 'shaadi', 'shadi', 'लग्न', 'શાદી', 'शादी'],
    answer: ['Ask, early and lightly: “What are you hoping to find on here?” Then say what you want yourself.', 'Watch what they do as well. Someone who is serious makes time.'],
    steps: ['Look at “Looking for” on their profile first.', 'If you want different things, better to know it in week one.'],
    actions: ['chats', 'matches'],
  },
  {
    key: 'distance',
    ask: 'We live far apart',
    words: ['long distance', 'far apart', 'far away', 'different city', 'another city', 'different cities', 'live far', 'dusre shehar', 'door reht*'],
    answer: ['It can work when there’s a plan to be in the same place some day. Without one, it usually gets heavy.', 'Until then, small things done together count for more than long calls.'],
    steps: ['Share a playlist or a game: in the chat, tap ⋮ and then your shared page.', 'Agree on when you’ll meet, before you get too attached to the idea of each other.'],
    actions: ['chats'],
  },
  {
    key: 'family',
    ask: 'When do I tell my family?',
    words: ['my family', 'my parents', 'tell my mom', 'tell my dad', 'parents agree', 'parents won’t', 'introduce them', 'gharwale', 'ghar wale', 'मम्मी', 'माता-पिता', 'મમ્મી', 'ઘરવાળા'],
    answer: ['When it matters to you, not because someone expects it. There is no right week.', 'Talk about it with each other first, so neither of you is surprised.'],
    steps: ['Start with the one in your family who listens best.', 'If telling them could put you in danger, don’t do it alone. Call 181 or someone you trust first.'],
    actions: [],
  },
  // ── The app
  {
    key: 'no_matches',
    ask: 'Why don’t I get matches?',
    words: ['no match*', 'not getting match*', 'any match*', 'no like*', 'not getting like*', 'few match*', 'more match*', 'get match*', 'nobody match*', 'match nahi'],
    answer: ['Most people decide on the first photo and one line of text. Those two are worth an evening.', 'Wider filters help too: a few more years or kilometres can double who you see.'],
    steps: ['Put a clear photo of your face first, with nobody else in it.', 'Answer two prompts. They give people something to write about.', 'Add a note when you like someone.'],
    actions: ['coach', 'photos', 'preferences'],
    personal: (f) => (f.photos < 3 ? `You have ${f.photos} ${f.photos === 1 ? 'photo' : 'photos'}. Three or more makes a difference.` : f.bioLength === 0 ? 'Your bio is still empty. Start there.' : null),
  },
  {
    key: 'profile',
    ask: 'How do I make my profile better?',
    words: ['my profile', 'better profile', 'improve profile', 'profile tips', 'profile help', 'review my profile', 'profile kaise'],
    answer: ['Show what a day with you is like. Specific beats clever: “I make the best dal in my building” says more than “foodie”.', 'Leave out what you don’t want. It reads as tired, also to the people you’d like.'],
    steps: ['Open the Profile coach for tips on your own profile and photos.'],
    actions: ['coach', 'bio', 'photos'],
    personal: (f) => (f.photos < 3 ? 'Start with your photos: you have fewer than three.' : f.prompts < 2 ? 'Answering a prompt or two is the quickest win for you.' : null),
  },
  {
    key: 'photos',
    ask: 'Which photos should I use?',
    words: ['which photo*', 'what photo*', 'best photo*', 'good photo*', 'my photo*', 'my pic*', 'profile pic*', 'selfie*', 'konsi photo'],
    answer: ['First a clear one of your face in daylight. Then you doing something, then one that shows your whole self.', 'Recent ones. You want them to recognise you, not to be surprised.'],
    steps: ['Skip sunglasses, heavy filters and group photos where nobody knows which one is you.', 'The Profile coach checks light and sharpness for you.'],
    actions: ['photos', 'coach'],
  },
  {
    key: 'bio',
    ask: 'What do I write about myself?',
    words: ['my bio', 'about myself', 'write a bio', 'bio idea*', 'about me', 'describe myself', 'bio kya'],
    answer: ['Two or three lines: something you love, something you do, and an easy question for them.', 'Write it as you’d say it. Read it out loud once.'],
    steps: ['Open your bio and ask for ideas there. You can change every word.'],
    actions: ['bio'],
  },
  {
    key: 'real_person',
    ask: 'How do I know they’re real?',
    words: ['is this real', 'are they real', 'is he real', 'is she real', 'they’re real', 'he’s real', 'she’s real', 'is this person real', 'real person', 'look like their photo*', 'look like his photo*', 'look like her photo*', 'fake profile*', 'fake account*', 'catfish*', 'trust them', 'trust him', 'trust her', 'scam*', 'genuine', 'verified', 'fraud*', 'asli', 'नकली', 'धोखा', 'નકલી'],
    answer: ['Look for the verified badge: they did a live face scan that matches their photos. It proves the face, not the story.', 'A video call settles most doubts. Someone who always has a reason not to is telling you something.'],
    steps: ['Be careful with anyone who wants to leave the app quickly, or talks about money or investments.', 'Never share codes, documents or bank details.', 'Not sure? Report them. We’d rather look once too often.'],
    actions: ['chats', 'safety'],
  },
  {
    key: 'number',
    ask: 'Should I share my number?',
    words: ['my number', 'phone number', 'share number', 'whatsapp', 'insta*', 'telegram', 'social media', 'number de*', 'number dena'],
    answer: ['Not at the start. You can’t take a number back, and it can lead to your name, address and accounts.', 'Messages, calls and photos all work here without it.'],
    steps: ['Wait until you’ve met, or at least had a video call.', 'If someone insists, say “I keep it on here for now”. The right person won’t mind.'],
    actions: ['chats', 'privacy'],
  },
  {
    key: 'privacy',
    ask: 'Who can see my profile?',
    words: ['who can see', 'privacy', 'hide my*', 'hide from', 'private', 'someone i know', 'colleague*', 'kaun dekh*'],
    answer: ['People who fit your filters and whose filters you fit, while your profile is on. Nobody sees your phone number, email or exact place.', 'You can blur your photos until you match, and hide details such as your job.'],
    steps: ['Open Privacy to see everything in one place and change it.'],
    actions: ['privacy', 'pause'],
  },
  {
    key: 'take_break',
    ask: 'I need a break from dating',
    words: ['take a break', 'need a break', 'break from dating', 'tired of dating', 'tired of this', 'burn* out', 'burnout', 'exhaust*', 'delete my account', 'delete account', 'thak gay*'],
    answer: ['Good idea when it starts to feel like work. Dating goes better when you want to.', 'Pausing hides you from Discover. Your matches and chats stay, and you can come back any day.'],
    steps: ['On your Profile page, switch on “Pause discovery”.'],
    actions: ['pause'],
  },
];

const byKey = new Map(TOPICS.map((t) => [t.key, t]));
export const topicOf = (key) => byKey.get(key) ?? null;

/** Apostrophes are often left out when typing (“dont”, “im”), so both sides are compared without them. */
const tidy = (text) => plain(text).replace(/['’‘`´]/g, '');
const PATTERNS = TOPICS.map((t) => ({
  topic: t,
  // One pattern per phrase, so a long phrase can count for more than a single word.
  phrases: t.words.map((w) => ({ re: wordsPattern([tidy(w)]), weight: w.split(' ').length * 2 - (w.endsWith('*') ? 0.5 : 0) })),
}));

/** The topic a question is about, or null. Anything urgent wins, however much else the question mentions, and a
 *  person who may be hurt comes before lost money. */
export function findTopic(question) {
  const text = tidy(question);
  const scored = PATTERNS.map(({ topic, phrases }) => ({ topic, score: phrases.reduce((sum, p) => sum + (p.re.test(text) ? p.weight : 0), 0) })).filter((s) => s.score > 0);
  if (!scored.length) return null;
  const urgent = scored.filter((s) => s.topic.urgent);
  const hurt = urgent.filter((s) => s.topic.key !== 'money');
  return [hurt, urgent, scored].find((l) => l.length).reduce((best, s) => (s.score > best.score ? s : best)).topic;
}

/** What to offer as ready questions: what fits the member's moment first, then the usual ones. */
export function suggestedTopics(facts, { dateSoon = false, limit = 6 } = {}) {
  const keys = [
    ...(dateSoon ? ['first_date', 'nervous'] : []),
    ...(facts.newMatches ? ['first_message'] : []),
    ...(facts.readyForDate ? ['ask_out', 'date_ideas'] : []),
    ...(facts.openChats ? ['keep_going'] : ['no_matches', 'profile']),
    'first_message', 'ask_out', 'first_date', 'say_no', 'real_person', 'number', 'no_reply', 'intentions',
  ];
  return [...new Set(keys)].slice(0, limit).map(topicView);
}

export const topicView = (topicOrKey) => {
  const t = typeof topicOrKey === 'string' ? topicOf(topicOrKey) : topicOrKey;
  return { key: t.key, question: t.ask };
};

/** The ready-made answer, with a line about the member's own situation where there is one. */
export function answerFor(topic, facts) {
  const personal = facts ? (topic.personal?.(facts) ?? null) : null;
  return { topic: topic.key, title: topic.ask, urgent: Boolean(topic.urgent), answer: personal ? [...topic.answer, personal] : topic.answer, steps: topic.steps, actions: topic.actions };
}
