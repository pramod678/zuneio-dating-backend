import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { app, prisma } from './helpers.js';
import { ARGON2_PARAMS, hashPassword, verifyPassword } from '../src/modules/admin/password.js';

const H = { 'x-requested-with': 'zuneio-admin' };

describe('Staff password hashing (Argon2id)', () => {
  it('hashes with Argon2id in PHC format, salted, and verifies only the right password', async () => {
    const a = await hashPassword('a sufficiently long passphrase');
    const b = await hashPassword('a sufficiently long passphrase');
    assert.match(a, new RegExp(`^\\$argon2id\\$v=19\\$m=${ARGON2_PARAMS.memory},t=${ARGON2_PARAMS.passes},p=${ARGON2_PARAMS.parallelism}\\$`));
    assert.notEqual(a, b, 'every hash has its own salt');
    assert.deepEqual(await verifyPassword('a sufficiently long passphrase', a), { ok: true, needsRehash: false });
    assert.equal((await verifyPassword('a sufficiently long passphrasE', a)).ok, false);
  });

  it('still accepts legacy bcrypt hashes and asks for a rehash only after a correct password', async () => {
    const legacy = await bcrypt.hash('legacy-password-123', 4);
    assert.deepEqual(await verifyPassword('legacy-password-123', legacy), { ok: true, needsRehash: true });
    assert.deepEqual(await verifyPassword('wrong-password-123', legacy), { ok: false, needsRehash: false });
  });

  it('asks for a rehash when stored parameters are weaker than today’s', async () => {
    const weak = await hashPassword('weak-params-password', { memory: 8192, passes: 1, parallelism: 1, tagLength: 32 });
    assert.deepEqual(await verifyPassword('weak-params-password', weak), { ok: true, needsRehash: true });
  });

  it('rejects malformed or empty stored hashes', async () => {
    for (const stored of ['', null, 'plain-text', '$argon2i$v=19$m=1,t=1,p=1$AAAA$AAAA', '$argon2id$v=19$m=x,t=1,p=1$AAAA$AAAA']) {
      assert.equal((await verifyPassword('anything', stored)).ok, false, String(stored));
    }
  });

  it('upgrades a bcrypt staff account to Argon2id at sign-in, and the new hash keeps working', async () => {
    const role = await prisma.tbl_admin_role.findUnique({ where: { role_key: 'moderator' } });
    const email = `rehash.${Date.now()}@staff.test`;
    const password = 'correct-horse-battery-staple';
    const admin = await prisma.tbl_admin_user.create({
      data: { email, full_name: 'Rehash', password_hash: await bcrypt.hash(password, 4), role_id: role.role_id },
    });

    await request(app).post('/admin/v1/auth/login').set(H).send({ email, password }).expect(200);
    const after = await prisma.tbl_admin_user.findUnique({ where: { admin_id: admin.admin_id } });
    assert.match(after.password_hash, /^\$argon2id\$/);

    await request(app).post('/admin/v1/auth/login').set(H).send({ email, password }).expect(200);
    const wrong = await request(app).post('/admin/v1/auth/login').set(H).send({ email, password: 'not-the-password' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.code, 'ADMIN_INVALID_CREDENTIALS');
  });

  it('answers unknown emails with the same error', async () => {
    const r = await request(app).post('/admin/v1/auth/login').set(H).send({ email: 'nobody@staff.test', password: 'whatever-password' });
    assert.equal(r.status, 401);
    assert.equal(r.body.error.code, 'ADMIN_INVALID_CREDENTIALS');
  });
});
