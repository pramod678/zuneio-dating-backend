-- Existing conversations sort by their match time until they get a message.
UPDATE "tbl_conversation" SET "last_message_at" = "created_date" WHERE "last_message_at" IS NULL;

-- AlterTable
ALTER TABLE "tbl_conversation" ALTER COLUMN "last_message_at" SET NOT NULL,
ALTER COLUMN "last_message_at" SET DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "tbl_icebreaker_master" DROP COLUMN "needs_interest";

-- AlterTable
ALTER TABLE "tbl_moderation_case" ADD COLUMN     "origin" TEXT NOT NULL DEFAULT 'member_report',
ADD COLUMN     "signals" JSONB;

