-- AlterEnum
ALTER TYPE "CreditType" ADD VALUE 'gift';
ALTER TYPE "CreditType" ADD VALUE 'spotlight';

-- CreateTable
CREATE TABLE "tbl_product_bonus" (
    "product_id" BIGINT NOT NULL,
    "credit_type" "CreditType" NOT NULL,
    "quantity" INTEGER NOT NULL,
    "valid_months" INTEGER NOT NULL,

    CONSTRAINT "tbl_product_bonus_pkey" PRIMARY KEY ("product_id","credit_type")
);

-- CreateTable
CREATE TABLE "tbl_profile_spotlight" (
    "spotlight_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "credit_id" BIGINT NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ends_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_profile_spotlight_pkey" PRIMARY KEY ("spotlight_id")
);

-- CreateTable
CREATE TABLE "tbl_profile_theme" (
    "user_id" BIGINT NOT NULL,
    "theme_key" VARCHAR(30) NOT NULL,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_profile_theme_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "tbl_gift_item" (
    "gift_id" BIGSERIAL NOT NULL,
    "name" VARCHAR(40) NOT NULL,
    "art" VARCHAR(16) NOT NULL,
    "tone" VARCHAR(20) NOT NULL,
    "cost" INTEGER NOT NULL,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "is_activated" BOOLEAN NOT NULL DEFAULT true,
    "created_by" BIGINT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_gift_item_pkey" PRIMARY KEY ("gift_id")
);

-- CreateTable
CREATE TABLE "tbl_gift_sent" (
    "sent_id" BIGSERIAL NOT NULL,
    "gift_id" BIGINT NOT NULL,
    "sender_user_id" BIGINT,
    "message_id" BIGINT,
    "cost" INTEGER NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_gift_sent_pkey" PRIMARY KEY ("sent_id")
);

-- CreateIndex
CREATE INDEX "tbl_profile_spotlight_ends_at_idx" ON "tbl_profile_spotlight"("ends_at");

-- CreateIndex
CREATE INDEX "tbl_profile_spotlight_user_id_ends_at_idx" ON "tbl_profile_spotlight"("user_id", "ends_at");

-- CreateIndex
CREATE INDEX "tbl_gift_item_is_activated_display_order_idx" ON "tbl_gift_item"("is_activated", "display_order");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_gift_sent_message_id_key" ON "tbl_gift_sent"("message_id");

-- CreateIndex
CREATE INDEX "tbl_gift_sent_gift_id_created_date_idx" ON "tbl_gift_sent"("gift_id", "created_date");

-- CreateIndex
CREATE INDEX "tbl_gift_sent_sender_user_id_created_date_idx" ON "tbl_gift_sent"("sender_user_id", "created_date");

-- CreateIndex
CREATE INDEX "tbl_gift_sent_created_date_idx" ON "tbl_gift_sent"("created_date");

-- AddForeignKey
ALTER TABLE "tbl_product_bonus" ADD CONSTRAINT "tbl_product_bonus_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "tbl_store_product"("product_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_profile_spotlight" ADD CONSTRAINT "tbl_profile_spotlight_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_profile_spotlight" ADD CONSTRAINT "tbl_profile_spotlight_credit_id_fkey" FOREIGN KEY ("credit_id") REFERENCES "tbl_user_credit"("credit_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_profile_theme" ADD CONSTRAINT "tbl_profile_theme_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_gift_sent" ADD CONSTRAINT "tbl_gift_sent_gift_id_fkey" FOREIGN KEY ("gift_id") REFERENCES "tbl_gift_item"("gift_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_gift_sent" ADD CONSTRAINT "tbl_gift_sent_sender_user_id_fkey" FOREIGN KEY ("sender_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_gift_sent" ADD CONSTRAINT "tbl_gift_sent_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "tbl_message"("message_id") ON DELETE SET NULL ON UPDATE CASCADE;
