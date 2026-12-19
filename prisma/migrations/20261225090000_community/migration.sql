-- CreateEnum
CREATE TYPE "ClubContentStatus" AS ENUM ('pending_upload', 'live', 'removed');

-- CreateEnum
CREATE TYPE "EventStatus" AS ENUM ('suggested', 'draft', 'live', 'cancelled', 'declined');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ReportContentType" ADD VALUE 'post';
ALTER TYPE "ReportContentType" ADD VALUE 'comment';

-- CreateTable
CREATE TABLE "tbl_club" (
    "club_id" BIGSERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "about" TEXT NOT NULL,
    "rules" TEXT,
    "icon" TEXT,
    "interest_id" BIGINT,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "is_activated" BOOLEAN NOT NULL DEFAULT false,
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_club_pkey" PRIMARY KEY ("club_id")
);

-- CreateTable
CREATE TABLE "tbl_club_member" (
    "club_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "muted" BOOLEAN NOT NULL DEFAULT false,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "joined_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_club_member_pkey" PRIMARY KEY ("club_id","user_id")
);

-- CreateTable
CREATE TABLE "tbl_club_post" (
    "post_id" BIGSERIAL NOT NULL,
    "club_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "status" "ClubContentStatus" NOT NULL DEFAULT 'live',
    "body" TEXT NOT NULL,
    "quarantine_key" TEXT,
    "storage_key" TEXT,
    "width" INTEGER,
    "height" INTEGER,
    "client_id" VARCHAR(64),
    "removed_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_club_post_pkey" PRIMARY KEY ("post_id")
);

-- CreateTable
CREATE TABLE "tbl_club_post_like" (
    "post_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_club_post_like_pkey" PRIMARY KEY ("post_id","user_id")
);

-- CreateTable
CREATE TABLE "tbl_club_comment" (
    "comment_id" BIGSERIAL NOT NULL,
    "post_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "status" "ClubContentStatus" NOT NULL DEFAULT 'live',
    "body" TEXT NOT NULL,
    "client_id" VARCHAR(64),
    "removed_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_club_comment_pkey" PRIMARY KEY ("comment_id")
);

-- CreateTable
CREATE TABLE "tbl_event" (
    "event_id" BIGSERIAL NOT NULL,
    "status" "EventStatus" NOT NULL DEFAULT 'draft',
    "title" TEXT NOT NULL,
    "about" TEXT NOT NULL,
    "city_id" BIGINT NOT NULL,
    "place" TEXT NOT NULL,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "ends_at" TIMESTAMP(3),
    "club_id" BIGINT,
    "capacity" INTEGER,
    "organiser" TEXT,
    "ticket_url" TEXT,
    "price_text" TEXT,
    "featured_from" TIMESTAMP(3),
    "featured_until" TIMESTAMP(3),
    "is_sponsored" BOOLEAN NOT NULL DEFAULT false,
    "suggested_by" BIGINT,
    "review_note" TEXT,
    "published_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_event_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "tbl_event_guest" (
    "event_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "reminded_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_event_guest_pkey" PRIMARY KEY ("event_id","user_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tbl_club_name_key" ON "tbl_club"("name");

-- CreateIndex
CREATE INDEX "tbl_club_is_activated_display_order_idx" ON "tbl_club"("is_activated", "display_order");

-- CreateIndex
CREATE INDEX "tbl_club_interest_id_idx" ON "tbl_club"("interest_id");

-- CreateIndex
CREATE INDEX "tbl_club_member_user_id_idx" ON "tbl_club_member"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_club_post_quarantine_key_key" ON "tbl_club_post"("quarantine_key");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_club_post_storage_key_key" ON "tbl_club_post"("storage_key");

-- CreateIndex
CREATE INDEX "tbl_club_post_club_id_status_post_id_idx" ON "tbl_club_post"("club_id", "status", "post_id");

-- CreateIndex
CREATE INDEX "tbl_club_post_status_created_date_idx" ON "tbl_club_post"("status", "created_date");

-- CreateIndex
CREATE INDEX "tbl_club_post_user_id_created_date_idx" ON "tbl_club_post"("user_id", "created_date");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_club_post_user_id_client_id_key" ON "tbl_club_post"("user_id", "client_id");

-- CreateIndex
CREATE INDEX "tbl_club_post_like_user_id_idx" ON "tbl_club_post_like"("user_id");

-- CreateIndex
CREATE INDEX "tbl_club_comment_post_id_status_comment_id_idx" ON "tbl_club_comment"("post_id", "status", "comment_id");

-- CreateIndex
CREATE INDEX "tbl_club_comment_status_created_date_idx" ON "tbl_club_comment"("status", "created_date");

-- CreateIndex
CREATE INDEX "tbl_club_comment_user_id_created_date_idx" ON "tbl_club_comment"("user_id", "created_date");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_club_comment_user_id_client_id_key" ON "tbl_club_comment"("user_id", "client_id");

-- CreateIndex
CREATE INDEX "tbl_event_status_starts_at_idx" ON "tbl_event"("status", "starts_at");

-- CreateIndex
CREATE INDEX "tbl_event_city_id_status_starts_at_idx" ON "tbl_event"("city_id", "status", "starts_at");

-- CreateIndex
CREATE INDEX "tbl_event_club_id_idx" ON "tbl_event"("club_id");

-- CreateIndex
CREATE INDEX "tbl_event_suggested_by_created_date_idx" ON "tbl_event"("suggested_by", "created_date");

-- CreateIndex
CREATE INDEX "tbl_event_guest_user_id_idx" ON "tbl_event_guest"("user_id");

-- AddForeignKey
ALTER TABLE "tbl_club" ADD CONSTRAINT "tbl_club_interest_id_fkey" FOREIGN KEY ("interest_id") REFERENCES "tbl_interest_master"("interest_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_club_member" ADD CONSTRAINT "tbl_club_member_club_id_fkey" FOREIGN KEY ("club_id") REFERENCES "tbl_club"("club_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_club_member" ADD CONSTRAINT "tbl_club_member_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_club_post" ADD CONSTRAINT "tbl_club_post_club_id_fkey" FOREIGN KEY ("club_id") REFERENCES "tbl_club"("club_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_club_post" ADD CONSTRAINT "tbl_club_post_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_club_post_like" ADD CONSTRAINT "tbl_club_post_like_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "tbl_club_post"("post_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_club_post_like" ADD CONSTRAINT "tbl_club_post_like_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_club_comment" ADD CONSTRAINT "tbl_club_comment_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "tbl_club_post"("post_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_club_comment" ADD CONSTRAINT "tbl_club_comment_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_event" ADD CONSTRAINT "tbl_event_city_id_fkey" FOREIGN KEY ("city_id") REFERENCES "tbl_city_master"("city_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_event" ADD CONSTRAINT "tbl_event_club_id_fkey" FOREIGN KEY ("club_id") REFERENCES "tbl_club"("club_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_event" ADD CONSTRAINT "tbl_event_suggested_by_fkey" FOREIGN KEY ("suggested_by") REFERENCES "tbl_user_master"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_event_guest" ADD CONSTRAINT "tbl_event_guest_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "tbl_event"("event_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_event_guest" ADD CONSTRAINT "tbl_event_guest_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

