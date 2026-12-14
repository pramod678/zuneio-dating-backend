import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notoEmoji } from '../src/providers/gifs/notoEmoji.js';
import { clearLimits, http, match, member } from './setup/app.js';

const titles = async (q) => (await notoEmoji.search(q, 0)).items.map((g) => g.title);

test('the built-in set pages through every GIF once, with IDs a message accepts', async () => {
  const all = [];
  let next = 0;
  while (next !== null) {
    const page = await notoEmoji.trending(next);
    all.push(...page.items);
    next = page.next;
  }
  assert.ok(all.length > 60);
  assert.equal(new Set(all.map((g) => g.id)).size, all.length);
  for (const gif of all) {
    assert.match(gif.id, /^[A-Za-z0-9]{1,64}$/);
    assert.match(gif.url, /^https:\/\/fonts\.gstatic\.com\/s\/e\/notoemoji\/latest\/[0-9a-f_]+\/512\.webp$/);
    assert.deepEqual(await notoEmoji.get(gif.id), gif);
  }
  assert.equal(await notoEmoji.get('nothing'), null);
});

test('every quick search in the app finds the right GIFs', async () => {
  const expected = { Hello: 'Waving hand', Haha: 'Tears of joy', Love: 'Red heart', Yes: 'Thumbs up', 'Thank you': 'Folded hands', Hug: 'Hug', 'Good morning': 'Smiling sun', 'Good night': 'Sleepy moon' };
  for (const [idea, title] of Object.entries(expected)) {
    const found = await titles(idea);
    assert.ok(found.includes(title), `${idea}: ${found}`);
    assert.ok(found.length >= 4, `${idea}: only ${found.length}`);
  }
  assert.ok(!(await titles('thank you')).includes('Crying loudly'));
  assert.ok((await titles('thank you so much')).includes('Folded hands'));
  assert.ok((await titles('NAMASTE!')).includes('Folded hands'));
  assert.deepEqual(await titles('xylophone'), []);
  assert.deepEqual(await titles('!!!'), []);
});

test('the app is told GIFs are on, can search them and can send one', async () => {
  await clearLimits();
  const config = await http.get('/api/v1/config').expect(200);
  assert.equal(config.body.data.features.gifs, true);

  const asha = await member({ name: 'Asha' });
  const ravi = await member({ name: 'Ravi', gender: 'man' });
  const { conversationId } = await match(asha, ravi);
  const found = await asha.get('/gifs?q=hug').expect(200);
  assert.equal(found.body.data.attribution, 'Noto Animated Emoji by Google · CC BY 4.0');
  const [gif] = found.body.data.items;

  const path = `/conversations/${conversationId}/messages`;
  const sent = await asha.post(path, { clientMessageId: crypto.randomUUID(), gifId: gif.id });
  assert.ok(sent.status < 300, JSON.stringify(sent.body));
  const seen = await ravi.get(path).expect(200);
  assert.ok(JSON.stringify(seen.body).includes(gif.url));

  const unknown = await asha.post(path, { clientMessageId: crypto.randomUUID(), gifId: 'nothing' });
  assert.equal(unknown.status, 400);
});
