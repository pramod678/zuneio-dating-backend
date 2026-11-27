import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { app } from './helpers.js';

describe('Operations (SRS §9)', () => {
  it('exposes liveness and readiness', async () => {
    assert.deepEqual((await request(app).get('/health/live').expect(200)).body, { status: 'ok' });
    const ready = (await request(app).get('/health/ready').expect(200)).body;
    assert.deepEqual(ready, { status: 'ok', db: 'fulfilled', redis: 'fulfilled' });
  });

  it('serves Prometheus metrics with route templates, never raw IDs', async () => {
    await request(app).get('/api/v1/conversations/12345/messages');
    const text = (await request(app).get('/metrics').expect(200)).text;
    assert.match(text, /zuneio_http_request_duration_seconds_bucket/);
    assert.match(text, /zuneio_realtime_connections/);
    assert.ok(!text.includes('12345'), 'IDs must not become label values');
  });

  it('answers unknown routes with the standard error envelope', async () => {
    const r = await request(app).get('/api/v1/definitely-not-here');
    assert.equal(r.status, 401); // everything under /api/v1 needs a session first
    const n = await request(app).get('/nope').expect(404);
    assert.equal(n.body.success, false);
    assert.equal(n.body.error.code, 'NOT_FOUND');
    assert.ok(n.body.requestId);
  });
});
