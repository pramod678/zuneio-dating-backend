-- CreateEnum
CREATE TYPE "CallMedia" AS ENUM ('audio', 'video');

-- CreateEnum
CREATE TYPE "CallStatus" AS ENUM ('ringing', 'active', 'ended', 'declined', 'missed', 'cancelled');

-- AlterEnum
ALTER TYPE "ReportContentType" ADD VALUE 'call';

-- AlterTable
ALTER TABLE "tbl_message" ADD COLUMN     "call_id" BIGINT;

-- CreateTable
CREATE TABLE "tbl_call" (
    "call_id" BIGSERIAL NOT NULL,
    "conversation_id" BIGINT NOT NULL,
    "caller_user_id" BIGINT NOT NULL,
    "callee_user_id" BIGINT NOT NULL,
    "media" "CallMedia" NOT NULL,
    "status" "CallStatus" NOT NULL DEFAULT 'ringing',
    "caller_session_id" BIGINT NOT NULL,
    "callee_session_id" BIGINT,
    "caller_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "callee_seen_at" TIMESTAMP(3),
    "answered_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "ended_by" BIGINT,
    "end_reason" TEXT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_call_pkey" PRIMARY KEY ("call_id")
);

-- CreateIndex
CREATE INDEX "tbl_call_caller_user_id_status_idx" ON "tbl_call"("caller_user_id", "status");

-- CreateIndex
CREATE INDEX "tbl_call_callee_user_id_status_idx" ON "tbl_call"("callee_user_id", "status");

-- CreateIndex
CREATE INDEX "tbl_call_conversation_id_call_id_idx" ON "tbl_call"("conversation_id", "call_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_message_call_id_key" ON "tbl_message"("call_id");

-- AddForeignKey
ALTER TABLE "tbl_message" ADD CONSTRAINT "tbl_message_call_id_fkey" FOREIGN KEY ("call_id") REFERENCES "tbl_call"("call_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_call" ADD CONSTRAINT "tbl_call_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "tbl_conversation"("conversation_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_call" ADD CONSTRAINT "tbl_call_caller_user_id_fkey" FOREIGN KEY ("caller_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_call" ADD CONSTRAINT "tbl_call_callee_user_id_fkey" FOREIGN KEY ("callee_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

