/**
 * DEV ONLY: lets synthetic demo members act, so one developer can try matching and chat alone.
 * Every action goes through the running API as that demo member, with a short-lived session that is
 * revoked straight after, so rules, limits, notifications and realtime delivery work as in the app.
 * Refuses to run in production and only ever acts as seeded demo members (@example.test).
 *
 *   npm run demo -- likes <you> [count]     demo members who fit your preferences (and you theirs) like you
 *   npm run demo -- message <you> [text]    your newest demo match sends you a message
 *   npm run demo -- dates <you>             up to four demo matches invite you on a date ("Plan a date")
 *
 * <you> is the phone number, email or user ID you sign in with.
 */
import { DEMO_EMAIL_DOMAIN, findAccount } from './demo-support.js'; // first: refuses production
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { env } from '../src/config/env.js';
import { prisma } from '../src/common/prisma.js';
import { redis } from '../src/common/redis.js';
import { issueSession, revokeSession } from '../src/modules/auth/auth.service.js';
import { blockedIdsFor, candidateWhere } from '../src/modules/discovery/discovery.service.js';
import { cellDistanceKm } from '../src/modules/discovery/geo.js';

const OPENERS = ['Hey! How’s your week going?', 'Hi! Your profile made me smile. What are you up to this weekend?', 'Hello! Coffee or chai, and where’s your favourite spot?'];

class Stop extends Error {}

async function actAs(member, path, body) {
  const session = await issueSession(member.user_id, { deviceId: 'demo-tools', deviceName: 'Demo tools (development)', platform: 'dev' });
  try {
    const res = await fetch(`${env.PUBLIC_BASE_URL}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Stop(`${member.profile.display_name}: ${json.error?.message ?? `HTTP ${res.status}`}`);
    return json.data;
  } finally {
    await revokeSession(member.user_id, BigInt(jwt.decode(session.accessToken).sid), 'demo_tools');
  }
}

/** Why the member cannot be liked yet, in the order they would fix it. */
async function notVisibleReason(you) {
  if (you.account_status !== 'active') return 'Finish onboarding in the app first.';
  if (!you.location_cell) return 'Share your approximate location in the app first.';
  if (you.profile.discovery_paused) return 'Turn discovery back on in the app first.';
  const approved = await prisma.tbl_profile_media.count({ where: { user_id: you.user_id, is_deleted: false, moderation_status: 'approved' } });
  if (!approved) return 'Your photo is not approved yet: approve it in the admin console under Photo review (keep `npm run dev` running so new photos are processed).';
  return 'Your profile is not visible in discovery yet.';
}

async function likes(you, count) {
  if (!you.discovery_eligible) throw new Stop(await notVisibleReason(you));
  const [blocked, likedYou, matches] = await Promise.all([
    blockedIdsFor(you.user_id),
    prisma.tbl_user_like.findMany({ where: { target_user_id: you.user_id }, select: { actor_user_id: true } }),
    prisma.tbl_match_master.findMany({ where: { OR: [{ user_low_id: you.user_id }, { user_high_id: you.user_id }] } }),
  ]);
  const exclude = [...blocked, ...likedYou.map((l) => l.actor_user_id), ...matches.flatMap((m) => [m.user_low_id, m.user_high_id])];
  const pool = (
    await prisma.tbl_user_master.findMany({
      where: { AND: [candidateWhere(you), { email: { endsWith: DEMO_EMAIL_DOMAIN } }, { user_id: { notIn: exclude } }] },
      include: { profile: true, preference: true, location_cell: true },
    })
  ).filter((c) => cellDistanceKm(you.location_cell.geohash, c.location_cell.geohash) <= Math.min(you.preference.distance_km, c.preference.distance_km));
  if (!pool.length) {
    throw new Stop('No demo member fits your preferences (and you theirs) who has not liked you yet. Run `npm run db:seed:demo -- --near <you>`, or widen your filters.');
  }

  const chosen = pool.sort(() => Math.random() - 0.5).slice(0, count);
  for (const member of chosen) {
    const result = await actAs(member, '/api/v1/discovery/action', { targetUserId: you.user_id.toString(), action: 'like' });
    console.log(result.matched ? `${member.profile.display_name} liked you back: it’s a match!` : `${member.profile.display_name} liked you.`);
  }
  console.log('Open Discover in the app and like them back to match.');
}

async function message(you, text) {
  const demo = { email: { endsWith: DEMO_EMAIL_DOMAIN } };
  const match = await prisma.tbl_match_master.findFirst({
    where: { status: 'active', OR: [{ user_low_id: you.user_id, user_high: demo }, { user_high_id: you.user_id, user_low: demo }] },
    orderBy: { matched_at: 'desc' },
    include: { conversation: true, user_low: { include: { profile: true } }, user_high: { include: { profile: true } } },
  });
  if (!match?.conversation) throw new Stop('You have no match with a demo member yet. Run `npm run demo -- likes <you>`, then like them back in Discover.');
  const sender = match.user_low_id === you.user_id ? match.user_high : match.user_low;
  await actAs(sender, `/api/v1/conversations/${match.conversation.conversation_id}/messages`, {
    body: text || OPENERS[crypto.randomInt(OPENERS.length)],
    clientMessageId: crypto.randomBytes(12).toString('base64url'),
  });
  console.log(`${sender.profile.display_name} sent you a message.`);
}

/** At `hour:minute` local time, `days` from today. */
function at(days, hour, minute = 0) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  d.setHours(hour, minute, 0, 0);
  return d;
}

function nextSaturday() {
  const today = new Date().getDay();
  return (6 - today + 7) % 7 || 7;
}

/**
 * Demo matches send you date invitations, each a different case to try: accept, suggest another time,
 * decline; one starts in about 70 minutes so the "starts in about an hour" reminder arrives soon after
 * you accept (the worker checks every 5 minutes).
 */
async function dates(you) {
  const demo = { email: { endsWith: DEMO_EMAIL_DOMAIN } };
  const matches = await prisma.tbl_match_master.findMany({
    where: { status: 'active', conversation: { is_open: true }, OR: [{ user_low_id: you.user_id, user_high: demo }, { user_high_id: you.user_id, user_low: demo }] },
    orderBy: { matched_at: 'desc' },
    include: { conversation: true, user_low: { include: { profile: true } }, user_high: { include: { profile: true } } },
  });
  if (!matches.length) throw new Stop('You have no match with a demo member yet. Run `npm run demo -- likes <you>`, then like them back in Discover.');

  const ideas = [
    { activity: 'coffee', startsAt: at(1, 19, 30), place: 'Third Wave Coffee, Indiranagar', note: 'I know the best cold brew there 😊' },
    { activity: 'dinner', startsAt: at(nextSaturday(), 20, 0), place: 'Toit, 100 Feet Road', note: 'Saturday dinner? My treat.' },
    { activity: 'drinks', startsAt: new Date(Date.now() + 70 * 60_000), place: 'The Permit Room, Koramangala', note: 'Spontaneous plan? 🍹' },
    { activity: 'video', startsAt: at(2, 21, 0), note: 'Quick video chat before we meet?' },
  ];
  let sent = 0;
  for (const match of matches) {
    if (sent === ideas.length) break;
    const sender = match.user_low_id === you.user_id ? match.user_high : match.user_low;
    // Skip chats where this demo member is already waiting on an answer.
    const pending = await prisma.tbl_date_plan.count({
      where: { status: 'proposed', starts_at: { gt: new Date() }, message: { conversation_id: match.conversation.conversation_id, sender_user_id: sender.user_id, unsent_at: null } },
    });
    if (pending) continue;
    const idea = ideas[sent];
    await actAs(sender, `/api/v1/conversations/${match.conversation.conversation_id}/dates`, {
      ...idea,
      startsAt: idea.startsAt.toISOString(),
      clientMessageId: crypto.randomBytes(12).toString('base64url'),
    });
    console.log(`${sender.profile.display_name} invited you: ${idea.activity}, ${idea.startsAt.toLocaleString()}.`);
    sent++;
  }
  if (!sent) throw new Stop('Every demo match is already waiting on your answer to a date. Answer some in the app, then run this again.');
  console.log('Open Chats in the app: accept, suggest another time or decline. Accept the drinks plan to get the reminder push within about 20 minutes.');
}

async function main() {
  const [command, ref, extra] = process.argv.slice(2);
  if (!['likes', 'message', 'dates'].includes(command) || !ref) {
    throw new Stop(
      'Usage:\n  npm run demo -- likes <you> [count]\n  npm run demo -- message <you> [text]\n  npm run demo -- dates <you>\n<you> is the phone number, email or user ID you sign in with.',
    );
  }
  const live = await fetch(`${env.PUBLIC_BASE_URL}/health/live`).catch(() => null);
  if (!live?.ok) throw new Stop(`The API is not reachable at ${env.PUBLIC_BASE_URL}. Start it with \`npm run dev\`.`);
  const you = await findAccount(prisma, ref);
  if (!you) throw new Stop('No member found. Use the phone number, email or user ID you sign in with.');
  if (you.email?.endsWith(DEMO_EMAIL_DOMAIN)) throw new Stop('That is a demo member. Pass your own account.');

  if (command === 'likes') await likes(you, Math.min(Math.max(Number(extra) || 3, 1), 10));
  else if (command === 'dates') await dates(you);
  else await message(you, extra);
}

main()
  .catch((err) => {
    console.error(err instanceof Stop ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    redis.disconnect();
  });
