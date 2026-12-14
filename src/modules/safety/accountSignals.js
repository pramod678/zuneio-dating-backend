import { prisma } from '../../common/prisma.js';
import { analyzeMessage } from '../chat/chat.safety.js';

/**
 * "Accounts to look at": members whose recent activity looks like spam or a fake profile. Only a pointer
 * for staff. Nothing here hides, limits or scores a member anywhere else, and nothing happens until a person
 * decides. It uses what accounts do, never who someone is: age, gender, location, looks, religion, language
 * and whom they want to meet are not read. Message text is not read either, only the flags set when it was sent.
 */
export const DAYS = 30;
/** Accounts below this are not listed: one weak sign says nothing. */
export const LIST_FROM = 3;
const VERIFIED = 2;
const BIO_MIN = 40;

/** key → { points, text(n) } */
export const SIGNALS = {
  reports: { points: (n) => (n > 1 ? 4 : 2), text: (n) => (n > 1 ? `Reported by ${n} members` : 'Reported by a member') },
  scam_messages: { points: () => 3, text: (n) => `${n} messages flagged for money, codes or risky links` },
  copied_bio: { points: () => 3, text: (n) => `Same bio as ${n} other ${n > 1 ? 'accounts' : 'account'}` },
  bio_contact: { points: () => 2, text: () => 'Contact details, links or payments in the bio' },
  blocks: { points: () => 2, text: (n) => `Blocked by ${n} members` },
  shared_device: { points: () => 2, text: (n) => `Same phone as ${n} other accounts` },
  face_checks: { points: () => 2, text: (n) => `${n} failed face checks` },
  photos: { points: () => 1, text: (n) => `${n} photos rejected` },
  fast_likes: { points: () => 1, text: (n) => `New account that sent ${n} likes in its first week` },
};

/** Pure: turns counts per signal into { score, reasons }, strongest first. */
export function weigh(counts, { verified = false } = {}) {
  const found = Object.entries(counts).filter(([, n]) => n > 0);
  const reasons = found
    .map(([key, n]) => ({ key, points: SIGNALS[key].points(n), text: SIGNALS[key].text(n) }))
    .sort((a, b) => b.points - a.points);
  const total = reasons.reduce((sum, r) => sum + r.points, 0);
  return { score: Math.max(0, total - (verified ? VERIFIED : 0)), reasons };
}

const BIO_FLAGS = ['contact_sharing', 'external_link', 'payment_request'];

/** The counts behind each signal for every active member that has any: Map(userId → counts). */
async function collect(since, now) {
  const firstWeek = 7 * 86_400_000;
  const [rows, bios] = await Promise.all([
    prisma.$queryRaw`
      SELECT 'reports' AS key, reported_user_id AS id, count(DISTINCT reporter_user_id)::int AS n
        FROM tbl_user_report WHERE created_date >= ${since} GROUP BY 2
      UNION ALL
      SELECT 'scam_messages', sender_user_id, count(*)::int
        FROM tbl_message WHERE created_date >= ${since} AND safety_flags && ARRAY['payment_request', 'code_request', 'suspicious_link'] GROUP BY 2 HAVING count(*) >= 2
      UNION ALL
      SELECT 'blocks', blocked_user_id, count(*)::int
        FROM tbl_user_block WHERE created_date >= ${since} GROUP BY 2 HAVING count(*) >= 3
      UNION ALL
      SELECT 'photos', user_id, count(*)::int
        FROM tbl_profile_media WHERE moderation_status = 'rejected' AND created_date >= ${since} GROUP BY 2 HAVING count(*) >= 3
      UNION ALL
      SELECT 'face_checks', user_id, count(*)::int
        FROM tbl_user_verification WHERE status = 'rejected' AND created_date >= ${since} GROUP BY 2 HAVING count(*) >= 3
      UNION ALL
      SELECT 'fast_likes', u.user_id, count(*)::int
        FROM tbl_user_master u JOIN tbl_user_like l ON l.actor_user_id = u.user_id AND l.created_date < u.created_date + interval '7 days'
        WHERE u.created_date >= ${new Date(since.getTime() - firstWeek)} AND u.created_date <= ${now} GROUP BY 2 HAVING count(*) >= 200
      UNION ALL
      SELECT 'shared_device', d.user_id, max(p.others)::int
        FROM (SELECT DISTINCT user_id, device_id FROM tbl_user_session WHERE device_id IS NOT NULL AND last_activity_at >= ${since}) d
        JOIN (SELECT device_id, count(DISTINCT user_id) - 1 AS others FROM tbl_user_session WHERE device_id IS NOT NULL AND last_activity_at >= ${since} GROUP BY 1 HAVING count(DISTINCT user_id) >= 3) p USING (device_id)
        GROUP BY 2
      UNION ALL
      SELECT 'copied_bio', b.user_id, (c.n - 1)::int
        FROM (SELECT p.user_id, md5(lower(regexp_replace(p.bio, '\\s+', ' ', 'g'))) AS h FROM tbl_user_profile p JOIN tbl_user_master u USING (user_id)
              WHERE length(p.bio) >= ${BIO_MIN} AND u.account_status = 'active' AND u.is_deleted = false) b
        JOIN (SELECT md5(lower(regexp_replace(p.bio, '\\s+', ' ', 'g'))) AS h, count(*) AS n FROM tbl_user_profile p JOIN tbl_user_master u USING (user_id)
              WHERE length(p.bio) >= ${BIO_MIN} AND u.account_status = 'active' AND u.is_deleted = false GROUP BY 1 HAVING count(*) > 1) c USING (h)`,
    prisma.tbl_user_profile.findMany({ where: { bio: { not: null }, updated_date: { gte: since } }, select: { user_id: true, bio: true }, orderBy: { updated_date: 'desc' }, take: 5000 }),
  ]);
  const counts = new Map();
  const add = (id, key, n) => {
    const c = counts.get(id) ?? {};
    c[key] = n;
    counts.set(id, c);
  };
  for (const r of rows) add(r.id, r.key, r.n);
  for (const b of bios) if (analyzeMessage(b.bio).some((f) => BIO_FLAGS.includes(f))) add(b.user_id, 'bio_contact', 1);
  return counts;
}

/** Listed accounts, highest score first: [{ userId, score, reasons, verified, joinedAt, name, openCaseId }]. */
export async function accountsToLookAt({ now = new Date(), limit = 100 } = {}) {
  const counts = await collect(new Date(now.getTime() - DAYS * 86_400_000), now);
  // Verification only lowers a score, so accounts already under the line need no second look.
  const ids = [...counts].filter(([, c]) => weigh(c).score >= LIST_FROM).map(([id]) => id);
  const users = await prisma.tbl_user_master.findMany({
    where: { user_id: { in: ids }, account_status: 'active', is_deleted: false, banned_at: null },
    select: {
      user_id: true,
      created_date: true,
      photo_verified_at: true,
      profile: { select: { display_name: true } },
      moderation_cases: { where: { status: { in: ['open', 'in_review', 'escalated'] } }, select: { case_id: true }, take: 1 },
    },
  });
  return users
    .map((u) => ({
      userId: u.user_id.toString(),
      name: u.profile?.display_name ?? null,
      joinedAt: u.created_date,
      verified: Boolean(u.photo_verified_at),
      openCaseId: u.moderation_cases[0]?.case_id.toString() ?? null,
      ...weigh(counts.get(u.user_id), { verified: Boolean(u.photo_verified_at) }),
    }))
    .filter((u) => u.score >= LIST_FROM)
    .sort((a, b) => b.score - a.score || b.joinedAt - a.joinedAt)
    .slice(0, limit);
}
