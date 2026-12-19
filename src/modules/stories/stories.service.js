import crypto from 'node:crypto';
import { prisma } from '../../common/prisma.js';
import { openText, sealText } from '../../common/crypto.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { logger } from '../../common/logger.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { cleanPhoto, passes } from '../../common/sharedPhoto.js';
import { moderationProvider, storage } from '../../providers/index.js';
import { emitToUser } from '../../realtime/socket.js';
import { requireFeature } from '../billing/billing.service.js';
import { PHOTO_MIME } from '../chat/chat.media.js';
import { normalizeBody, sendMessage } from '../chat/chat.service.js';
import { isOffensive } from '../chat/messageFilter.js';
import { photoUrl } from '../profiles/profile.serializer.js';

/**
 * Stories: a photo, with an optional line of text, that a member's matches see for a day. Nobody else does, so
 * there is no public wall to watch over. Each photo is checked on this server before anyone sees it, the place it
 * was taken is removed, and the picture is deleted when the story is over. Sharing one can need a plan; looking,
 * answering, reporting and taking one's own down never do.
 */
const HOUR = 3_600_000;
const LINK_SECONDS = 3600;
/** The most stories sent to one app at a time, newest first. */
const LIST_MAX = 300;

const context = (storyId) => `story:${storyId}`;
const isUp = (now = new Date()) => ({ status: 'live', expires_at: { gt: now } });
const gone = () => notFound('STORY_GONE', 'This story isn’t there any more');

async function requireOn() {
  const s = await getSettings();
  if (s['stories.enabled'] !== 1) throw forbidden('STORIES_OFF', 'Stories aren’t available at the moment');
  return s;
}

/** Members matched with this one now, whose accounts are in order. */
const matchedWith = (userId, now = new Date()) => ({
  is_deleted: false,
  banned_at: null,
  AND: [
    { OR: [{ matches_low: { some: { user_high_id: userId, status: 'active' } } }, { matches_high: { some: { user_low_id: userId, status: 'active' } } }] },
    { OR: [{ suspended_until: null }, { suspended_until: { lt: now } }] },
  ],
});

const CARD = { select: { user_id: true, profile: { select: { display_name: true } }, media: { where: { is_deleted: false, moderation_status: 'approved' }, orderBy: { display_order: 'asc' }, take: 1 } } };
const cardView = (u) => ({ userId: u.user_id.toString(), name: u.profile?.display_name ?? 'Member', photoUrl: u.media[0] ? photoUrl(u.media[0]) : null });

function captionOf(s) {
  if (!s.caption_enc) return null;
  try {
    return openText(s.caption_enc, context(s.story_id));
  } catch (err) {
    logger.error({ err, storyId: s.story_id.toString() }, 'a story’s words could not be decrypted');
    return null;
  }
}

/** The link stops working when the story does. */
function storyView(s, now = new Date()) {
  const left = Math.max(1, Math.floor((s.expires_at - now) / 1000));
  return {
    id: s.story_id.toString(),
    photoUrl: storage.createDownloadUrl(s.storage_key, Math.min(left, LINK_SECONDS)),
    width: s.width,
    height: s.height,
    caption: captionOf(s),
    createdAt: s.published_at,
    expiresAt: s.expires_at,
  };
}

/** Open Chats pages of these members fetch the row again. */
async function changed(userId) {
  const people = await prisma.tbl_user_master.findMany({ where: matchedWith(userId), select: { user_id: true }, take: 2000 });
  for (const id of [userId, ...people.map((p) => p.user_id)]) emitToUser(id, 'stories:changed', {});
}

/** My own, then my matches': those with something new first, then the newest. Each person's stories run oldest to newest. */
export async function stories(userId, now = new Date()) {
  const s = await requireOn();
  const [mine, theirs] = await Promise.all([
    ifMigrated(() => prisma.tbl_story.findMany({ where: { user_id: userId, ...isUp(now) }, include: { _count: { select: { views: { where: { viewer: matchedWith(userId, now) } } } } }, orderBy: { published_at: 'asc' } }), []),
    ifMigrated(() => prisma.tbl_story.findMany({ where: { ...isUp(now), user: matchedWith(userId, now) }, include: { user: CARD, views: { where: { viewer_user_id: userId }, select: { viewed_at: true } } }, orderBy: { published_at: 'desc' }, take: LIST_MAX }), []),
  ]);
  const people = new Map();
  for (const story of theirs) {
    const id = story.user_id.toString();
    if (!people.has(id)) people.set(id, { ...cardView(story.user), unseen: 0, items: [] });
    const person = people.get(id);
    const seen = story.views.length > 0;
    person.items.unshift({ ...storyView(story, now), seen });
    if (!seen) person.unseen += 1;
  }
  return {
    hours: s['stories.hours'],
    mine: mine.map((x) => ({ ...storyView(x, now), views: x._count.views })),
    // Sorting keeps the order within each half, so it stays newest first.
    people: [...people.values()].sort((a, b) => Number(b.unseen > 0) - Number(a.unseen > 0)),
  };
}

/** Step 1: checks, then a signed upload link. */
export async function startStory(user, { mimeType, sizeBytes }) {
  const s = await requireOn();
  await requireFeature(user.user_id, 'stories');
  if (!PHOTO_MIME.includes(mimeType)) throw badRequest('MEDIA_TYPE_NOT_ALLOWED', 'Choose a JPEG, PNG, WebP or HEIC photo');
  if (sizeBytes > s['media.max_bytes']) throw badRequest('MEDIA_TOO_LARGE', 'This photo is too large');
  // Room for photos that turn out not to be allowed; what is shared has its own limit.
  await consume(`stories:uploads:${user.user_id}`, s['stories.per_day'] * 3, 86_400, 'STORY_DAILY_LIMIT', 'You have tried a lot of photos today. Try again tomorrow.');
  const key = `quarantine/stories/${user.user_id}/${crypto.randomUUID()}`;
  const story = await prisma.tbl_story.create({ data: { user_id: user.user_id, quarantine_key: key } });
  return { id: story.story_id.toString(), upload: await storage.createUploadUrl({ key, mimeType, maxBytes: sizeBytes }) };
}

async function refuse(story, error) {
  await prisma.tbl_story.deleteMany({ where: { story_id: story.story_id, status: 'pending_upload' } });
  await storage.remove(story.quarantine_key).catch(() => {});
  throw error;
}

/** Step 2: the uploaded photo is checked and goes up. Sharing the same one again returns it. */
export async function publishStory(user, storyId, { caption }) {
  const s = await requireOn();
  const story = await prisma.tbl_story.findFirst({ where: { story_id: storyId, user_id: user.user_id } });
  if (!story) throw gone();
  if (story.status === 'live') return { story: { ...storyView(story), views: 0 }, duplicate: true };
  await requireFeature(user.user_id, 'stories');
  const text = normalizeBody(caption ?? '').replace(/\s*\n\s*/g, ' ');
  const max = s['stories.caption_max'];
  if ([...text].length > max) throw badRequest('VALIDATION_FAILED', `Use up to ${max} characters`);
  if (text && isOffensive(text)) throw badRequest('STORY_WORDS_NOT_ALLOWED', 'Please choose kinder words for your story');

  let input;
  try {
    input = await storage.read(story.quarantine_key);
  } catch {
    throw badRequest('MEDIA_NOT_UPLOADED', 'Upload has not finished yet');
  }
  const photo = await cleanPhoto(input);
  if (!photo) await refuse(story, badRequest('STORY_PHOTO_REJECTED', 'This photo can’t be opened. Try another one.'));
  let check;
  try {
    check = await moderationProvider.checkImage(photo.data, { requireFace: false });
  } catch (err) {
    logger.error({ err }, 'a story photo could not be checked');
    throw conflict('STORY_NOT_CHECKED', 'We couldn’t check this photo just now. Please try again in a moment.');
  }
  if (!passes(check)) await refuse(story, badRequest('STORY_PHOTO_REJECTED', 'This photo can’t be shared as a story. Try another one.'));

  await consume(`stories:${user.user_id}`, s['stories.per_day'], 86_400, 'STORY_DAILY_LIMIT', `You can share up to ${s['stories.per_day']} stories a day`);
  const key = `stories/${user.user_id}/${crypto.randomUUID()}.jpg`;
  await storage.write(key, photo.data);
  const now = new Date();
  // The same one shared twice at once goes up once.
  const { count } = await prisma.tbl_story.updateMany({
    where: { story_id: storyId, status: 'pending_upload' },
    data: { status: 'live', storage_key: key, caption_enc: text ? sealText(text, context(storyId)) : null, width: photo.info.width, height: photo.info.height, published_at: now, expires_at: new Date(now.getTime() + s['stories.hours'] * HOUR) },
  });
  if (!count) await storage.remove(key).catch(() => {});
  await storage.remove(story.quarantine_key).catch(() => {});
  const live = await prisma.tbl_story.findUnique({ where: { story_id: storyId } });
  if (!live) throw gone();
  if (count) await changed(user.user_id);
  return { story: { ...storyView(live), views: 0 }, duplicate: !count };
}

/** A match's story that is still up. Anyone else gets "not there". */
async function storyFor(userId, storyId) {
  const story = await prisma.tbl_story.findFirst({ where: { story_id: storyId, ...isUp(), user: matchedWith(userId) } });
  if (!story) throw gone();
  return story;
}

export async function markSeen(userId, storyId) {
  await requireOn();
  await storyFor(userId, storyId);
  await prisma.tbl_story_view.createMany({ data: [{ story_id: storyId, viewer_user_id: userId }], skipDuplicates: true });
  return { seen: true };
}

/** For its owner: who looked, newest first. Someone they are no longer matched with isn't listed. */
export async function viewersOf(userId, storyId) {
  await requireOn();
  const story = await prisma.tbl_story.findFirst({ where: { story_id: storyId, user_id: userId, ...isUp() } });
  if (!story) throw gone();
  const where = { story_id: storyId, viewer: matchedWith(userId) };
  const [total, rows] = await Promise.all([prisma.tbl_story_view.count({ where }), prisma.tbl_story_view.findMany({ where, include: { viewer: CARD }, orderBy: [{ viewed_at: 'desc' }, { viewer_user_id: 'asc' }], take: 200 })]);
  return { total, items: rows.map((r) => ({ ...cardView(r.viewer), seenAt: r.viewed_at })) };
}

/** An ordinary message in the chat with the story's owner, which shows them what it answers. */
export async function replyToStory(user, storyId, { body, clientMessageId }) {
  await requireOn();
  const story = await storyFor(user.user_id, storyId);
  const [low, high] = user.user_id < story.user_id ? [user.user_id, story.user_id] : [story.user_id, user.user_id];
  const conversation = await prisma.tbl_conversation.findFirst({ where: { is_open: true, match: { user_low_id: low, user_high_id: high, status: 'active' } }, select: { conversation_id: true } });
  if (!conversation) throw gone();
  return sendMessage(user, conversation.conversation_id, { body, clientMessageId }, { prepare: async () => ({ gif: { story: { id: story.story_id.toString(), key: story.storage_key, expiresAt: story.expires_at.toISOString() } } }) });
}

const removeFiles = async (story) => {
  for (const key of [story.storage_key, story.quarantine_key].filter(Boolean)) await storage.remove(key);
};

/** Takes one's own story down at once, whether or not stories are still switched on. */
export async function deleteStory(userId, storyId) {
  const story = await prisma.tbl_story.findFirst({ where: { story_id: storyId, user_id: userId } });
  if (!story) throw gone();
  // Out of sight first; if a file can't be removed now, the sweep tries again.
  await prisma.tbl_story.update({ where: { story_id: storyId }, data: { expires_at: new Date() } });
  await changed(userId);
  try {
    await removeFiles(story);
    await prisma.tbl_story.deleteMany({ where: { story_id: storyId } });
  } catch (err) {
    logger.error({ err, storyId: storyId.toString() }, 'a story’s photo could not be removed yet');
  }
  return { deleted: true };
}

/** Scheduled: stories that are over, and photos uploaded for one but never shared, with their files. */
export async function storiesSweep(now = new Date()) {
  const rows = await prisma.tbl_story.findMany({
    where: { OR: [{ expires_at: { lte: now } }, { status: 'pending_upload', created_date: { lt: new Date(now.getTime() - 24 * HOUR) } }] },
    orderBy: { story_id: 'asc' },
    take: 500,
  });
  let removed = 0;
  for (const story of rows) {
    try {
      await removeFiles(story);
      await prisma.tbl_story.deleteMany({ where: { story_id: story.story_id } });
      removed += 1;
    } catch (err) {
      logger.error({ err, storyId: story.story_id.toString() }, 'an old story could not be removed');
    }
  }
  return removed;
}

// ─────────────────────────────────────────────── Reports and staff

/** A reported story is copied into the report, so it is still there when a person looks and the story is over. */
export async function storyEvidence(reporterId, reportedId, ref) {
  if (!/^\d{1,19}$/.test(ref ?? '')) throw badRequest('SAFE_INVALID_CONTENT', 'Choose the story to report');
  // Members often report after ending the match, so any match between the two counts.
  const pair = { OR: [{ matches_low: { some: { user_high_id: reporterId } } }, { matches_high: { some: { user_low_id: reporterId } } }] };
  const story = await prisma.tbl_story.findFirst({ where: { story_id: BigInt(ref), user_id: reportedId, status: 'live', user: pair } });
  if (!story) throw gone();
  const key = `evidence/${crypto.randomUUID()}.jpg`;
  let media = null;
  try {
    await storage.write(key, await storage.read(story.storage_key));
    media = { kind: 'photo', key, mimeType: 'image/jpeg' };
  } catch (err) {
    logger.error({ err, storyId: ref }, 'a reported story’s photo could not be copied');
  }
  const caption = captionOf(story);
  return [{ messageId: `story-${story.story_id}`, from: 'reported', reported: true, sentAt: story.published_at.toISOString(), text: caption ? `[Story] ${caption}` : '[Story]', ...(media ? { media } : {}) }];
}

/** Reported stories that are still up, for the case page. Staff don't see a member's other stories. */
export async function reportedStories(userId, refs) {
  const ids = refs.filter((r) => /^\d{1,19}$/.test(r ?? '')).map(BigInt);
  if (!ids.length) return [];
  const rows = await ifMigrated(() => prisma.tbl_story.findMany({ where: { user_id: userId, story_id: { in: ids }, ...isUp() }, orderBy: { story_id: 'asc' } }), []);
  return rows.map((r) => ({ id: r.story_id.toString(), url: storage.createDownloadUrl(r.storage_key, 900), caption: captionOf(r), expiresAt: r.expires_at }));
}

export const storyRecord = (r) => ({ sharedAt: r.published_at, endsAt: r.expires_at, words: captionOf(r) });
