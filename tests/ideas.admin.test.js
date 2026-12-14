import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidateSettings, SETTING_DEFAULTS } from '../src/common/settings.js';
import { member, prisma, staff } from './setup/app.js';

const counts = (data, feature) => data.features.find((f) => f.feature === feature) ?? { builtIn: 0, ai: 0, aiFailed: 0 };

test('ideas overview: totals by feature, for staff who manage limits only', async () => {
  const admin = await staff();
  const overview = async () => (await admin.get('/ideas/overview').expect(200)).body.data;
  const before = await overview();
  const m = await member();
  const row = (over) => ({ user_id: m.id, feature: 'bio', engine: 'rules', status: 'ok', ...over });
  await prisma.tbl_ai_usage.createMany({
    data: [
      row(),
      row(),
      row({ engine: 'claude', model: 'claude-opus-5-5', cost_micros: 1_250_000 }),
      row({ engine: 'claude', status: 'failed' }),
      row({ feature: 'dates' }),
      row({ feature: 'long_ago', created_date: new Date(Date.now() - 60 * 86_400_000) }),
    ],
  });
  const after = await overview();
  const added = (feature) => ['builtIn', 'ai', 'aiFailed'].map((k) => counts(after, feature)[k] - counts(before, feature)[k]);
  assert.deepEqual(added('bio'), [2, 1, 1]);
  assert.deepEqual(added('dates'), [1, 0, 0]);
  assert.ok(!after.features.some((f) => f.feature === 'long_ago'));
  assert.equal(Math.round((after.monthCostUsd - before.monthCostUsd) * 100), 125);
  assert.equal(after.members - before.members, 1);
  assert.deepEqual(after.engine, { kind: 'builtIn', model: null });
  await (await staff('moderator')).get('/ideas/overview').expect(403);
});

test('the new limits can be changed from the console, within their range', async () => {
  const admin = await staff();
  await admin.put('/config/settings/ai.enabled', { value: 2 }).expect(400);
  await admin.put('/config/settings/ai.daily_requests', { value: 25 }).expect(200);
  assert.equal((await admin.get('/ideas/overview')).body.data.settings.dailyRequests, 25);
  await admin.put('/config/settings/ai.daily_requests', { value: SETTING_DEFAULTS['ai.daily_requests'] }).expect(200);
  invalidateSettings();
});
