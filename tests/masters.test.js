import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { adminAgent, app, onboardedMember, prisma, registerMember, api, testJpeg } from './helpers.js';

const loc = { latitude: 26.9124, longitude: 75.7873 }; // Jaipur
const A = '/admin/v1/masters';

describe('Master data: admin management (SRS §5.2, FR-PROF-03/04/05)', () => {
  it('needs masters.manage; every master is listed with its fields', async () => {
    const mod = await adminAgent('moderator');
    assert.equal((await mod.get(A)).status, 403);

    const admin = await adminAgent('administrator');
    const list = (await admin.get(A).expect(200)).body.data;
    const keys = list.map((m) => m.key);
    for (const k of ['interests', 'prompts', 'language', 'education_level', 'drinking', 'smoking', 'exercise', 'icebreakers', 'report_reasons']) assert.ok(keys.includes(k), k);
    const interests = list.find((m) => m.key === 'interests');
    assert.deepEqual(interests.fields.map((f) => f.key), ['name', 'category', 'icon', 'image']);
    assert.equal(interests.fields.find((f) => f.key === 'icon').options, undefined, 'the summary leaves the icon list out');
    assert.ok(interests.total > 0 && interests.active <= interests.total);
    assert.equal((await admin.get(`${A}/nope`)).status, 404);
  });

  it('adds, renames, hides, restores and deletes an interest; members see each change', async () => {
    const admin = await adminAgent('super_admin');
    const member = await registerMember();
    const m = api(member.accessToken);
    const catalogue = async () => (await m.get('/api/v1/interests').expect(200)).body.data.map((i) => i.name);

    const created = (await admin.post(`${A}/interests`).send({ name: 'Kayaking', category: 'Outdoors' }).expect(201)).body.data;
    assert.ok((await catalogue()).includes('Kayaking'));
    const dup = await admin.post(`${A}/interests`).send({ name: 'kayaking', category: 'Outdoors' });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'MASTER_DUPLICATE');

    await admin.patch(`${A}/interests/${created.id}`).send({ name: 'Sea kayaking' }).expect(200);
    await admin.patch(`${A}/interests/${created.id}`).send({ active: false }).expect(200);
    assert.ok(!(await catalogue()).includes('Sea kayaking'));
    const hidden = await prisma.tbl_audit_log.findFirst({ where: { action: 'master.deactivated', object_id: created.id } });
    assert.ok(hidden, 'hiding is audit-logged');

    await admin.delete(`${A}/interests/${created.id}`).expect(200);
    const after = (await admin.get(`${A}/interests`).expect(200)).body.data.items;
    assert.ok(!after.some((i) => i.id === created.id));

    // Adding the same name again brings the deleted row back rather than failing on the unique index.
    const again = (await admin.post(`${A}/interests`).send({ name: 'Sea kayaking', category: 'Outdoors' }).expect(201)).body.data;
    assert.equal(again.id, created.id);
    assert.equal(again.restored, true);
    assert.ok((await catalogue()).includes('Sea kayaking'));
  });

  it('refuses to delete a value members use, and counts the usage', async () => {
    const admin = await adminAgent('super_admin');
    const member = await onboardedMember({ location: loc });
    const used = (await member.api.get('/api/v1/me').expect(200)).body.data.interests[0];
    const r = await admin.delete(`${A}/interests/${used.id}`);
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'MASTER_IN_USE');
    const row = (await admin.get(`${A}/interests`).expect(200)).body.data.items.find((i) => i.id === used.id);
    assert.ok(row.usage >= 1);
  });

  it('reorders prompts for members, and rejects an order that misses a value', async () => {
    const admin = await adminAgent('super_admin');
    const member = await registerMember();
    const m = api(member.accessToken);
    const ids = (await admin.get(`${A}/prompts`).expect(200)).body.data.items.map((i) => i.id);
    const reversed = [...ids].reverse();
    await admin.put(`${A}/prompts/order`).send({ ids: reversed }).expect(200);
    assert.deepEqual((await m.get('/api/v1/prompts').expect(200)).body.data.map((p) => p.id), reversed);
    const bad = await admin.put(`${A}/prompts/order`).send({ ids: reversed.slice(1) });
    assert.equal(bad.body.error.code, 'MASTER_INVALID_ORDER');
    await admin.put(`${A}/prompts/order`).send({ ids }).expect(200);
  });

  it('checks icebreaker placeholders', async () => {
    const admin = await adminAgent('super_admin');
    const bad = await admin.post(`${A}/icebreakers`).send({ template: 'What do you think of {city}?' });
    assert.equal(bad.body.error.code, 'MASTER_INVALID_TEMPLATE');
    await admin.post(`${A}/icebreakers`).send({ template: 'Tell me the story behind {prompt}' }).expect(201);
  });

  it('a new report reason reaches members and the queue with its priority; its code is fixed', async () => {
    const admin = await adminAgent('super_admin');
    const reporter = await onboardedMember({ location: loc });
    const subject = await onboardedMember({ location: loc });
    await admin.post(`${A}/report_reasons`).send({ code: 'romance_scam', label: 'Romance scam', caseType: 'scam', priority: 1 }).expect(201);
    const reasons = (await reporter.api.get('/api/v1/report-reasons').expect(200)).body.data;
    assert.ok(reasons.some((r) => r.code === 'romance_scam'));

    await reporter.api.post('/api/v1/reports').send({ reportedUserId: subject.userId, contentType: 'profile', reasonCode: 'romance_scam' }).expect(201);
    const kase = await prisma.tbl_moderation_case.findFirst({ where: { subject_user_id: BigInt(subject.userId) }, orderBy: { case_id: 'desc' } });
    assert.equal(kase.priority, 1);
    assert.equal(kase.case_type, 'scam');

    assert.equal((await admin.patch(`${A}/report_reasons/romance_scam`).send({ code: 'other_code' })).status, 400);
    assert.equal((await admin.delete(`${A}/report_reasons/romance_scam`)).body.error.code, 'MASTER_IN_USE');
  });
});

describe('Profile option lists: members (FR-PROF-05)', () => {
  it('members pick lifestyle details from the lists; others see the labels', async () => {
    const member = await onboardedMember({ location: loc });
    const lists = (await member.api.get('/api/v1/lookups').expect(200)).body.data;
    const language = lists.find((l) => l.type === 'language');
    assert.equal(language.selection, 'multi');
    assert.equal(language.max, 5);
    assert.ok(language.options.some((o) => o.code === 'hi'));

    const me = (await member.api.put('/api/v1/me/lookups').send({ selections: { language: ['hi', 'en'], drinking: ['socially'] } }).expect(200)).body.data;
    assert.deepEqual(new Set(me.lifestyle.language.map((v) => v.code)), new Set(['en', 'hi']));
    assert.deepEqual(me.lifestyle.drinking.map((v) => v.label), ['Socially']);
    assert.deepEqual(me.lifestyle.smoking, []);

    const preview = (await member.api.get('/api/v1/me/preview').expect(200)).body.data;
    assert.deepEqual(preview.lifestyle.map((l) => l.type), ['language', 'drinking']);
    assert.deepEqual(preview.lifestyle[0].values, ['English', 'Hindi'], 'values follow the admin order');
    assert.equal(preview.lifestyle[0].icon, null, 'multi-choice lists carry no icon');
    assert.equal(preview.lifestyle[1].icon, 'wine_bar', 'a single choice shows its value icon');

    // Only the lists named are replaced; an empty array clears one.
    const cleared = (await member.api.put('/api/v1/me/lookups').send({ selections: { drinking: [] } }).expect(200)).body.data;
    assert.equal(cleared.lifestyle.language.length, 2);
    assert.deepEqual(cleared.lifestyle.drinking, []);
  });

  it('enforces the list rules', async () => {
    const member = await registerMember();
    const m = api(member.accessToken);
    const code = async (selections) => (await m.put('/api/v1/me/lookups').send({ selections })).body.error?.code;
    assert.equal(await code({ smoking: ['never', 'socially'] }), 'PROF_TOO_MANY_OPTIONS');
    assert.equal(await code({ language: ['en', 'hi', 'ta', 'te', 'kn', 'ml'] }), 'PROF_TOO_MANY_OPTIONS');
    assert.equal(await code({ religion: ['x'] }), 'PROF_UNKNOWN_LIST');
    assert.equal(await code({ exercise: ['sometimes', 'sometimes'] }), 'PROF_DUPLICATE_OPTION');
    assert.equal(await code({ exercise: ['marathons'] }), 'PROF_INVALID_OPTION');
  });

  it('a hidden value stays with members who chose it but cannot be newly chosen', async () => {
    const admin = await adminAgent('super_admin');
    const created = (await admin.post(`${A}/exercise`).send({ label: 'Twice a day' }).expect(201)).body.data;
    assert.equal(created.values.code, 'twice_a_day', 'code is made from the label');

    const early = await registerMember();
    const late = await registerMember();
    await api(early.accessToken).put('/api/v1/me/lookups').send({ selections: { exercise: ['twice_a_day'] } }).expect(200);
    await admin.patch(`${A}/exercise/${created.id}`).send({ active: false }).expect(200);

    const lists = (await api(late.accessToken).get('/api/v1/lookups').expect(200)).body.data;
    assert.ok(!lists.find((l) => l.type === 'exercise').options.some((o) => o.code === 'twice_a_day'));
    const refused = await api(late.accessToken).put('/api/v1/me/lookups').send({ selections: { exercise: ['twice_a_day'] } });
    assert.equal(refused.body.error.code, 'PROF_INVALID_OPTION');
    await api(early.accessToken).put('/api/v1/me/lookups').send({ selections: { exercise: ['twice_a_day'] } }).expect(200);

    const row = (await admin.get(`${A}/exercise`).expect(200)).body.data.items.find((i) => i.id === created.id);
    assert.equal(row.usage, 1);
    assert.equal(row.active, false);
  });
});

describe('Master data icons and photos', () => {
  it('icons come from the shared list and reach members', async () => {
    const admin = await adminAgent('super_admin');
    const member = await registerMember();
    const m = api(member.accessToken);

    const detail = (await admin.get(`${A}/interests`).expect(200)).body.data;
    const iconField = detail.master.fields.find((f) => f.key === 'icon');
    assert.ok(iconField.options.some((o) => o.key === 'kayaking'), 'the icon picker gets the catalogue');
    assert.ok((await m.get('/api/v1/interests').expect(200)).body.data.find((i) => i.name === 'Hiking').icon === 'hiking', 'seeded icons');

    const bad = await admin.post(`${A}/interests`).send({ name: 'Rafting', category: 'Outdoors', icon: 'not_an_icon' });
    assert.equal(bad.body.error.code, 'VALIDATION_FAILED');
    const made = (await admin.post(`${A}/interests`).send({ name: 'Rafting', category: 'Outdoors', icon: 'kayaking' }).expect(201)).body.data;
    assert.equal((await m.get('/api/v1/interests').expect(200)).body.data.find((i) => i.id === made.id).icon, 'kayaking');
    await admin.patch(`${A}/interests/${made.id}`).send({ icon: null }).expect(200);
    assert.equal((await m.get('/api/v1/interests').expect(200)).body.data.find((i) => i.id === made.id).icon, null);

    const reasons = (await m.get('/api/v1/report-reasons').expect(200)).body.data;
    assert.equal(reasons.find((r) => r.code === 'scam').icon, 'money_off');
    const lists = (await m.get('/api/v1/lookups').expect(200)).body.data;
    assert.equal(lists.find((l) => l.type === 'drinking').options.find((o) => o.code === 'never').icon, 'no_drinks');
  });

  it('a photo is re-encoded as a square JPEG, replaced and removed; members get a working URL', async () => {
    const admin = await adminAgent('super_admin');
    const member = await registerMember();
    const m = api(member.accessToken);
    const made = (await admin.post(`${A}/interests`).send({ name: 'Pottery', category: 'Creative' }).expect(201)).body.data;
    const put = (buf, type = 'image/jpeg') => admin.put(`${A}/interests/${made.id}/image`).set('Content-Type', type).send(buf);

    const first = (await put(await testJpeg({ width: 900, height: 600, exif: { IFD0: { Copyright: 'synthetic' } } })).expect(200)).body.data;
    const row1 = await prisma.tbl_interest_master.findUnique({ where: { interest_id: BigInt(made.id) } });
    assert.ok(row1.image_key.startsWith(`masters/interests/${made.id}/`));

    const listed = (await m.get('/api/v1/interests').expect(200)).body.data.find((i) => i.id === made.id);
    assert.ok(listed.imageUrl);
    const file = await request(app).get(new URL(listed.imageUrl).pathname).buffer(true).expect(200);
    const sharp = (await import('sharp')).default;
    const meta = await sharp(file.body).metadata();
    assert.equal(meta.format, 'jpeg');
    assert.equal(meta.width, 1024);
    assert.equal(meta.height, 1024);
    assert.equal(meta.exif, undefined, 'metadata is stripped');
    assert.ok(first.image);

    const second = (await put(await testJpeg({ width: 400, height: 400 })).expect(200)).body.data;
    assert.equal(second.replaced, true);
    const row2 = await prisma.tbl_interest_master.findUnique({ where: { interest_id: BigInt(made.id) } });
    assert.notEqual(row2.image_key, row1.image_key);
    assert.equal((await request(app).get(new URL(first.image).pathname)).status, 404, 'the old file is gone');

    await admin.delete(`${A}/interests/${made.id}/image`).expect(200);
    assert.equal((await m.get('/api/v1/interests').expect(200)).body.data.find((i) => i.id === made.id).imageUrl, null);
    assert.ok(await prisma.tbl_audit_log.findFirst({ where: { action: 'master.image_set', object_id: made.id } }));
  });

  it('refuses files that are not usable photos', async () => {
    const admin = await adminAgent('super_admin');
    const made = (await admin.post(`${A}/interests`).send({ name: 'Origami', category: 'Creative' }).expect(201)).body.data;
    const url = `${A}/interests/${made.id}/image`;
    assert.equal((await admin.put(url).set('Content-Type', 'image/png').send(Buffer.from('not really a png'))).body.error.code, 'MASTER_IMAGE_INVALID');
    assert.equal((await admin.put(url).set('Content-Type', 'image/jpeg').send(await testJpeg({ width: 60, height: 60 }))).body.error.code, 'MASTER_IMAGE_TOO_SMALL');
    const prompt = (await admin.get(`${A}/prompts`).expect(200)).body.data.items[0];
    const r = await admin.put(`${A}/prompts/${prompt.id}/image`).set('Content-Type', 'image/jpeg').send(await testJpeg());
    assert.equal(r.body.error.code, 'MASTER_IMAGE_NOT_SUPPORTED');
  });
});
