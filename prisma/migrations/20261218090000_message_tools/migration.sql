-- CreateEnum
CREATE TYPE "ScheduledMessageStatus" AS ENUM ('waiting', 'sending', 'sent', 'failed');

-- CreateEnum
CREATE TYPE "BoostScheduleStatus" AS ENUM ('waiting', 'starting', 'started', 'skipped');

-- CreateTable
CREATE TABLE "tbl_scheduled_message" (
    "scheduled_id" BIGSERIAL NOT NULL,
    "conversation_id" BIGINT NOT NULL,
    "sender_user_id" BIGINT NOT NULL,
    "body_enc" TEXT NOT NULL,
    "send_at" TIMESTAMP(3) NOT NULL,
    "status" "ScheduledMessageStatus" NOT NULL DEFAULT 'waiting',
    "fail_reason" TEXT,
    "claimed_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_scheduled_message_pkey" PRIMARY KEY ("scheduled_id")
);

-- CreateTable
CREATE TABLE "tbl_message_filter" (
    "user_id" BIGINT NOT NULL,
    "rules_enc" TEXT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_message_filter_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "tbl_match_collection" (
    "collection_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "name_enc" TEXT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_match_collection_pkey" PRIMARY KEY ("collection_id")
);

-- CreateTable
CREATE TABLE "tbl_match_collection_item" (
    "collection_id" BIGINT NOT NULL,
    "match_id" BIGINT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_match_collection_item_pkey" PRIMARY KEY ("collection_id","match_id")
);

-- CreateTable
CREATE TABLE "tbl_boost_schedule" (
    "schedule_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "start_at" TIMESTAMP(3) NOT NULL,
    "status" "BoostScheduleStatus" NOT NULL DEFAULT 'waiting',
    "skip_reason" TEXT,
    "boost_id" BIGINT,
    "claimed_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_boost_schedule_pkey" PRIMARY KEY ("schedule_id")
);

-- CreateIndex
CREATE INDEX "tbl_scheduled_message_status_send_at_idx" ON "tbl_scheduled_message"("status", "send_at");

-- CreateIndex
CREATE INDEX "tbl_scheduled_message_sender_user_id_conversation_id_idx" ON "tbl_scheduled_message"("sender_user_id", "conversation_id");

-- CreateIndex
CREATE INDEX "tbl_scheduled_message_conversation_id_idx" ON "tbl_scheduled_message"("conversation_id");

-- CreateIndex
CREATE INDEX "tbl_match_collection_user_id_idx" ON "tbl_match_collection"("user_id");

-- CreateIndex
CREATE INDEX "tbl_match_collection_item_match_id_idx" ON "tbl_match_collection_item"("match_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_boost_schedule_boost_id_key" ON "tbl_boost_schedule"("boost_id");

-- CreateIndex
CREATE INDEX "tbl_boost_schedule_status_start_at_idx" ON "tbl_boost_schedule"("status", "start_at");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_boost_schedule_user_id_start_at_key" ON "tbl_boost_schedule"("user_id", "start_at");

-- AddForeignKey
ALTER TABLE "tbl_scheduled_message" ADD CONSTRAINT "tbl_scheduled_message_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "tbl_conversation"("conversation_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_scheduled_message" ADD CONSTRAINT "tbl_scheduled_message_sender_user_id_fkey" FOREIGN KEY ("sender_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_message_filter" ADD CONSTRAINT "tbl_message_filter_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_match_collection" ADD CONSTRAINT "tbl_match_collection_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_match_collection_item" ADD CONSTRAINT "tbl_match_collection_item_collection_id_fkey" FOREIGN KEY ("collection_id") REFERENCES "tbl_match_collection"("collection_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_match_collection_item" ADD CONSTRAINT "tbl_match_collection_item_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "tbl_match_master"("match_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_boost_schedule" ADD CONSTRAINT "tbl_boost_schedule_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_boost_schedule" ADD CONSTRAINT "tbl_boost_schedule_boost_id_fkey" FOREIGN KEY ("boost_id") REFERENCES "tbl_user_boost"("boost_id") ON DELETE SET NULL ON UPDATE CASCADE;

