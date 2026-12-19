import { storage } from '../../providers/index.js';

/**
 * Messages that are more than their text: a video, or an answer to a story. Like gifts they are stored as ordinary
 * text messages with the details beside them (tbl_message.gif), so app versions without them still show what was
 * said, and reports, the filter, unsending and data export treat them like any other message.
 */
const LINK_SECONDS = 3600;
const isText = (m) => (m.kind ?? 'text') === 'text';

export const VIDEO_TEXT = '🎥 Video message';
/** What an app version without video messages shows. */
export const VIDEO_BODY = `${VIDEO_TEXT}. Update the app to watch it.`;
export const isVideo = (m) => isText(m) && Boolean(m.gif?.video);
export const isStoryReply = (m) => isText(m) && Boolean(m.gif?.story);

/** For the receiver it starts covered unless a check cleared it; `check` says why. */
export function videoOnMessage(m, mine) {
  const v = m.gif.video;
  return {
    url: storage.createDownloadUrl(v.key, LINK_SECONDS, { contentType: 'video/mp4' }),
    width: v.width,
    height: v.height,
    durationMs: v.durationMs,
    mirrored: v.mirrored === true,
    covered: !mine && v.check !== 'clear',
    check: v.check,
  };
}

/** The story a message answers: always the receiver's own. Its picture goes when the story does. */
export function storyOnMessage(m, mine, now = new Date()) {
  const left = Math.floor((new Date(m.gif.story.expiresAt) - now) / 1000);
  return { mine: !mine, photoUrl: left > 0 ? storage.createDownloadUrl(m.gif.story.key, Math.min(left, LINK_SECONDS)) : null };
}
