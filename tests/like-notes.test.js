import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { onboardedMember, prisma } from './helpers.js';
import { devPurchaseToken } from '../src/providers/billing/devBilling.js';

const V1 = '/api/v1';
// A place no other test uses, so these members only meet each other.
const KOHIMA = { latitude: 25.6751, longitude: 94.1086 };

const like = (from, to, extra = {}) => from.api.post(`${V1}/discovery/action`).send({ targetUserId: to.userId, action: 'like', ...extra });
const premium = (m) =>
  m.api.post(`${V1}/purchases/verify`).send({ platform: 'dev', productId: 'zuneio.premium.monthly', purchaseToken: devPurchaseToken('zuneio.premium.monthly') }).expect(200);

async function withPrompt(m) {
  const prompts = (await m.api.get(`${V1}/prompts`).expect(200)).body.data;
  const promptId = prompts[0].id;
  await m.api.put(`${V1}/me/prompts`).send({ answers: [{ promptId, answer: 'Chai at sunrise on the hills' }] }).expect(200);
  return { promptId, prompt: prompts[0].text ?? prompts[0].prompt };
}

describe('Like with a note', () => {
  it('stores the note encrypted, with what was liked, and shows both in Likes you', async () => {
    const a = await onboardedMember({ location: KOHIMA });
    const b = await onboardedMember({ location: KOHIMA });
    const r = await like(a, b, { note: '  Love this, where was it taken?  ', likedItem: { type: 'photo', id: b.photo.mediaId } }).expect(200);
    assert.equal(r.body.data.matched, false);

    const row = await prisma.tbl_user_like.findUnique({ where: { actor_user_id_target_user_id: { actor_user_id: BigInt(a.userId), target_user_id: BigInt(b.userId) } } });
    assert.ok(row.note_enc && !row.note_enc.includes('Love this'), 'encrypted at rest');
    assert.deepEqual(row.liked_item, { type: 'photo', id: b.photo.mediaId });

    await premium(b);
    const items = (await b.api.get(`${V1}/discovery/likes-received`).expect(200)).body.data.items;
    const fromA = items.find((i) => i.userId === a.userId);
    assert.equal(fromA.note, 'Love this, where was it taken?');
    assert.equal(fromA.likedItem.type, 'photo');
    assert.equal(fromA.likedItem.id, b.photo.mediaId);
    assert.ok(fromA.likedItem.url);
  });

  it('free members get anonymous teasers: what was liked and a note’s first word, never who or the full note', async () => {
    const a = await onboardedMember({ location: KOHIMA });
    const c = await onboardedMember({ location: KOHIMA });
    const b = await onboardedMember({ location: KOHIMA });
    await like(a, b, { note: 'Where was this taken? Looks magical', likedItem: { type: 'photo', id: b.photo.mediaId } }).expect(200);
    await like(c, b, { note: 'Hello' }).expect(200);

    const body = (await b.api.get(`${V1}/discovery/likes-received`).expect(200)).body.data;
    assert.equal(body.canSeeList, false);
    assert.equal(body.items, undefined);
    assert.equal(body.count, 2);
    const raw = JSON.stringify(body);
    for (const leak of ['Looks magical', 'was this', a.userId, c.userId, 'displayName', 'userId']) assert.ok(!raw.includes(leak), `teasers must not include ${leak}`);
    const photo = body.teasers.find((t) => t.likedItem);
    assert.deepEqual(photo.note, { opening: 'Where', length: 35 });
    assert.equal(photo.likedItem.id, b.photo.mediaId, 'their own photo is shown');
    const oneWord = body.teasers.find((t) => !t.likedItem);
    assert.deepEqual(oneWord.note, { opening: null, length: 5 }, 'a one-word note is not given away');
  });

  it('a liked photo that was since removed is not shown; the note still is', async () => {
    const a = await onboardedMember({ location: KOHIMA });
    const b = await onboardedMember({ location: KOHIMA });
    await like(a, b, { note: 'Great smile', likedItem: { type: 'photo', id: b.photo.mediaId } }).expect(200);
    await prisma.tbl_profile_media.update({ where: { media_id: BigInt(b.photo.mediaId) }, data: { is_deleted: true } });
    await premium(b);
    const fromA = (await b.api.get(`${V1}/discovery/likes-received`).expect(200)).body.data.items.find((i) => i.userId === a.userId);
    assert.equal(fromA.note, 'Great smile');
    assert.equal(fromA.likedItem, null);
  });

  it('refuses contact details, links and payment requests, long notes, and items not on their profile', async () => {
    const a = await onboardedMember({ location: KOHIMA });
    const b = await onboardedMember({ location: KOHIMA });
    const other = await onboardedMember({ location: KOHIMA });
    const code = async (extra) => (await like(a, b, extra)).body.error?.code;
    assert.equal(await code({ note: 'text me on +91 98765 43210' }), 'LIKE_NOTE_NOT_ALLOWED');
    assert.equal(await code({ note: 'see https://example.com' }), 'LIKE_NOTE_NOT_ALLOWED');
    assert.equal(await code({ note: 'x'.repeat(141) }), 'LIKE_NOTE_TOO_LONG');
    assert.equal(await code({ likedItem: { type: 'photo', id: other.photo.mediaId } }), 'LIKE_ITEM_GONE');
    assert.equal(await code({ likedItem: { type: 'prompt', id: '999999' } }), 'LIKE_ITEM_GONE');
    const pass = await a.api.post(`${V1}/discovery/action`).send({ targetUserId: b.userId, action: 'pass', note: 'hi' });
    assert.equal(pass.body.error.code, 'VALIDATION_FAILED');
    const none = await prisma.tbl_user_like.count({ where: { actor_user_id: BigInt(a.userId), target_user_id: BigInt(b.userId) } });
    assert.equal(none, 0, 'a refused like is not recorded and uses no quota');
  });

  it('on a match, the note opens the chat with what it was about', async () => {
    const a = await onboardedMember({ location: KOHIMA });
    const b = await onboardedMember({ location: KOHIMA });
    const { promptId } = await withPrompt(b);
    await like(a, b, { note: 'Same! Which hill?', likedItem: { type: 'prompt', id: promptId } }).expect(200);
    const m = (await like(b, a).expect(200)).body.data;
    assert.equal(m.matched, true);

    const msgs = (await b.api.get(`${V1}/conversations/${m.match.conversationId}/messages`).expect(200)).body.data;
    const list = msgs.items ?? msgs.messages ?? msgs;
    assert.equal(list.length, 1);
    assert.equal(list[0].body, 'Same! Which hill?');
    assert.equal(list[0].mine, false);
    assert.equal(list[0].likedItem.type, 'prompt');
    assert.equal(list[0].likedItem.answer, 'Chai at sunrise on the hills');
  });

  it('a plain like still works and opens an empty chat on a match', async () => {
    const a = await onboardedMember({ location: KOHIMA });
    const b = await onboardedMember({ location: KOHIMA });
    await like(a, b).expect(200);
    const m = (await like(b, a).expect(200)).body.data;
    const msgs = (await a.api.get(`${V1}/conversations/${m.match.conversationId}/messages`).expect(200)).body.data;
    assert.equal((msgs.items ?? msgs.messages ?? msgs).length, 0);
  });
});
