import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { baseUrl, onboardedMember, prisma } from './helpers.js';
import { storage } from '../src/providers/index.js';
import { cellDistanceKm } from '../src/modules/discovery/geo.js';

// The development scripts run as separate processes, against this suite's server and database.
const exec = promisify(execFile);
const script = (file, args, env = {}) => exec(process.execPath, [file, ...args], { env: { ...process.env, PUBLIC_BASE_URL: baseUrl, ...env } });
const SHILLONG = { latitude: 25.5788, longitude: 91.8933 }; // no other test uses this area
const demoMembers = { email: { endsWith: '@example.test' } };

describe('Demo tools (development only)', () => {
  it('seeds illustrated demo members near you, who then like, match and message you', async () => {
    const you = await onboardedMember({ gender: 'man', genderPreferences: ['woman'], location: SHILLONG });
    const yourCell = (await prisma.tbl_user_location_cell.findUnique({ where: { user_id: BigInt(you.userId) } })).geohash;

    const seeded = await script('prisma/seed-demo.js', ['--near', you.userId]);
    assert.match(seeded.stdout, /24 added/);
    const members = await prisma.tbl_user_master.findMany({
      where: demoMembers,
      include: { location_cell: true, media: { where: { is_deleted: false } } },
    });
    assert.equal(members.length, 24);
    for (const m of members) {
      assert.ok(cellDistanceKm(yourCell, m.location_cell.geohash) < 25);
      assert.ok(m.media.length >= 1 && m.media.every((p) => p.moderation_status === 'approved' && p.size_bytes > 1000));
    }
    const photo = await storage.read(members[0].media[0].public_key);
    assert.equal(photo.subarray(0, 2).toString('hex'), 'ffd8'); // a real JPEG

    const liked = await script('prisma/demo-activity.js', ['likes', you.userId, '2']);
    assert.equal(liked.stdout.match(/liked you\./g)?.length, 2, liked.stdout);
    const likes = await prisma.tbl_user_like.findMany({
      where: { target_user_id: BigInt(you.userId) },
      include: { actor: { include: { profile: true, preference: true } } },
    });
    assert.equal(likes.length, 2);
    for (const l of likes) {
      // Only members whose preferences fit you, and yours them, are used.
      assert.equal(l.actor.profile.gender, 'woman');
      assert.ok(l.actor.preference.gender_preferences.includes('man'));
    }

    const back = await you.api.post('/api/v1/discovery/action').send({ targetUserId: likes[0].actor_user_id.toString(), action: 'like' }).expect(200);
    assert.equal(back.body.data.matched, true);

    const sent = await script('prisma/demo-activity.js', ['message', you.userId, 'Hello from a demo member']);
    assert.match(sent.stdout, /sent you a message/);
    const thread = await you.api.get(`/api/v1/conversations/${back.body.data.match.conversationId}/messages`).expect(200);
    assert.equal(thread.body.data.items[0].body, 'Hello from a demo member');

    // The tool's sessions end with each action.
    assert.equal(await prisma.tbl_user_session.count({ where: { device_id: 'demo-tools', revoked_at: null } }), 0);
  });

  it('refuses to run in production', async () => {
    for (const file of ['prisma/seed-demo.js', 'prisma/demo-activity.js']) {
      await assert.rejects(script(file, ['likes', '1'], { NODE_ENV: 'production' }), (err) => err.code === 1 && /development only/.test(err.stderr));
    }
  });
});
