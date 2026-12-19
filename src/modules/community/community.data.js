import { prisma } from '../../common/prisma.js';
import { getSettings } from '../../common/settings.js';
import { deletePosts } from './clubs.service.js';

/** What happens to community data over time, when an account is deleted, and in a member's copy of their data. */
const DAY = 86_400_000;
/** After the time to appeal has passed, so a decision under appeal can still be undone. */
const AFTER_APPEAL_DAYS = 30;

/** Scheduled: photos uploaded for a post that never went up, and what staff removed once it can't come back. */
export async function clubsSweep(now = new Date()) {
  const keep = ((await getSettings())['appeals.window_days'] + AFTER_APPEAL_DAYS) * DAY;
  const old = { status: 'removed', removed_at: { lt: new Date(now.getTime() - keep) } };
  const posts = await deletePosts({ OR: [old, { status: 'pending_upload', created_date: { lt: new Date(now.getTime() - DAY) } }] }, 500);
  const comments = await prisma.tbl_club_comment.deleteMany({ where: old });
  return posts + comments.count;
}

/** Inside the account deletion. The caller has collected the photos' keys and removes the files afterwards. */
export async function forgetCommunity(tx, userId) {
  const mine = { user_id: userId };
  await tx.tbl_club_comment.deleteMany({ where: mine });
  await tx.tbl_club_post_like.deleteMany({ where: mine });
  await tx.tbl_club_post.deleteMany({ where: mine });
  await tx.tbl_club_member.deleteMany({ where: mine });
  await tx.tbl_event_guest.deleteMany({ where: mine });
  await tx.tbl_event.deleteMany({ where: { suggested_by: userId, status: { in: ['suggested', 'declined'] } } });
  // One that staff published stays, without who had the idea.
  await tx.tbl_event.updateMany({ where: { suggested_by: userId }, data: { suggested_by: null } });
}

export async function communityForExport(userId) {
  const [clubs, posts, comments, likes, going, suggested] = await Promise.all([
    prisma.tbl_club_member.findMany({ where: { user_id: userId }, include: { club: { select: { name: true } } }, orderBy: { joined_at: 'asc' } }),
    prisma.tbl_club_post.findMany({ where: { user_id: userId, status: { not: 'pending_upload' } }, include: { club: { select: { name: true } } }, orderBy: { post_id: 'asc' } }),
    prisma.tbl_club_comment.findMany({ where: { user_id: userId }, orderBy: { comment_id: 'asc' } }),
    prisma.tbl_club_post_like.findMany({ where: { user_id: userId }, orderBy: { created_date: 'asc' } }),
    prisma.tbl_event_guest.findMany({ where: { user_id: userId }, include: { event: { select: { title: true, starts_at: true } } }, orderBy: { created_date: 'asc' } }),
    prisma.tbl_event.findMany({ where: { suggested_by: userId }, orderBy: { event_id: 'asc' } }),
  ]);
  return {
    clubs: clubs.map((m) => ({ club: m.club.name, joinedAt: m.joined_at, muted: m.muted })),
    posts: posts.map((p) => ({ club: p.club.name, text: p.body, withPhoto: Boolean(p.storage_key), at: p.created_date, takenDownAt: p.removed_at })),
    comments: comments.map((c) => ({ postId: c.post_id.toString(), text: c.body, at: c.created_date, takenDownAt: c.removed_at })),
    postsLiked: likes.map((l) => ({ postId: l.post_id.toString(), at: l.created_date })),
    eventsGoing: going.map((g) => ({ event: g.event.title, startsAt: g.event.starts_at, saidYesAt: g.created_date })),
    eventsSuggested: suggested.map((e) => ({ title: e.title, about: e.about, place: e.place, startsAt: e.starts_at, status: e.status, answer: e.review_note })),
  };
}
