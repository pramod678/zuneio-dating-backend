/**
 * Words the "offensive messages" filter hides (chat/messageFilter.js), in the languages members here write in
 * most. A trailing * matches any ending. It only hides a message from a member who switched the filter on, and
 * they can still open it; it never blocks, reports or counts against anyone.
 */
export const OFFENSIVE = [
  // English
  'fuck*', 'motherfuck*', 'bitch*', 'slut*', 'whore*', 'cunt*', 'asshole*', 'bastard*', 'dick', 'dicks', 'dickpic*', 'dick pic*', 'pussy', 'blowjob*',
  'nudes', 'send nude*', 'boobs', 'tits', 'horny', 'rape*', 'kys', 'kill yourself', 'go die',
  // Hindi in Latin letters
  'chutiya*', 'chutiye*', 'madarchod*', 'behenchod*', 'bhenchod*', 'bhosdi*', 'bhosadi*', 'randi', 'gaand*', 'gandu*', 'lund', 'lauda', 'laude', 'chudai*', 'chodna', 'haramzad*', 'harami*',
  // Hindi
  'चूतिय*', 'मादरचोद*', 'बहनचोद*', 'भोसड़ी*', 'रंडी*', 'गांड*', 'गांडू*', 'लंड*', 'लौड़ा', 'चुदाई', 'हरामी*', 'हरामज़ाद*',
  // Gujarati
  'ભોસડી*', 'રંડી*', 'ગાંડ', 'લોડો', 'લોડા', 'મધરચોદ*', 'બેનચોદ*', 'ચૂતિય*', 'હરામી*',
];
