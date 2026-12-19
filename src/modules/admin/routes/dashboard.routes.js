import { Router } from 'express';
import { ifMigrated } from '../../../common/ifMigrated.js';
import { prisma } from '../../../common/prisma.js';
import { ok } from '../../../common/response.js';
import { getSettings } from '../../../common/settings.js';
import { env } from '../../../config/env.js';
import { requirePermission } from '../../../middleware/adminAuth.js';
import { canReadVideo } from '../../../providers/local/videoFrames.js';
import { OPEN_TICKET_STATUSES } from '../../support/support.service.js';

/** What members wrote in clubs since yesterday, and events they suggest. Null for what is switched off. */
async function communityWork(since) {
  const s = await getSettings();
  const feed = s['community.clubs_enabled'] === 1 && s['community.feed_enabled'] === 1;
  const live = { where: { status: 'live', created_date: { gte: since } } };
  const [posts, comments, suggestions] = await Promise.all([
    feed ? ifMigrated(() => prisma.tbl_club_post.count(live), null) : null,
    feed ? ifMigrated(() => prisma.tbl_club_comment.count(live), null) : null,
    s['community.meetups_enabled'] === 1 ? ifMigrated(() => prisma.tbl_event.count({ where: { status: 'suggested' } }), null) : null,
  ]);
  return { newPosts: posts === null || comments === null ? null : posts + comments, suggestions };
}

/** Which checks run by themselves on this server, and what they decided without a person. Totals only. */
async function automaticChecks(since) {
  const by = (rows, key, value) => rows.find((r) => r[key] === value)?._count._all ?? 0;
  const [photos, videos] = await Promise.all([
    prisma.tbl_profile_media.groupBy({ by: ['moderation_status'], where: { created_date: { gte: since }, auto_check_result: { not: null }, reviewed_by: null }, _count: { _all: true } }),
    ifMigrated(() => prisma.tbl_chat_video.groupBy({ by: ['safety_check'], where: { created_date: { gte: since }, message_id: { not: null } }, _count: { _all: true } }), []),
  ]);
  return {
    photos: { on: env.MODERATION_PROVIDER !== 'manual', approved: by(photos, 'moderation_status', 'approved'), refused: by(photos, 'moderation_status', 'rejected') },
    videos: { on: canReadVideo(), clear: by(videos, 'safety_check', 'clear'), covered: by(videos, 'safety_check', 'flagged'), unchecked: by(videos, 'safety_check', 'unchecked') },
  };
}

/** Overview dashboard counters. */
export const dashboardRouter = Router();

dashboardRouter.get('/dashboard', requirePermission('dashboard.view'), async (req, res) => {
  const since7 = new Date(Date.now() - 7 * 86_400_000);
  const since1 = new Date(Date.now() - 86_400_000);
  const [byStatus, registrations7d, active24h, matches7d, openCases, overdueCases, pendingMedia, pendingBans, reports7d, messages24h, autoEscalated7d, pendingAppeals, overdueAppeals, pendingRoleChanges, pendingVerifications, openTickets, community, checks] = await Promise.all([
    prisma.tbl_user_master.groupBy({ by: ['account_status'], _count: true }),
    prisma.tbl_user_master.count({ where: { created_date: { gte: since7 } } }),
    prisma.tbl_user_master.count({ where: { last_active_at: { gte: since1 } } }),
    prisma.tbl_match_master.count({ where: { matched_at: { gte: since7 } } }),
    prisma.tbl_moderation_case.groupBy({ by: ['priority'], where: { status: { in: ['open', 'in_review', 'escalated'] } }, _count: true }),
    prisma.tbl_moderation_case.count({ where: { status: { in: ['open', 'in_review', 'escalated'] }, due_at: { lt: new Date() } } }),
    prisma.tbl_profile_media.count({ where: { moderation_status: 'pending_review', is_deleted: false } }),
    prisma.tbl_enforcement_action.count({ where: { approval_status: 'pending_approval' } }),
    prisma.tbl_user_report.count({ where: { created_date: { gte: since7 } } }),
    prisma.tbl_message.count({ where: { created_date: { gte: since1 } } }),
    prisma.tbl_moderation_case.count({ where: { origin: 'automated', created_date: { gte: since7 } } }),
    prisma.tbl_moderation_appeal.count({ where: { status: 'pending' } }),
    prisma.tbl_moderation_appeal.count({ where: { status: 'pending', due_at: { lt: new Date() } } }),
    prisma.tbl_admin_role_change_request.count({ where: { status: 'pending_approval' } }),
    prisma.tbl_user_verification.count({ where: { status: 'pending' } }),
    prisma.tbl_support_ticket.count({ where: { status: { in: OPEN_TICKET_STATUSES } } }),
    communityWork(since1),
    automaticChecks(since7),
  ]);
  ok(res, {
    usersByStatus: Object.fromEntries(byStatus.map((r) => [r.account_status, r._count])),
    registrations7d,
    active24h,
    matches7d,
    reports7d,
    openCasesByPriority: Object.fromEntries(openCases.map((r) => [r.priority, r._count])),
    overdueCases,
    pendingMedia,
    pendingBans,
    messages24h,
    autoEscalated7d,
    pendingAppeals,
    overdueAppeals,
    pendingRoleChanges,
    pendingVerifications,
    openTickets,
    community,
    checks,
  });
});
