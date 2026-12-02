-- Razorpay checkout: plans and packs priced in the admin console (amount in the currency's smallest unit).
-- Idempotent because some development databases received these changes through `prisma db push`.
ALTER TYPE "BillingPlatform" ADD VALUE IF NOT EXISTS 'razorpay';
ALTER TABLE "tbl_store_product" ADD COLUMN IF NOT EXISTS "currency" VARCHAR(3);
ALTER TABLE "tbl_store_product" ADD COLUMN IF NOT EXISTS "price_minor" INTEGER;
