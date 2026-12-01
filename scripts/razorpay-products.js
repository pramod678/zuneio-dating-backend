/**
 * Creates the Razorpay versions of the store catalogue (plans and packs) with INR prices.
 *
 *   node --env-file=.env scripts/razorpay-products.js            # the starter prices below
 *   node --env-file=.env scripts/razorpay-products.js prices.json  # {"zuneio.premium.monthly": 29900, ...} in paise
 *
 * Each active Google Play product (falling back to dev) gets a `razorpay` product with the same
 * ID, plan, period or pack size. Products that already exist are left alone; change prices in the
 * admin console (Plans → Change price), which is also where this can be done by hand.
 */
import { readFileSync } from 'node:fs';
import { prisma } from '../src/common/prisma.js';

const STARTER_PRICES = {
  'zuneio.premium.monthly': 29_900,
  'zuneio.premium.quarterly': 74_900,
  'zuneio.gold.monthly': 59_900,
  'zuneio.boost.1': 9_900,
  'zuneio.boost.5': 39_900,
  'zuneio.superlike.5': 19_900,
};

const prices = process.argv[2] ? JSON.parse(readFileSync(process.argv[2], 'utf8')) : STARTER_PRICES;

for (const [id, minor] of Object.entries(prices)) {
  if (!Number.isInteger(minor) || minor < 100) throw new Error(`${id}: price must be whole paise, at least 100 (₹1)`);
}

const source = async (platform) => prisma.tbl_store_product.findMany({ where: { platform, is_activated: true }, orderBy: { product_id: 'asc' } });
const products = (await source('google_play')).length ? await source('google_play') : await source('dev');

let created = 0;
for (const p of products) {
  const minor = prices[p.store_product_id];
  if (minor === undefined) {
    console.log(`skip  ${p.store_product_id}: no price given`);
    continue;
  }
  const exists = await prisma.tbl_store_product.findUnique({ where: { platform_store_product_id: { platform: 'razorpay', store_product_id: p.store_product_id } } });
  if (exists) {
    console.log(`keep  ${p.store_product_id}: already on Razorpay (₹${exists.price_minor / 100})`);
    continue;
  }
  await prisma.tbl_store_product.create({
    data: {
      platform: 'razorpay',
      kind: p.kind,
      store_product_id: p.store_product_id,
      plan_id: p.plan_id,
      billing_period: p.billing_period,
      credit_type: p.credit_type,
      credit_quantity: p.credit_quantity,
      credit_valid_months: p.credit_valid_months,
      price_minor: minor,
      currency: 'INR',
    },
  });
  created++;
  console.log(`add   ${p.store_product_id}: ₹${minor / 100}`);
}
console.log(`${created} Razorpay product(s) created.`);
await prisma.$disconnect();
