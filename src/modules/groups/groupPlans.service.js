import { prisma } from '../../common/prisma.js';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors.js';
import { ifMigrated } from '../../common/ifMigrated.js';
import { consume } from '../../common/rateLimit.js';
import { REMINDER_LEAD_MINUTES } from '../chat/chat.dates.js';
import { filterFor } from '../chat/messageFilter.js';
import { notify } from '../notifications/notifications.service.js';
import { careOf, line, noteSignals } from '../pair/pair.common.js';
import { changed, groupFor, joinedOf, lockGroup, open, peopleFor, requireKindOn, seal } from './groups.common.js';
import { groupLink, note } from './groupMessages.service.js';

/**
 * A plan in a group: what, when and where, and each member says whether they come. One at a time, until it is
 * called off or over.
 */
/** As in a chat (chat.dates.js), without the video date: calls are for two. */
export const GROUP_ACTIVITIES = ['coffee', 'drinks', 'dinner', 'walk', 'activity'];
const HOUR = 3_600_000;
/** How long after its start a plan still shows. */
const OVER_HOURS = 6;
const DAYS_AHEAD = 90;

const details = (p) => {
  try {
    return JSON.parse(open(p.group_id, 'plan', p.details_enc) ?? '{}');
  } catch {
    return {};
  }
};
const current = (groupIds, now) => ({ group_id: { in: groupIds }, called_off_at: null, starts_at: { gt: new Date(now.getTime() - OVER_HOURS * HOUR) } });

/** group_id → the plan that is on, for the list of groups. */
export async function plansOf(groupIds, now = new Date()) {
  const rows = await prisma.tbl_group_plan.findMany({ where: current(groupIds, now), orderBy: { plan_id: 'asc' } });
  return new Map(rows.map((p) => [p.group_id, { activity: p.activity, startsAt: p.starts_at }]));
}

/** The plan as a member of the group sees it, or null. */
export async function planView(userId, g, now = new Date()) {
  const p = await prisma.tbl_group_plan.findFirst({ where: current([g.group_id], now), include: { answers: { orderBy: { updated_date: 'asc' } } }, orderBy: { plan_id: 'desc' } });
  if (!p) return null;
  // Someone who left isn't coming any more.
  const there = new Set(joinedOf(g));
  const answers = p.answers.filter((a) => there.has(a.user_id));
  const [people, filter] = await Promise.all([peopleFor(userId, [p.proposed_by, ...answers.map((a) => a.user_id)]), filterFor(userId)]);
  const { place = null, note: text = null } = details(p);
  const mine = p.proposed_by === userId;
  return {
    id: p.plan_id,
    activity: p.activity,
    startsAt: p.starts_at,
    place,
    note: text,
    mine,
    proposedBy: people(p.proposed_by).name,
    ...careOf([place, text].filter(Boolean).join('\n'), mine, filter),
    coming: answers.filter((a) => a.coming).map((a) => people(a.user_id)),
    notComing: answers.filter((a) => !a.coming).map((a) => people(a.user_id)),
    answer: answers.find((a) => a.user_id === userId)?.coming ?? null,
    canCallOff: mine || g.owner_user_id === userId,
  };
}

export async function proposePlan(user, groupId, input, limits, now = new Date()) {
  const me = user.user_id;
  if (input.startsAt.getTime() < now.getTime() + 5 * 60_000) throw badRequest('DATE_IN_PAST', 'Pick a time later than now');
  if (input.startsAt.getTime() > now.getTime() + DAYS_AHEAD * 24 * HOUR) throw badRequest('DATE_TOO_FAR', `Pick a time within the next ${DAYS_AHEAD} days`);
  const place = line(input.place);
  const text = line(input.note);
  if ([...(place ?? '')].length > limits.place || [...(text ?? '')].length > limits.note) throw badRequest('VALIDATION_FAILED', 'Make the place or the note shorter');
  await requireKindOn((await groupFor(me, groupId)).kind);
  await consume(`groups:plan:${me}`, 20, 86_400, 'GROUP_PLAN_LIMIT', 'You’ve made a lot of plans today. Try again tomorrow.');
  const { g, plan } = await prisma.$transaction(async (tx) => {
    await lockGroup(tx, groupId);
    const g = await groupFor(me, groupId, { db: tx });
    if (g.status !== 'open') throw conflict('GROUP_FORMING', 'You can make a plan once everyone has said yes');
    if (joinedOf(g).length < 2) throw conflict('GROUP_EMPTY', 'Nobody has joined yet. You can make a plan once someone has.');
    if (await tx.tbl_group_plan.count({ where: current([groupId], now) })) throw conflict('GROUP_PLAN_THERE', 'There is a plan already. It has to be called off before you can make another.');
    const plan = await tx.tbl_group_plan.create({
      data: { group_id: groupId, proposed_by: me, activity: input.activity, starts_at: input.startsAt, details_enc: seal(groupId, 'plan', JSON.stringify({ place, note: text })), answers: { create: { user_id: me, coming: true } } },
    });
    await note(g, me, 'plan', tx);
    return { g, plan };
  });
  if (place || text) await noteSignals(me, `g${groupId}`, `group-plan-${plan.plan_id}`, [place, text].filter(Boolean).join('\n'));
  changed(groupId, joinedOf(g));
  await tell(g, me, { title: 'New plan in a group', body: 'Open it to say whether you’re coming.' });
}

const tell = (g, exceptId, words) =>
  Promise.all(g.members.filter((m) => m.status === 'joined' && m.user_id !== exceptId && !m.muted).map((m) => notify(m.user_id, { category: 'match', ...words, deepLink: groupLink(g.group_id) })));

async function planIn(userId, groupId, planId, now) {
  const g = await groupFor(userId, groupId);
  const plan = await prisma.tbl_group_plan.findFirst({ where: { plan_id: planId, ...current([groupId], now) } });
  if (!plan) throw notFound('GROUP_PLAN_GONE', 'This plan was called off or is over');
  return { g, plan };
}

export async function answerPlan(userId, groupId, planId, coming, now = new Date()) {
  const { g, plan } = await planIn(userId, groupId, planId, now);
  await prisma.tbl_group_plan_answer.upsert({ where: { plan_id_user_id: { plan_id: plan.plan_id, user_id: userId } }, create: { plan_id: plan.plan_id, user_id: userId, coming }, update: { coming } });
  changed(groupId, joinedOf(g));
}

/** By whoever made the plan, or started the group. */
export async function callOffPlan(userId, groupId, planId, now = new Date()) {
  const { g, plan } = await planIn(userId, groupId, planId, now);
  if (plan.proposed_by !== userId && g.owner_user_id !== userId) throw forbidden('GROUP_PLAN_NOT_YOURS', 'Only the person who made this plan can call it off');
  const r = await prisma.tbl_group_plan.updateMany({ where: { plan_id: plan.plan_id, called_off_at: null }, data: { called_off_at: now } });
  changed(groupId, joinedOf(g));
  if (r.count) await tell(g, userId, { title: 'A plan was called off', body: 'Open the group to make a new one.' });
}

/** Scheduled with the other date reminders: an hour before, to those who said they come. Each plan once. */
export async function groupPlansSweep(now = new Date()) {
  const due = await prisma.tbl_group_plan.findMany({
    where: { called_off_at: null, reminder_sent_at: null, starts_at: { gt: now, lte: new Date(now.getTime() + REMINDER_LEAD_MINUTES * 60_000) }, group: { status: 'open' } },
    include: { answers: { where: { coming: true } }, group: { include: { members: { where: { status: 'joined' } } } } },
    take: 500,
  });
  let reminded = 0;
  for (const p of due) {
    if (!(await prisma.tbl_group_plan.updateMany({ where: { plan_id: p.plan_id, reminder_sent_at: null }, data: { reminder_sent_at: now } })).count) continue;
    const there = new Set(joinedOf(p.group));
    for (const a of p.answers.filter((x) => there.has(x.user_id))) {
      await notify(a.user_id, { category: 'match', title: 'Your plan is coming up', body: 'It starts in about an hour. Have fun, and stay safe.', deepLink: groupLink(p.group_id) });
    }
    reminded++;
  }
  return reminded;
}

/** For the emergency button (dateNow.js): a group plan the member said they come to. Also after leaving the group. */
export async function groupDateNow(userId, from, to) {
  const p = await ifMigrated(
    () => prisma.tbl_group_plan.findFirst({ where: { called_off_at: null, starts_at: { gte: from, lte: to }, answers: { some: { user_id: userId, coming: true } } }, orderBy: { starts_at: 'desc' } }),
    null,
  );
  return p && { planId: `group-${p.plan_id}`, activity: p.activity, place: details(p).place ?? null, startsAt: p.starts_at, withName: null };
}
