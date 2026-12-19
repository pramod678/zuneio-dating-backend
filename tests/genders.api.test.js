import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { clearLimits, member, prisma } from './setup/app.js';

const GENDERS = ['woman', 'man', 'non_binary', 'other'];
/** An age no other test uses, so that each feed holds only the members made here. */
const YEARS = 57;

const person = async (gender, showMe = []) => {
  const user = await member({ name: gender, gender, years: YEARS });
  await prisma.tbl_user_preference.update({ where: { user_id: user.id }, data: { age_min: YEARS - 1, age_max: YEARS + 1, gender_preferences: showMe } });
  return user;
};
/** One of each gender, made one after another (member() numbers them). */
const oneOfEach = async () => {
  const people = {};
  for (const g of GENDERS) people[g] = await person(g);
  return people;
};
const feed = async (user) => new Set((await user.get('/discovery').expect(200)).body.data.items.map((i) => i.userId));
const like = async (user, other) => (await user.post('/discovery/action', { targetUserId: String(other.id), action: 'like' }).expect(200)).body.data;

before(clearLimits);

test('by default members of every gender see, like and match each other', async () => {
  const ones = await oneOfEach();
  const others = await oneOfEach();
  for (const a of GENDERS) {
    const seen = await feed(ones[a]);
    for (const b of GENDERS) assert.ok(seen.has(String(others[b].id)), `${a} sees ${b}`);
  }
  for (const a of GENDERS) {
    for (const b of GENDERS) {
      assert.equal((await like(ones[a], others[b])).matched, false);
      assert.equal((await like(others[b], ones[a])).matched, true, `${a} matches ${b}`);
    }
  }
});

test('a member’s own choice is kept, for what they see and who sees them', async () => {
  const woman = await person('woman', ['woman', 'non_binary']);
  const people = await oneOfEach();
  const seen = await feed(woman);
  for (const g of GENDERS) {
    const chosen = ['woman', 'non_binary'].includes(g);
    assert.equal(seen.has(String(people[g].id)), chosen, `she sees ${g}`);
    assert.equal((await feed(people[g])).has(String(woman.id)), chosen, `${g} sees her`);
  }
});
