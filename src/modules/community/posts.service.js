import crypto from 'node:crypto';
import { prisma } from '../../common/prisma.js';
import { redis } from '../../common/redis.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { logger } from '../../common/logger.js';
import { consume } from '../../common/rateLimit.js';
import { cleanPhoto, passes } from '../../common/sharedPhoto.js';
import { pageOf } from '../../common/validate.js';
import { moderationProvider, storage } from '../../providers/index.js';
import { PHOTO_MIME } from '../chat/chat.media.js';
import { notify } from '../notifications/notifications.service.js';
import { deletePosts } from './clubs.service.js';
import { cleanWords, photosAllowed, requirePart, writersFor, writerWhere } from './community.common.js';

/**
 * What members write in clubs. Only people who joined the club see it, newest first, with no ranking. Nothing is
 * given for posting or for likes. Each photo is checked on this server before anybody sees it.
 */
const DAY = 86_400_000;
const LINK_SECONDS = 3600;
/** At most one notice about comments on the same post in this time. */
const NOTICE_SECONDS = 3600;

const postGone = () => notFound('POST_GONE', 'This post isn’t there any more');
const commentGone = () => notFound('COMMENT_GONE', 'This comment isn’t there any more');

/** Posts this member can see: in a club they joined, by somebody they can see. */
const visibleTo = (userId) => ({ status: 'live', club: { is_activated: true, members: { some: { user_id: userId } } }, user: writerWhere(userId) });
const withDetails = (userId) => ({
  club: { select: { club_id: true, name: true } },
  likes: { where: { user_id: userId }, select: { user_id: true } },
  _count: { select: { likes: true, comments: { where: { status: 'live', user: writerWhere(userId) } } } },
});

const postView = (p, userId, writers) => ({
  id: p.post_id.toString(),
  club: { id: p.club.club_id.toString(), name: p.club.name },
  writer: writers(p.user_id),
  mine: p.user_id === userId,
  body: p.body,
  photoUrl: p.storage_key ? storage.createDownloadUrl(p.storage_key, LINK_SECONDS) : null,
  width: p.width,
  height: p.height,
  likes: p._count.likes,
  liked: p.likes.length > 0,
  comments: p._count.comments,
  at: p.created_date,
});

async function postPage(userId, where, { cursor, limit }) {
  const rows = await ifMigrated(
    () => prisma.tbl_club_post.findMany({ where: { AND: [visibleTo(userId), where, ...(cursor ? [{ post_id: { lt: BigInt(cursor) } }] : [])] }, include: withDetails(userId), orderBy: { post_id: 'desc' }, take: limit + 1 }),
    [],
  );
  const page = pageOf(rows, limit, (p) => p.post_id);
  const writers = await writersFor(userId, page.items.map((p) => p.user_id));
  return { ...page, items: page.items.map((p) => postView(p, userId, writers)) };
}

/** Everything new in the clubs a member joined. */
export async function feed(userId, page) {
  await requirePart('feed');
  return postPage(userId, {}, page);
}

const membership = (userId, clubId) => prisma.tbl_club_member.findFirst({ where: { club_id: clubId, user_id: userId, club: { is_activated: true } } });

async function requireMember(userId, clubId) {
  if (!(await membership(userId, clubId))) throw forbidden('CLUB_NOT_JOINED', 'Join the club first');
}

export async function clubPosts(userId, clubId, page) {
  await requirePart('feed');
  await requireMember(userId, clubId);
  if (!page.cursor) await prisma.tbl_club_member.updateMany({ where: { club_id: clubId, user_id: userId }, data: { last_seen_at: new Date() } });
  return postPage(userId, { club_id: clubId }, page);
}

async function onePost(userId, postId) {
  const p = await prisma.tbl_club_post.findFirst({ where: { AND: [visibleTo(userId), { post_id: postId }] }, include: withDetails(userId) });
  if (!p) throw postGone();
  return postView(p, userId, await writersFor(userId, [p.user_id]));
}

export async function postDetail(userId, postId) {
  await requirePart('feed');
  return onePost(userId, postId);
}

/** Most spam comes from accounts made for it, so a new one reads first. */
function requireSettledIn(user, s) {
  const days = s['community.posts_after_days'];
  if (days > 0 && user.created_date && Date.now() - user.created_date.getTime() < days * DAY) {
    throw forbidden('CLUB_TOO_NEW', days === 1 ? 'You can write in clubs from your second day here. Until then, have a look around.' : `You can write in clubs once you’ve been here for ${days} days. Until then, have a look around.`);
  }
}

const countPost = (userId, s) => consume(`clubs:posts:${userId}`, s['community.posts_per_day'], 86_400, 'CLUB_DAILY_LIMIT', `You can post ${s['community.posts_per_day']} times a day`);

async function photoUpload(post, { mimeType, sizeBytes }) {
  return { id: post.post_id.toString(), upload: await storage.createUploadUrl({ key: post.quarantine_key, mimeType, maxBytes: sizeBytes }) };
}

/** Words only: goes up at once. With a photo: returns where to upload it; publishPost() then checks it and puts both up. */
export async function createPost(user, clubId, { body, photo, clientId }) {
  const s = await requirePart('feed');
  const userId = user.user_id;
  await requireMember(userId, clubId);
  if (clientId) {
    const prior = await prisma.tbl_club_post.findFirst({ where: { user_id: userId, client_id: clientId } });
    if (prior?.status === 'live') return { post: await onePost(userId, prior.post_id), duplicate: true };
    if (prior?.status === 'removed') throw postGone();
    // Chosen again after an upload that didn't finish.
    if (prior) await deletePosts({ post_id: prior.post_id });
  }
  requireSettledIn(user, s);
  const text = cleanWords(body, s['community.post_max']);
  if (!text && !photo) throw badRequest('VALIDATION_FAILED', 'Write something, or add a photo');
  const row = { club_id: clubId, user_id: userId, body: text, client_id: clientId ?? null };
  if (photo) {
    if (!photosAllowed()) throw forbidden('CLUB_PHOTOS_OFF', 'Photos can’t be added at the moment');
    if (!PHOTO_MIME.includes(photo.mimeType)) throw badRequest('MEDIA_TYPE_NOT_ALLOWED', 'Choose a JPEG, PNG, WebP or HEIC photo');
    if (photo.sizeBytes > s['media.max_bytes']) throw badRequest('MEDIA_TOO_LARGE', 'This photo is too large');
    // Room for photos that turn out not to be allowed; what goes up has its own limit.
    await consume(`clubs:uploads:${userId}`, s['community.posts_per_day'] * 3, 86_400, 'CLUB_DAILY_LIMIT', 'You have tried a lot of photos today. Try again tomorrow.');
    const post = await prisma.tbl_club_post.create({ data: { ...row, status: 'pending_upload', quarantine_key: `quarantine/clubs/${userId}/${crypto.randomUUID()}` } });
    return { ...(await photoUpload(post, photo)), duplicate: false };
  }
  await countPost(userId, s);
  const { count } = await prisma.tbl_club_post.createMany({ data: [row], skipDuplicates: true });
  const post = await prisma.tbl_club_post.findFirst({ where: { user_id: userId, ...(clientId ? { client_id: clientId } : {}) }, orderBy: { post_id: 'desc' }, select: { post_id: true } });
  return { post: await onePost(userId, post.post_id), duplicate: !count };
}

async function refuse(post, error) {
  await deletePosts({ post_id: post.post_id, status: 'pending_upload' });
  throw error;
}

/** The photo has been uploaded: it is checked, and the post goes up. Doing it again returns the post. */
export async function publishPost(user, postId) {
  const s = await requirePart('feed');
  const userId = user.user_id;
  const post = await prisma.tbl_club_post.findFirst({ where: { post_id: postId, user_id: userId, status: { not: 'removed' } } });
  if (!post) throw postGone();
  if (post.status === 'live') return { post: await onePost(userId, postId), duplicate: true };
  await requireMember(userId, post.club_id);

  let input;
  try {
    input = await storage.read(post.quarantine_key);
  } catch {
    throw badRequest('MEDIA_NOT_UPLOADED', 'Upload has not finished yet');
  }
  const photo = await cleanPhoto(input);
  if (!photo) await refuse(post, badRequest('CLUB_PHOTO_REJECTED', 'This photo can’t be opened. Try another one.'));
  let check;
  try {
    check = await moderationProvider.checkImage(photo.data, { requireFace: false });
  } catch (err) {
    logger.error({ err }, 'a photo for a club could not be checked');
    throw conflict('CLUB_PHOTO_NOT_CHECKED', 'We couldn’t check this photo just now. Please try again in a moment.');
  }
  if (!passes(check)) await refuse(post, badRequest('CLUB_PHOTO_REJECTED', 'This photo can’t be shared here. Try another one.'));

  await countPost(userId, s);
  const key = `clubs/${userId}/${crypto.randomUUID()}.jpg`;
  await storage.write(key, photo.data);
  // The same one sent twice at once goes up once.
  const { count } = await prisma.tbl_club_post.updateMany({ where: { post_id: postId, status: 'pending_upload' }, data: { status: 'live', storage_key: key, width: photo.info.width, height: photo.info.height, created_date: new Date() } });
  if (!count) await storage.remove(key).catch(() => {});
  await storage.remove(post.quarantine_key).catch(() => {});
  return { post: await onePost(userId, postId), duplicate: !count };
}

/** One's own, at any time, also while clubs are switched off. One that staff took down stays for the appeal. */
export async function deletePost(userId, postId) {
  if (!(await deletePosts({ post_id: postId, user_id: userId, status: { not: 'removed' } }))) throw postGone();
  return { deleted: true };
}

export async function likePost(userId, postId, liked) {
  await requirePart('feed');
  if (!(await prisma.tbl_club_post.count({ where: { AND: [visibleTo(userId), { post_id: postId }] } }))) throw postGone();
  await consume(`clubs:likes:${userId}`, 60, 60, 'RATE_LIMITED', 'That’s a lot at once. Try again in a minute.');
  const row = { post_id: postId, user_id: userId };
  if (liked) await prisma.tbl_club_post_like.createMany({ data: [row], skipDuplicates: true });
  else await prisma.tbl_club_post_like.deleteMany({ where: row });
  return { liked, likes: await prisma.tbl_club_post_like.count({ where: { post_id: postId } }) };
}

// ─────────────────────────────────────────────── Comments

const commentView = (c, userId, writers, postOwner) => ({
  id: c.comment_id.toString(),
  writer: writers(c.user_id),
  mine: c.user_id === userId,
  // Whoever wrote the post can take a comment under it away.
  canDelete: c.user_id === userId || postOwner === userId,
  body: c.body,
  at: c.created_date,
});

/** Newest first; the app shows them the other way round and asks for earlier ones. */
export async function comments(userId, postId, { cursor, limit }) {
  await requirePart('feed');
  const post = await prisma.tbl_club_post.findFirst({ where: { AND: [visibleTo(userId), { post_id: postId }] }, select: { user_id: true } });
  if (!post) throw postGone();
  const rows = await prisma.tbl_club_comment.findMany({ where: { post_id: postId, status: 'live', user: writerWhere(userId), ...(cursor ? { comment_id: { lt: BigInt(cursor) } } : {}) }, orderBy: { comment_id: 'desc' }, take: limit + 1 });
  const page = pageOf(rows, limit, (c) => c.comment_id);
  const writers = await writersFor(userId, page.items.map((c) => c.user_id));
  return { ...page, items: page.items.map((c) => commentView(c, userId, writers, post.user_id)) };
}

/** Says nothing about the club or the words: it can show on a lock screen. */
async function tellWriter(post, commenterId) {
  if (post.user_id === commenterId) return;
  const m = await membership(post.user_id, post.club_id);
  if (!m || m.muted) return;
  const first = await redis.set(`club:told:${post.post_id}`, '1', 'EX', NOTICE_SECONDS, 'NX');
  if (first !== 'OK') return;
  await notify(post.user_id, { category: 'community', title: 'New comment', body: 'Somebody commented on your post.', deepLink: `zuneio://club-post/${post.post_id}`, replaceUnread: true });
}

export async function addComment(user, postId, { body, clientId }) {
  const s = await requirePart('feed');
  const userId = user.user_id;
  const post = await prisma.tbl_club_post.findFirst({ where: { AND: [visibleTo(userId), { post_id: postId }] }, select: { post_id: true, user_id: true, club_id: true } });
  if (!post) throw postGone();
  const viewOf = async (c) => commentView(c, userId, await writersFor(userId, [userId]), post.user_id);
  if (clientId) {
    const prior = await prisma.tbl_club_comment.findFirst({ where: { user_id: userId, client_id: clientId } });
    if (prior) return { comment: await viewOf(prior), duplicate: true };
  }
  requireSettledIn(user, s);
  const text = cleanWords(body, s['community.comment_max']).replace(/\s*\n\s*/g, ' ');
  if (!text) throw badRequest('VALIDATION_FAILED', 'Write something first');
  await consume(`clubs:comments:${userId}`, s['community.comments_per_day'], 86_400, 'CLUB_DAILY_LIMIT', `You can write ${s['community.comments_per_day']} comments a day`);
  const row = { post_id: postId, user_id: userId, body: text, client_id: clientId ?? null };
  const { count } = await prisma.tbl_club_comment.createMany({ data: [row], skipDuplicates: true });
  const c = await prisma.tbl_club_comment.findFirst({ where: { user_id: userId, ...(clientId ? { client_id: clientId } : {}) }, orderBy: { comment_id: 'desc' } });
  if (count) await tellWriter(post, userId);
  return { comment: await viewOf(c), duplicate: !count };
}

/** One's own, or one under one's own post. */
export async function deleteComment(userId, commentId) {
  const { count } = await prisma.tbl_club_comment.deleteMany({ where: { comment_id: commentId, status: 'live', OR: [{ user_id: userId }, { post: { user_id: userId } }] } });
  if (!count) throw commentGone();
  return { deleted: true };
}

// ─────────────────────────────────────────────── Reports and staff

const refOf = (ref, message) => {
  if (!/^\d{1,19}$/.test(ref ?? '')) throw badRequest('SAFE_INVALID_CONTENT', message);
  return BigInt(ref);
};
const sharedClub = (reporterId) => ({ club: { members: { some: { user_id: reporterId } } } });

/** A copy for the report, so it is still there when a person looks and its writer has deleted it. */
export async function postEvidence(reporterId, reportedId, ref) {
  const post = await prisma.tbl_club_post.findFirst({ where: { post_id: refOf(ref, 'Choose the post to report'), user_id: reportedId, status: 'live', ...sharedClub(reporterId) }, include: { club: { select: { name: true } } } });
  if (!post) throw postGone();
  let media = null;
  if (post.storage_key) {
    const key = `evidence/${crypto.randomUUID()}.jpg`;
    try {
      await storage.write(key, await storage.read(post.storage_key));
      media = { kind: 'photo', key, mimeType: 'image/jpeg' };
    } catch (err) {
      logger.error({ err, postId: ref }, 'a reported post’s photo could not be copied');
    }
  }
  return [{ messageId: `post-${post.post_id}`, from: 'reported', reported: true, sentAt: post.created_date.toISOString(), text: `[Post in ${post.club.name}] ${post.body}`.trim(), ...(media ? { media } : {}) }];
}

export async function commentEvidence(reporterId, reportedId, ref) {
  const c = await prisma.tbl_club_comment.findFirst({ where: { comment_id: refOf(ref, 'Choose the comment to report'), user_id: reportedId, status: 'live', post: sharedClub(reporterId) }, include: { post: { select: { club: { select: { name: true } } } } } });
  if (!c) throw commentGone();
  return [{ messageId: `comment-${c.comment_id}`, from: 'reported', reported: true, sentAt: c.created_date.toISOString(), text: `[Comment in ${c.post.club.name}] ${c.body}` }];
}

const idsIn = (refs) => refs.filter((r) => /^\d{1,19}$/.test(r ?? '')).map(BigInt);

/** Reported posts and comments that are still up, for the case page. */
export async function reportedClubContent(userId, { posts = [], comments: commentRefs = [] }) {
  const [postRows, commentRows] = await Promise.all([
    posts.length ? ifMigrated(() => prisma.tbl_club_post.findMany({ where: { user_id: userId, post_id: { in: idsIn(posts) }, status: 'live' }, orderBy: { post_id: 'asc' } }), []) : [],
    commentRefs.length ? ifMigrated(() => prisma.tbl_club_comment.findMany({ where: { user_id: userId, comment_id: { in: idsIn(commentRefs) }, status: 'live' }, orderBy: { comment_id: 'asc' } }), []) : [],
  ]);
  return {
    posts: postRows.map((p) => ({ id: p.post_id.toString(), body: p.body, url: p.storage_key ? storage.createDownloadUrl(p.storage_key, 900) : null })),
    comments: commentRows.map((c) => ({ id: c.comment_id.toString(), body: c.body })),
  };
}
