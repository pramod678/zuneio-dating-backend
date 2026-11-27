-- CreateEnum
CREATE TYPE "AppealStatus" AS ENUM ('pending', 'upheld', 'overturned');

-- AlterTable
ALTER TABLE "tbl_user_preference" ADD COLUMN     "read_receipts_enabled" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "tbl_conversation" ADD COLUMN     "last_message_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "tbl_user_report" ADD COLUMN     "evidence_enc" TEXT;

-- AlterTable
ALTER TABLE "tbl_admin_user" ADD COLUMN     "must_change_password" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "password_changed_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "tbl_message" (
    "message_id" BIGSERIAL NOT NULL,
    "conversation_id" BIGINT NOT NULL,
    "sender_user_id" BIGINT NOT NULL,
    "body_enc" TEXT NOT NULL,
    "client_message_id" TEXT,
    "safety_flags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "delivered_at" TIMESTAMP(3),
    "read_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "tbl_message_pkey" PRIMARY KEY ("message_id")
);

-- CreateTable
CREATE TABLE "tbl_icebreaker_master" (
    "icebreaker_id" BIGSERIAL NOT NULL,
    "template" TEXT NOT NULL,
    "needs_interest" BOOLEAN NOT NULL DEFAULT false,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_activated" BOOLEAN NOT NULL DEFAULT true,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "tbl_icebreaker_master_pkey" PRIMARY KEY ("icebreaker_id")
);

-- CreateTable
CREATE TABLE "tbl_moderation_appeal" (
    "appeal_id" BIGSERIAL NOT NULL,
    "reference_code" TEXT NOT NULL,
    "action_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "statement" TEXT NOT NULL,
    "status" "AppealStatus" NOT NULL DEFAULT 'pending',
    "due_at" TIMESTAMP(3) NOT NULL,
    "decided_by" BIGINT,
    "decided_at" TIMESTAMP(3),
    "decision_notes" TEXT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_moderation_appeal_pkey" PRIMARY KEY ("appeal_id")
);

-- CreateTable
CREATE TABLE "tbl_notification_preference" (
    "user_id" BIGINT NOT NULL,
    "matches" BOOLEAN NOT NULL DEFAULT true,
    "messages" BOOLEAN NOT NULL DEFAULT true,
    "likes" BOOLEAN NOT NULL DEFAULT true,
    "quiet_hours_enabled" BOOLEAN NOT NULL DEFAULT false,
    "quiet_start_minute" INTEGER NOT NULL DEFAULT 1320,
    "quiet_end_minute" INTEGER NOT NULL DEFAULT 420,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_notification_preference_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "tbl_admin_role_change_request" (
    "request_id" BIGSERIAL NOT NULL,
    "admin_id" BIGINT NOT NULL,
    "from_role_id" BIGINT NOT NULL,
    "to_role_id" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'pending_approval',
    "requested_by" BIGINT NOT NULL,
    "decided_by" BIGINT,
    "decided_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_admin_role_change_request_pkey" PRIMARY KEY ("request_id")
);

-- CreateIndex
CREATE INDEX "tbl_message_conversation_id_message_id_idx" ON "tbl_message"("conversation_id", "message_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_message_sender_user_id_client_message_id_key" ON "tbl_message"("sender_user_id", "client_message_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_icebreaker_master_template_key" ON "tbl_icebreaker_master"("template");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_moderation_appeal_reference_code_key" ON "tbl_moderation_appeal"("reference_code");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_moderation_appeal_action_id_key" ON "tbl_moderation_appeal"("action_id");

-- CreateIndex
CREATE INDEX "tbl_moderation_appeal_status_due_at_idx" ON "tbl_moderation_appeal"("status", "due_at");

-- CreateIndex
CREATE INDEX "tbl_moderation_appeal_user_id_idx" ON "tbl_moderation_appeal"("user_id");

-- CreateIndex
CREATE INDEX "tbl_admin_role_change_request_status_created_date_idx" ON "tbl_admin_role_change_request"("status", "created_date");

-- AddForeignKey
ALTER TABLE "tbl_message" ADD CONSTRAINT "tbl_message_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "tbl_conversation"("conversation_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_message" ADD CONSTRAINT "tbl_message_sender_user_id_fkey" FOREIGN KEY ("sender_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_moderation_appeal" ADD CONSTRAINT "tbl_moderation_appeal_action_id_fkey" FOREIGN KEY ("action_id") REFERENCES "tbl_enforcement_action"("action_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_moderation_appeal" ADD CONSTRAINT "tbl_moderation_appeal_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_moderation_appeal" ADD CONSTRAINT "tbl_moderation_appeal_decided_by_fkey" FOREIGN KEY ("decided_by") REFERENCES "tbl_admin_user"("admin_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_notification_preference" ADD CONSTRAINT "tbl_notification_preference_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_admin_role_change_request" ADD CONSTRAINT "tbl_admin_role_change_request_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "tbl_admin_user"("admin_id") ON DELETE CASCADE ON UPDATE CASCADE;

