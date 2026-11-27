/**
 * DEV ONLY: synthetic members so discovery, matching and chat can be tried locally.
 * Names are invented and photos are illustrations tagged "DEMO" (demo-art.js) – no real people.
 * Refuses to run in production. Login identifiers use the +91 99999 000xx range and the
 * example.test domain; re-running adds only what is missing.
 *
 *   npm run db:seed:demo                    members around central Bengaluru
 *   npm run db:seed:demo -- --near <you>    moves every demo member around your coarse area
 *                                           (<you>: the phone number, email or user ID you sign in with)
 */
import { DEMO_EMAIL_DOMAIN, findAccount } from './demo-support.js'; // first: refuses production
import crypto from 'node:crypto';
import sharp from 'sharp';
import ngeohash from 'ngeohash';
import { PrismaClient } from '@prisma/client';
import { localStorage } from '../src/providers/storage/localStorage.js';
import { pick, portraitSvg, sceneSvg, seededRandom } from './demo-art.js';

const prisma = new PrismaClient();
const BENGALURU = { latitude: 12.9716, longitude: 77.5946 };

const MEMBERS = [
  ['Asha', 'woman'], ['Rhea', 'woman'], ['Ishaan', 'man'], ['Kavya', 'woman'], ['Vihaan', 'man'], ['Tara', 'woman'],
  ['Neel', 'man'], ['Diya', 'woman'], ['Arjun', 'man'], ['Mira', 'woman'], ['Sahil', 'man'], ['Anika', 'woman'],
  ['Dev', 'man'], ['Zoya', 'woman'], ['Kiran', 'non_binary'], ['Riya', 'woman'], ['Aditya', 'man'], ['Leela', 'woman'],
  ['Nikhil', 'man'], ['Sana', 'woman'], ['Rohan', 'man'], ['Pooja', 'woman'], ['Varun', 'man'], ['Nina', 'woman'],
];
const INTENTS = ['dating', 'long_term', 'dating', 'friendship', 'long_term', 'dating'];
const PROFESSIONS = ['Product designer', 'Software engineer', 'Teacher', 'Architect', 'Physiotherapist', 'Journalist', 'Data analyst', 'Chef', 'Marketing manager', 'Doctor', 'Photographer', 'Lawyer'];
const BIOS = [
  'Weekend trekker, weekday coder.',
  'Filter coffee loyalist. Ask me about my plants.',
  'Looking for someone to explore new cafés with.',
  'Bookshelf bigger than my wardrobe.',
  'Amateur baker, professional overthinker.',
  'Will trade travel stories for food recommendations.',
  'Learning the guitar, slowly.',
  'Sunrise runs and sunset chai.',
  'Dog person currently without a dog.',
  'Board games, bad puns, good company.',
  'On a mission to find the city’s best dosa.',
  null,
];
const ANSWERS = {
  'A perfect Sunday is…': ['A slow breakfast, a long walk and an early night.', 'Farmers’ market in the morning, board games by evening.'],
  'I get way too excited about…': ['The first chai after the rain.', 'Finding a bookshop I have never been to.'],
  'The way to win me over is…': ['Good playlists and better questions.', 'Make me laugh, then recommend a book.'],
  'My simple pleasures are…': ['Window seats, filter coffee and sunsets.', 'Fresh sheets and a podcast I love.'],
  'I’m looking for someone who…': ['Is kind to waiters and curious about everything.', 'Wants to plan the next trip with me.'],
  'Two truths and a lie…': ['I can juggle, I have seen the Northern Lights, I have never had pizza.', 'I speak four languages, I bake sourdough, I am scared of pigeons.'],
  'A friend would describe me as…': ['The one who always has snacks.', 'Calm, curious and a little competitive.'],
  'The best trip I have taken…': ['A rainy train ride through the Western Ghats.', 'Backpacking across Rajasthan with my cousins.'],
};

// Mostly opposite-gender, plus same-gender and open members, so every preference can be tried.
function genderPreferences(gender, i) {
  if (gender === 'non_binary') return [];
  if (i % 7 === 6) return ['man', 'woman', 'non_binary'];
  if (i % 5 === 4) return [gender];
  return [gender === 'woman' ? 'man' : 'woman'];
}

// Some friendship seekers only want friendship, so the intent filter is visible in discovery.
const intentPreferences = (intent, i) => (intent === 'friendship' && i % 4 === 3 ? ['friendship'] : []);

function shuffle(rng, list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// About ±13 km around the centre, well inside the default 50 km distance setting.
const cellNear = (center, rng) => ngeohash.encode(center.latitude + (rng() - 0.5) * 0.24, center.longitude + (rng() - 0.5) * 0.24, 5);
const recently = (rng) => new Date(Date.now() - Math.floor(rng() * 72) * 3_600_000);

async function storePhoto(svg, order) {
  const buffer = await sharp(Buffer.from(svg)).jpeg({ quality: 82, mozjpeg: true }).toBuffer();
  const key = `media/demo/${crypto.randomUUID()}.jpg`;
  await localStorage.write(key, buffer);
  return {
    quarantine_key: `quarantine/demo/${crypto.randomUUID()}`,
    public_key: key,
    mime_type: 'image/jpeg',
    size_bytes: buffer.length,
    width: 800,
    height: 1000,
    display_order: order,
    moderation_status: 'approved',
  };
}

/** A portrait first, then scenes from the member's interests. */
function photosFor(rng, i, gender, interests) {
  const svgs = [portraitSvg(rng, { gender })];
  if (i % 4 !== 3) svgs.push(sceneSvg(rng, interests[0].name));
  if (i % 3 === 0 && interests[1]) svgs.push(sceneSvg(rng, interests[1].name));
  return Promise.all(svgs.map((svg, order) => storePhoto(svg, order)));
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function main() {
  const args = process.argv.slice(2);
  let center = BENGALURU;
  if (args.includes('--near')) {
    const you = await findAccount(prisma, args[args.indexOf('--near') + 1]);
    if (!you) fail('No member found for --near. Use the phone number, email or user ID you sign in with.');
    if (!you.location_cell) fail('That account has no location yet. Share your approximate location in the app, then run this again.');
    center = ngeohash.decode(you.location_cell.geohash);
  }

  const where = { is_activated: true, is_deleted: false };
  const [interests, prompts] = await Promise.all([prisma.tbl_interest_master.findMany({ where }), prisma.tbl_prompt_master.findMany({ where })]);
  if (!interests.length) fail('Run npm run db:seed first');

  const counts = { created: 0, moved: 0, newPhotos: 0, skipped: 0 };
  for (const [i, [name, gender]] of MEMBERS.entries()) {
    const rng = seededRandom(7919 * (i + 1));
    const placeRng = seededRandom(104_729 * (i + 1));
    const phone = `+9199999${String(i).padStart(5, '0')}`;
    const email = `demo${i}${DEMO_EMAIL_DOMAIN}`;
    const existing = await prisma.tbl_user_master.findFirst({
      where: { OR: [{ phone_e164: phone }, { email }] },
      include: { profile: true, media: true, interests: { include: { interest: true } } },
    });

    if (existing) {
      // Someone signed up with this number in development: never touch a real account.
      if (existing.email !== email) {
        counts.skipped += 1;
        continue;
      }
      if (args.includes('--near')) {
        const geohash = cellNear(center, placeRng);
        await prisma.tbl_user_location_cell.upsert({ where: { user_id: existing.user_id }, create: { user_id: existing.user_id, geohash }, update: { geohash } });
        await prisma.tbl_user_master.update({ where: { user_id: existing.user_id }, data: { last_active_at: recently(placeRng) } });
        counts.moved += 1;
      }
      // Earlier versions of this script stored 1-byte placeholder rows; swap them for illustrations.
      const live = existing.media.filter((m) => !m.is_deleted);
      if (live.length && live.every((m) => m.size_bytes <= 1)) {
        await prisma.tbl_profile_media.updateMany({ where: { media_id: { in: live.map((m) => m.media_id) } }, data: { is_deleted: true } });
        for (const m of live) if (m.public_key) await localStorage.remove(m.public_key);
        const photos = await photosFor(rng, i, existing.profile.gender, existing.interests.map((x) => x.interest));
        await prisma.tbl_profile_media.createMany({ data: photos.map((p) => ({ ...p, user_id: existing.user_id })) });
        counts.newPhotos += 1;
      }
      continue;
    }

    const age = 21 + Math.floor(rng() * 17);
    const dob = new Date(Date.UTC(new Date().getUTCFullYear() - age, Math.floor(rng() * 12), 1 + Math.floor(rng() * 27)));
    const intent = INTENTS[i % INTENTS.length];
    const memberInterests = shuffle(rng, interests).slice(0, 4 + Math.floor(rng() * 3));
    const memberPrompts = shuffle(rng, prompts).slice(0, 1 + Math.floor(rng() * 3));
    await prisma.tbl_user_master.create({
      data: {
        phone_e164: phone,
        email,
        account_status: 'active',
        discovery_eligible: true,
        age_confirmed_at: new Date(),
        last_active_at: recently(rng),
        profile: {
          create: { display_name: name, date_of_birth: dob, gender, bio: BIOS[i % BIOS.length], profession: PROFESSIONS[i % PROFESSIONS.length], onboarding_step: 'complete' },
        },
        preference: {
          create: {
            intent,
            intent_preferences: intentPreferences(intent, i),
            gender_preferences: genderPreferences(gender, i),
            age_min: 18 + Math.floor(rng() * 5),
            age_max: 45 + Math.floor(rng() * 16),
            distance_km: 50,
          },
        },
        location_cell: { create: { geohash: cellNear(center, placeRng) } },
        interests: { create: memberInterests.map((x) => ({ interest_id: x.interest_id })) },
        prompt_answers: {
          create: memberPrompts.map((p, order) => ({ prompt_id: p.prompt_id, answer_text: pick(rng, ANSWERS[p.prompt_text] ?? ['Ask me about it!']), display_order: order })),
        },
        media: { create: await photosFor(rng, i, gender, memberInterests) },
        consents: { create: [{ purpose: 'terms', notice_version: 'demo', granted: true }] },
      },
    });
    counts.created += 1;
  }

  console.log(
    `Demo members: ${counts.created} added, ${counts.moved} moved to your area, ${counts.newPhotos} given new photos` +
      (counts.skipped ? `, ${counts.skipped} number(s) skipped because a real account uses them` : '') +
      '.',
  );
  console.log('Sign in as one with phone +91 99999 000NN (OTP in the API console), or let them act: npm run demo -- likes <you>');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
