import { once } from 'node:events';
import { after } from 'node:test';
import supertest from 'supertest';
import { createApp } from '../../src/app.js';
import { canonicalPair } from '../../src/common/prisma.js';
import { sealText, sha256 } from '../../src/common/crypto.js';
import { messageContext } from '../../src/modules/chat/message.codec.js';
import { issueSession } from '../../src/modules/auth/auth.service.js';
import { prisma, redis } from './close.js';

// One server for the whole file, on 127.0.0.1 only. Left to itself supertest opens one per request on every
// address, and now and then picks a port another program on this computer already answers on 127.0.0.1.
const server = createApp().listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => {
  server.close();
  server.closeAllConnections();
});

/** The real app against the local test database. Made-up members only. */
export const http = supertest(server);
export { prisma, redis };

let n = 0;
/** The test database is kept between runs, and process ids come round again. */
const RUN = `${process.pid}.${Date.now().toString(36)}`;
const GEOHASH = 'te7ud2'; // Ahmedabad

/** A ready-to-date member: { id, token, get, post, put, del }. `interests` are names from the seeded list. */
export async function member({ name, interests = [], intent = 'dating', bio = null, gender = 'woman', profession = null, years = 28, eligible = true } = {}) {
  n += 1;
  const rows = await prisma.tbl_interest_master.findMany({ where: { name: { in: interests } } });
  if (rows.length !== interests.length) throw new Error(`unknown interest in ${interests}`);
  const user = await prisma.tbl_user_master.create({
    data: {
      email: `member${n}.${RUN}@example.test`,
      account_status: 'active',
      discovery_eligible: eligible,
      last_active_at: new Date(),
      profile: { create: { display_name: name ?? `Member ${n}`, date_of_birth: new Date(Date.UTC(new Date().getUTCFullYear() - years, 0, 1)), gender, bio, profession, onboarding_step: 'done' } },
      preference: { create: { intent } },
      location_cell: { create: { geohash: GEOHASH } },
      interests: { create: rows.map((i) => ({ interest_id: i.interest_id })) },
    },
  });
  const { accessToken } = await issueSession(user.user_id);
  const call = (method) => (path, body) => {
    const r = http[method](`/api/v1${path}`).set('Authorization', `Bearer ${accessToken}`);
    return body === undefined ? r : r.send(body);
  };
  return { id: user.user_id, email: user.email, token: accessToken, get: call('get'), post: call('post'), put: call('put'), patch: call('patch'), del: call('delete') };
}

/** Matches two members with an open chat: { matchId, conversationId, say(from, text, extra) }. */
export async function match(a, b) {
  const [low, high] = canonicalPair(a.id, b.id);
  const m = await prisma.tbl_match_master.create({ data: { user_low_id: low, user_high_id: high, conversation: { create: {} } }, include: { conversation: true } });
  const conversationId = m.conversation.conversation_id;
  return {
    matchId: m.match_id,
    conversationId,
    say: async (from, text, extra = {}) => prisma.tbl_message.create({ data: { conversation_id: conversationId, sender_user_id: from.id, body_enc: sealText(text, messageContext(conversationId)), ...extra } }),
  };
}

/** A signed-in staff member with one of the seeded roles: { get, put, post, patch, del } on /admin/v1. */
export async function staff(roleKey = 'super_admin') {
  n += 1;
  const role = await prisma.tbl_admin_role.findUnique({ where: { role_key: roleKey } });
  const token = `test-admin-session-${RUN}-${n}`;
  await prisma.tbl_admin_user.create({
    data: {
      email: `staff${n}.${RUN}@example.test`,
      full_name: `Staff ${n}`,
      password_hash: 'none',
      role_id: role.role_id,
      sessions: { create: { token_hash: sha256(token), mfa_verified: true, expires_at: new Date(Date.now() + 3_600_000) } },
    },
  });
  const call = (method) => (path, body) => {
    const r = http[method](`/admin/v1${path}`).set('Cookie', `zn_admin=${token}`).set('X-Requested-With', 'zuneio-admin');
    return body === undefined ? r : r.send(body);
  };
  return { get: call('get'), put: call('put'), post: call('post'), patch: call('patch'), del: call('delete') };
}

export const clearLimits = async () => {
  const keys = await redis.keys('rl:*');
  if (keys.length) await redis.del(keys);
};
