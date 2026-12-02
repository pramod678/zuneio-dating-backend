-- CreateEnum
CREATE TYPE "BillingPlatform" AS ENUM ('google_play', 'app_store', 'dev');

-- CreateEnum
CREATE TYPE "ProductKind" AS ENUM ('subscription', 'consumable');

-- CreateEnum
CREATE TYPE "CreditType" AS ENUM ('boost', 'super_like');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('active', 'grace_period', 'on_hold', 'expired', 'refunded', 'revoked');

-- CreateEnum
CREATE TYPE "TransactionStatus" AS ENUM ('completed', 'refunded', 'revoked');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('pending', 'approved', 'rejected', 'failed');

-- AlterTable
ALTER TABLE "tbl_user_like" ADD COLUMN     "paid_with_credit" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "tbl_user_visibility_setting" ADD COLUMN     "incognito_until" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "tbl_subscription_plan" (
    "plan_id" BIGSERIAL NOT NULL,
    "plan_key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "tier" INTEGER NOT NULL,
    "entitlements" JSONB NOT NULL,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "is_activated" BOOLEAN NOT NULL DEFAULT true,
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_subscription_plan_pkey" PRIMARY KEY ("plan_id")
);

-- CreateTable
CREATE TABLE "tbl_store_product" (
    "product_id" BIGSERIAL NOT NULL,
    "platform" "BillingPlatform" NOT NULL,
    "store_product_id" TEXT NOT NULL,
    "kind" "ProductKind" NOT NULL,
    "plan_id" BIGINT,
    "billing_period" TEXT,
    "credit_type" "CreditType",
    "credit_quantity" INTEGER,
    "credit_valid_months" INTEGER,
    "is_activated" BOOLEAN NOT NULL DEFAULT true,
    "created_by" BIGINT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_store_product_pkey" PRIMARY KEY ("product_id")
);

-- CreateTable
CREATE TABLE "tbl_user_subscription" (
    "subscription_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "plan_id" BIGINT NOT NULL,
    "product_id" BIGINT NOT NULL,
    "platform" "BillingPlatform" NOT NULL,
    "original_transaction_id" TEXT NOT NULL,
    "status" "SubscriptionStatus" NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "will_renew" BOOLEAN NOT NULL DEFAULT true,
    "grace_until" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "last_verified_at" TIMESTAMP(3) NOT NULL,
    "last_credit_grant_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_user_subscription_pkey" PRIMARY KEY ("subscription_id")
);

-- CreateTable
CREATE TABLE "tbl_payment_transaction" (
    "transaction_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT,
    "product_id" BIGINT NOT NULL,
    "subscription_id" BIGINT,
    "platform" "BillingPlatform" NOT NULL,
    "store_transaction_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "amount_micros" BIGINT,
    "currency" TEXT,
    "status" "TransactionStatus" NOT NULL DEFAULT 'completed',
    "purchased_at" TIMESTAMP(3) NOT NULL,
    "refunded_at" TIMESTAMP(3),
    "test_purchase" BOOLEAN NOT NULL DEFAULT false,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_payment_transaction_pkey" PRIMARY KEY ("transaction_id")
);

-- CreateTable
CREATE TABLE "tbl_user_credit" (
    "credit_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "credit_type" "CreditType" NOT NULL,
    "source" TEXT NOT NULL,
    "transaction_id" BIGINT,
    "quantity" INTEGER NOT NULL,
    "remaining" INTEGER NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_user_credit_pkey" PRIMARY KEY ("credit_id")
);

-- CreateTable
CREATE TABLE "tbl_user_boost" (
    "boost_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "credit_id" BIGINT NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ends_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_user_boost_pkey" PRIMARY KEY ("boost_id")
);

-- CreateTable
CREATE TABLE "tbl_refund_request" (
    "refund_id" BIGSERIAL NOT NULL,
    "transaction_id" BIGINT NOT NULL,
    "requested_by" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'pending',
    "decided_by" BIGINT,
    "decided_at" TIMESTAMP(3),
    "decision_note" TEXT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_refund_request_pkey" PRIMARY KEY ("refund_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tbl_subscription_plan_plan_key_key" ON "tbl_subscription_plan"("plan_key");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_store_product_platform_store_product_id_key" ON "tbl_store_product"("platform", "store_product_id");

-- CreateIndex
CREATE INDEX "tbl_user_subscription_user_id_status_idx" ON "tbl_user_subscription"("user_id", "status");

-- CreateIndex
CREATE INDEX "tbl_user_subscription_status_expires_at_idx" ON "tbl_user_subscription"("status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_subscription_platform_original_transaction_id_key" ON "tbl_user_subscription"("platform", "original_transaction_id");

-- CreateIndex
CREATE INDEX "tbl_payment_transaction_user_id_purchased_at_idx" ON "tbl_payment_transaction"("user_id", "purchased_at");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_payment_transaction_platform_store_transaction_id_key" ON "tbl_payment_transaction"("platform", "store_transaction_id");

-- CreateIndex
CREATE INDEX "tbl_user_credit_user_id_credit_type_expires_at_idx" ON "tbl_user_credit"("user_id", "credit_type", "expires_at");

-- CreateIndex
CREATE INDEX "tbl_user_boost_ends_at_idx" ON "tbl_user_boost"("ends_at");

-- CreateIndex
CREATE INDEX "tbl_user_boost_user_id_ends_at_idx" ON "tbl_user_boost"("user_id", "ends_at");

-- CreateIndex
CREATE INDEX "tbl_refund_request_status_created_date_idx" ON "tbl_refund_request"("status", "created_date");

-- AddForeignKey
ALTER TABLE "tbl_store_product" ADD CONSTRAINT "tbl_store_product_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "tbl_subscription_plan"("plan_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_subscription" ADD CONSTRAINT "tbl_user_subscription_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_subscription" ADD CONSTRAINT "tbl_user_subscription_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "tbl_subscription_plan"("plan_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_subscription" ADD CONSTRAINT "tbl_user_subscription_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "tbl_store_product"("product_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_payment_transaction" ADD CONSTRAINT "tbl_payment_transaction_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_payment_transaction" ADD CONSTRAINT "tbl_payment_transaction_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "tbl_store_product"("product_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_payment_transaction" ADD CONSTRAINT "tbl_payment_transaction_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "tbl_user_subscription"("subscription_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_credit" ADD CONSTRAINT "tbl_user_credit_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_credit" ADD CONSTRAINT "tbl_user_credit_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "tbl_payment_transaction"("transaction_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_boost" ADD CONSTRAINT "tbl_user_boost_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_boost" ADD CONSTRAINT "tbl_user_boost_credit_id_fkey" FOREIGN KEY ("credit_id") REFERENCES "tbl_user_credit"("credit_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_refund_request" ADD CONSTRAINT "tbl_refund_request_transaction_id_fkey" FOREIGN KEY ("transaction_id") REFERENCES "tbl_payment_transaction"("transaction_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_refund_request" ADD CONSTRAINT "tbl_refund_request_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "tbl_admin_user"("admin_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_refund_request" ADD CONSTRAINT "tbl_refund_request_decided_by_fkey" FOREIGN KEY ("decided_by") REFERENCES "tbl_admin_user"("admin_id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Plan configuration goes to administrators (seed keeps role bundles in sync).
INSERT INTO "tbl_admin_role_permission" ("role_id", "permission_key")
SELECT "role_id", 'billing.manage' FROM "tbl_admin_role_permission" WHERE "permission_key" = 'config.manage'
ON CONFLICT ("role_id", "permission_key") DO NOTHING;
