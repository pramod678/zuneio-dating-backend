import { prisma } from '../../common/prisma.js';
import { conflict, notFound } from '../../common/errors.js';
import { consume } from '../../common/rateLimit.js';
import { getSettings } from '../../common/settings.js';
import { audit } from '../../common/audit.js';
import { env } from '../../config/env.js';
import { notify } from '../notifications/notifications.service.js';

/**
 * Help, data-rights and grievance requests (FR-ACC-05/06). Each category sets a priority and a due
 * date; grievances also get an acknowledgement deadline (India IT Rules 2021: 24 hours to
 * acknowledge, 15 days to resolve). Staff are never named to members: replies come from "Zuneio support".
 */
export const TICKET_CATEGORIES = {
  help: { label: 'Using Zuneio', priority: 3 },
  account: { label: 'My account or sign-in', priority: 3 },
  safety: { label: 'A safety concern', priority: 1, hint: 'In an emergency call 112. To report a member, use Report on their profile.' },
  billing: { label: 'Payments and subscriptions', priority: 3 },
  data_access: { label: 'Access to my data', priority: 2 },
  data_correction: { label: 'Correct my data', priority: 2, hint: 'For example a wrong date of birth, which you can’t change in the app.' },
  grievance: { label: 'Grievance', priority: 2, hint: 'A complaint about Zuneio, its content or how your data is handled. Our Grievance Officer responds.' },
  feedback: { label: 'Feedback or an idea', priority: 4 },
};

export const OPEN_TICKET_STATUSES = ['open', 'in_progress', 'waiting_on_member'];

export function supportMeta() {
  return {
    categories: Object.entries(TICKET_CATEGORIES).map(([key, c]) => ({ key, label: c.label, hint: c.hint ?? null })),
    grievanceOfficer: { name: env.GRIEVANCE_OFFICER_NAME, email: env.GRIEVANCE_OFFICER_EMAIL ?? env.SUPPORT_EMAIL ?? null },
    supportEmail: env.SUPPORT_EMAIL ?? null,
  };
}

async function deadlines(category, now = new Date()) {
  const s = await getSettings();
  const days =
    category === 'grievance'
      ? s['support.grievance_resolution_days']
      : category.startsWith('data_')
        ? s['support.data_request_days']
        : s['support.default_resolution_days'];
  return {
    due_at: new Date(now.getTime() + days * 86_400_000),
    ack_due_at: category === 'grievance' ? new Date(now.getTime() + s['support.grievance_ack_hours'] * 3_600_000) : null,
  };
}

export const ticketRef = (id) => `ZN-${String(id).padStart(6, '0')}`;

const memberMessage = (m) => ({ messageId: m.message_id.toString(), from: m.author_type === 'user' ? 'member' : 'support', body: m.body, at: m.created_date });

export function memberTicketView(t) {
  return {
    ticketId: t.ticket_id.toString(),
    reference: t.ticket_ref,
    category: t.category,
    categoryLabel: TICKET_CATEGORIES[t.category].label,
    subject: t.subject,
    status: t.status,
    openedAt: t.created_date,
    updatedAt: t.updated_date,
    dueAt: t.due_at,
    resolvedAt: t.resolved_at,
    resolution: t.resolution,
    ...(t.messages ? { messages: t.messages.map(memberMessage) } : {}),
  };
}

export async function createTicket(user, { category, subject, message }, req) {
  const s = await getSettings();
  await consume(`support:new:${user.user_id}`, s['support.tickets_per_day'], 86_400, 'SUPPORT_RATE_LIMITED', 'You’ve sent several requests today. We’ll reply to those first.');
  const due = await deadlines(category);
  const ticket = await prisma.$transaction(async (tx) => {
    // The reference is made from the ID, so it is created with a placeholder and set in the same transaction.
    const t = await tx.tbl_support_ticket.create({
      data: {
        ticket_ref: `tmp-${crypto.randomUUID()}`,
        user_id: user.user_id,
        category,
        subject,
        priority: TICKET_CATEGORIES[category].priority,
        ...due,
        messages: { create: { author_type: 'user', author_id: user.user_id, body: message } },
      },
    });
    const withRef = await tx.tbl_support_ticket.update({ where: { ticket_id: t.ticket_id }, data: { ticket_ref: ticketRef(t.ticket_id) }, include: { messages: true } });
    await audit({ actorType: 'user', actorId: user.user_id, action: 'support.ticket_opened', objectType: 'support_ticket', objectId: t.ticket_id, metadata: { category }, req }, tx);
    return withRef;
  });
  return memberTicketView(ticket);
}

export async function listMemberTickets(userId) {
  const rows = await prisma.tbl_support_ticket.findMany({ where: { user_id: userId }, orderBy: { ticket_id: 'desc' }, take: 50 });
  return rows.map(memberTicketView);
}

async function ownTicket(userId, ticketId) {
  const t = await prisma.tbl_support_ticket.findFirst({ where: { ticket_id: ticketId, user_id: userId }, include: { messages: { orderBy: { message_id: 'asc' } } } });
  if (!t) throw notFound();
  return t;
}

export const memberTicket = async (userId, ticketId) => memberTicketView(await ownTicket(userId, ticketId));

/** A member reply re-opens a resolved request; a closed one needs a new request. */
export async function memberReply(user, ticketId, body, req) {
  const t = await ownTicket(user.user_id, ticketId);
  if (t.status === 'closed') throw conflict('SUPPORT_TICKET_CLOSED', 'This request is closed. Please start a new one.');
  const status = t.status === 'open' ? 'open' : 'in_progress';
  await prisma.$transaction([
    prisma.tbl_support_message.create({ data: { ticket_id: t.ticket_id, author_type: 'user', author_id: user.user_id, body } }),
    prisma.tbl_support_ticket.update({ where: { ticket_id: t.ticket_id }, data: { status, ...(t.status === 'resolved' ? { resolved_at: null } : {}) } }),
  ]);
  await audit({ actorType: 'user', actorId: user.user_id, action: 'support.member_replied', objectType: 'support_ticket', objectId: t.ticket_id, req });
  return memberTicket(user.user_id, ticketId);
}

export async function memberClose(user, ticketId, req) {
  const t = await ownTicket(user.user_id, ticketId);
  if (t.status !== 'closed') {
    await prisma.tbl_support_ticket.update({ where: { ticket_id: t.ticket_id }, data: { status: 'closed', resolved_at: t.resolved_at ?? new Date() } });
    await audit({ actorType: 'user', actorId: user.user_id, action: 'support.closed_by_member', objectType: 'support_ticket', objectId: t.ticket_id, req });
  }
  return memberTicket(user.user_id, ticketId);
}

/** Staff reply; the first one acknowledges the request. Members get a generic notification. */
export async function staffReply(admin, ticketId, { body, status }, req) {
  const t = await prisma.tbl_support_ticket.findUnique({ where: { ticket_id: ticketId } });
  if (!t) throw notFound();
  if (t.status === 'closed') throw conflict('SUPPORT_TICKET_CLOSED', 'This request is closed');
  const next = status ?? 'waiting_on_member';
  const now = new Date();
  await prisma.$transaction([
    prisma.tbl_support_message.create({ data: { ticket_id: t.ticket_id, author_type: 'admin', author_id: admin.admin_id, body } }),
    prisma.tbl_support_ticket.update({
      where: { ticket_id: t.ticket_id },
      data: {
        status: next,
        first_response_at: t.first_response_at ?? now,
        assigned_admin_id: t.assigned_admin_id ?? admin.admin_id,
        ...(next === 'resolved' ? { resolved_at: now } : {}),
      },
    }),
  ]);
  await audit({ actorType: 'admin', actorId: admin.admin_id, action: 'support.replied', objectType: 'support_ticket', objectId: t.ticket_id, metadata: { status: next }, req });
  await notify(t.user_id, { category: 'account', title: 'Zuneio support replied', body: `There’s a reply to your request ${t.ticket_ref}.`, deepLink: `zuneio://support/${t.ticket_id}` });
}

export async function setTicketStatus(admin, ticketId, { status, resolution }, req) {
  const t = await prisma.tbl_support_ticket.findUnique({ where: { ticket_id: ticketId } });
  if (!t) throw notFound();
  const done = status === 'resolved' || status === 'closed';
  await prisma.tbl_support_ticket.update({
    where: { ticket_id: t.ticket_id },
    data: { status, ...(resolution !== undefined ? { resolution } : {}), resolved_at: done ? (t.resolved_at ?? new Date()) : null },
  });
  await audit({ actorType: 'admin', actorId: admin.admin_id, action: 'support.status_changed', objectType: 'support_ticket', objectId: t.ticket_id, metadata: { from: t.status, to: status }, req });
  if (status === 'resolved' && t.status !== 'resolved') {
    await notify(t.user_id, { category: 'account', title: 'Request resolved', body: `Your request ${t.ticket_ref} has been resolved.`, deepLink: `zuneio://support/${t.ticket_id}` });
  }
}
