-- CreateEnum
CREATE TYPE "OfferKind" AS ENUM ('date', 'gift', 'other');

-- CreateTable
CREATE TABLE "tbl_partner_offer" (
    "offer_id" BIGSERIAL NOT NULL,
    "is_published" BOOLEAN NOT NULL DEFAULT false,
    "kind" "OfferKind" NOT NULL,
    "partner" TEXT NOT NULL,
    "icon" TEXT,
    "title" TEXT NOT NULL,
    "about" TEXT NOT NULL,
    "terms" TEXT,
    "city_id" BIGINT,
    "code" TEXT,
    "url" TEXT,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "ends_at" TIMESTAMP(3) NOT NULL,
    "plan_only" BOOLEAN NOT NULL DEFAULT false,
    "is_paid" BOOLEAN NOT NULL DEFAULT false,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "opened_count" INTEGER NOT NULL DEFAULT 0,
    "used_count" INTEGER NOT NULL DEFAULT 0,
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_partner_offer_pkey" PRIMARY KEY ("offer_id")
);

-- CreateIndex
CREATE INDEX "tbl_partner_offer_is_published_ends_at_idx" ON "tbl_partner_offer"("is_published", "ends_at");

-- CreateIndex
CREATE INDEX "tbl_partner_offer_city_id_idx" ON "tbl_partner_offer"("city_id");

-- AddForeignKey
ALTER TABLE "tbl_partner_offer" ADD CONSTRAINT "tbl_partner_offer_city_id_fkey" FOREIGN KEY ("city_id") REFERENCES "tbl_city_master"("city_id") ON DELETE RESTRICT ON UPDATE CASCADE;

