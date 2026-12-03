/**
 * Reference data seed (idempotent): roles, permissions, first super administrator,
 * interest catalogue, prompts, icebreakers, report reasons, profile option lists and help articles. Contains no
 * member data. Existing values are never overwritten, so admin edits in Master data survive re-seeding.
 */
import { PrismaClient } from '@prisma/client';
import { ROLES } from '../src/modules/admin/permissions.js';
import { hashPassword } from '../src/modules/admin/password.js';
import { HELP_ARTICLES } from './help-articles.js';
import { LOOKUP_SEED } from '../src/modules/masters/masters.registry.js';
import { PLANS, PRODUCTS } from './billing-catalogue.js';

const prisma = new PrismaClient();

// [name, icon] – icons are keys from src/modules/masters/icons.json.
const INTERESTS = {
  Outdoors: [['Hiking', 'hiking'], ['Cycling', 'directions_bike'], ['Camping', 'forest'], ['Running', 'directions_run'], ['Trekking', 'terrain'], ['Beach days', 'beach_access']],
  Creative: [['Photography', 'photo_camera'], ['Painting', 'palette'], ['Writing', 'edit_note'], ['Music', 'music_note'], ['Dancing', 'nightlife'], ['Design', 'design_services']],
  Food: [['Cooking', 'soup_kitchen'], ['Baking', 'bakery_dining'], ['Street food', 'ramen_dining'], ['Coffee', 'local_cafe'], ['Vegetarian food', 'eco'], ['Trying new restaurants', 'restaurant_menu']],
  Culture: [['Books', 'menu_book'], ['Movies', 'movie'], ['Theatre', 'theater_comedy'], ['Museums', 'museum'], ['Podcasts', 'podcasts'], ['Stand-up comedy', 'mic']],
  Sports: [['Cricket', 'sports_cricket'], ['Football', 'sports_soccer'], ['Badminton', 'sports_tennis'], ['Yoga', 'self_improvement'], ['Gym', 'fitness_center'], ['Swimming', 'pool']],
  Lifestyle: [['Travel', 'flight'], ['Gaming', 'sports_esports'], ['Pets', 'pets'], ['Volunteering', 'volunteer_activism'], ['Gardening', 'yard'], ['Meditation', 'spa']],
};

const PROMPTS = [
  ['A perfect Sunday is…', 'lifestyle'],
  ['I get way too excited about…', 'personality'],
  ['The way to win me over is…', 'dating'],
  ['My simple pleasures are…', 'lifestyle'],
  ['I’m looking for someone who…', 'dating'],
  ['Two truths and a lie…', 'fun'],
  ['A friend would describe me as…', 'personality'],
  ['The best trip I have taken…', 'travel'],
];

// Priority: 0 immediate escalation, 1 within 4h, 2 within 24h (SRS §3.5).
const REPORT_REASONS = [
  ['underage', 'May be under 18', 'child_safety', 0, 'child_care'],
  ['child_safety', 'Child safety concern', 'child_safety', 0, 'child_care'],
  ['threat_of_harm', 'Threats or risk of harm', 'harassment', 1, 'warning_amber'],
  ['harassment', 'Harassment or bullying', 'harassment', 1, 'front_hand'],
  ['non_consensual_imagery', 'Sharing intimate images without consent', 'harassment', 1, 'no_photography'],
  ['hate_speech', 'Hate speech', 'harassment', 1, 'sentiment_very_dissatisfied'],
  ['scam', 'Scam or asking for money', 'scam', 2, 'money_off'],
  ['fake_profile', 'Fake profile or catfishing', 'scam', 2, 'person_off'],
  ['impersonation', 'Pretending to be someone else', 'scam', 2, 'no_accounts'],
  ['spam', 'Spam or advertising', 'scam', 2, 'campaign'],
  ['inappropriate_photo', 'Inappropriate photo', 'content', 2, 'image_not_supported'],
  ['offensive_profile', 'Offensive profile content', 'content', 2, 'report'],
  ['other', 'Something else', 'content', 2, 'help_outline'],
];

// Conversation starters (FR-MSG-08). {interest} = a shared interest, {prompt} = one of their prompts.
const ICEBREAKERS = [
  'You both like {interest}. What got you into it?',
  'I saw “{prompt}” on your profile. I have to hear more!',
  'What is the best {interest} spot you know around here?',
  'If we planned a day around {interest}, where would we start?',
  'What is something you are looking forward to this month?',
  'Coffee, chai or something else entirely?',
  'What is the most spontaneous thing you have done lately?',
];

async function main() {
  // Built-in roles follow code, except ones staff changed in the console (updated_by set): those are
  // left as they are ("Reset to default" in the console hands them back). super_admin always gets everything.
  for (const [roleKey, def] of Object.entries(ROLES)) {
    const existing = await prisma.tbl_admin_role.findUnique({ where: { role_key: roleKey } });
    if (existing?.updated_by && roleKey !== 'super_admin') {
      console.log(`Role ${roleKey} was customised in the console; leaving its permissions unchanged`);
      continue;
    }
    const role = await prisma.tbl_admin_role.upsert({
      where: { role_key: roleKey },
      create: { role_key: roleKey, name: def.name },
      update: { name: def.name, is_activated: true },
    });
    await prisma.tbl_admin_role_permission.deleteMany({ where: { role_id: role.role_id, permission_key: { notIn: def.permissions } } });
    for (const permission_key of def.permissions) {
      await prisma.tbl_admin_role_permission.upsert({
        where: { role_id_permission_key: { role_id: role.role_id, permission_key } },
        create: { role_id: role.role_id, permission_key },
        update: {},
      });
    }
  }

  const email = process.env.SEED_SUPERADMIN_EMAIL?.toLowerCase();
  const password = process.env.SEED_SUPERADMIN_PASSWORD;
  if (email && password) {
    if (password.length < 12) throw new Error('SEED_SUPERADMIN_PASSWORD must be at least 12 characters');
    const role = await prisma.tbl_admin_role.findUnique({ where: { role_key: 'super_admin' } });
    const existing = await prisma.tbl_admin_user.findUnique({ where: { email } });
    if (!existing) {
      await prisma.tbl_admin_user.create({
        data: { email, full_name: 'Super Administrator', password_hash: await hashPassword(password), role_id: role.role_id },
      });
      console.log(`Created super administrator ${email} (MFA enrolment required at first sign-in)`);
    }
  }

  // Default icons go only on values no admin has edited (updated_by is null), so console choices survive.
  let order = 0;
  for (const [category, items] of Object.entries(INTERESTS)) {
    for (const [name, icon] of items) {
      await prisma.tbl_interest_master.upsert({ where: { name }, create: { name, category, icon, display_order: order }, update: {} });
      await prisma.tbl_interest_master.updateMany({ where: { name, icon: null, updated_by: null }, data: { icon } });
      order += 1;
    }
  }
  for (const [i, [prompt_text, category]] of PROMPTS.entries()) {
    await prisma.tbl_prompt_master.upsert({ where: { prompt_text }, create: { prompt_text, category, display_order: i }, update: {} });
  }
  for (const [i, template] of ICEBREAKERS.entries()) {
    await prisma.tbl_icebreaker_master.upsert({ where: { template }, create: { template, display_order: i }, update: {} });
  }
  for (const [i, [reason_code, label, case_type, priority, icon]] of REPORT_REASONS.entries()) {
    await prisma.tbl_report_reason_master.upsert({
      where: { reason_code },
      create: { reason_code, label, case_type, priority, icon, display_order: i },
      update: {},
    });
    await prisma.tbl_report_reason_master.updateMany({ where: { reason_code, icon: null, updated_by: null }, data: { icon } });
  }
  for (const [lookup_type, values] of Object.entries(LOOKUP_SEED)) {
    for (const [i, [code, label, icon = null]] of values.entries()) {
      await prisma.tbl_lookup_master.upsert({
        where: { lookup_type_code: { lookup_type, code } },
        create: { lookup_type, code, label, icon, display_order: i },
        update: {},
      });
      if (icon) await prisma.tbl_lookup_master.updateMany({ where: { lookup_type, code, icon: null, updated_by: null }, data: { icon } });
    }
  }
  for (const [i, [category, title, body]] of HELP_ARTICLES.entries()) {
    await prisma.tbl_help_article.upsert({ where: { title }, create: { title, category, body, display_order: i }, update: {} });
  }

  // Plans and store products (FR-MON-01). Existing rows are left as administrators set them.
  for (const [i, p] of PLANS.entries()) {
    await prisma.tbl_subscription_plan.upsert({ where: { plan_key: p.key }, create: { plan_key: p.key, name: p.name, description: p.description, tier: p.tier, entitlements: p.entitlements, display_order: i }, update: {} });
  }
  const planIds = Object.fromEntries((await prisma.tbl_subscription_plan.findMany()).map((p) => [p.plan_key, p.plan_id]));
  for (const { plan, ...x } of PRODUCTS) {
    await prisma.tbl_store_product.upsert({
      where: { platform_store_product_id: { platform: x.platform, store_product_id: x.store_product_id } },
      create: { ...x, plan_id: plan ? planIds[plan] : null },
      update: {},
    });
  }
  console.log('Reference data seeded');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
