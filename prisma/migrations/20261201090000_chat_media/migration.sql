-- CreateEnum
CREATE TYPE "MessageKind" AS ENUM ('text', 'photo', 'gif', 'voice');

-- CreateEnum
CREATE TYPE "AttachmentKind" AS ENUM ('photo', 'voice');

-- CreateEnum
CREATE TYPE "AttachmentStatus" AS ENUM ('pending_upload', 'ready', 'rejected');

-- AlterTable
ALTER TABLE "tbl_message" ADD COLUMN     "gif" JSONB,
ADD COLUMN     "kind" "MessageKind" NOT NULL DEFAULT 'text',
ADD COLUMN     "reply_to_id" BIGINT;

-- CreateTable
CREATE TABLE "tbl_message_attachment" (
    "attachment_id" BIGSERIAL NOT NULL,
    "conversation_id" BIGINT NOT NULL,
    "uploader_user_id" BIGINT NOT NULL,
    "message_id" BIGINT,
    "kind" "AttachmentKind" NOT NULL,
    "status" "AttachmentStatus" NOT NULL DEFAULT 'pending_upload',
    "quarantine_key" TEXT NOT NULL,
    "storage_key" TEXT,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "duration_ms" INTEGER,
    "waveform" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "safety_check" TEXT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_message_attachment_pkey" PRIMARY KEY ("attachment_id")
);

-- CreateTable
CREATE TABLE "tbl_message_reaction" (
    "message_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "emoji" TEXT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_message_reaction_pkey" PRIMARY KEY ("message_id","user_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tbl_message_attachment_message_id_key" ON "tbl_message_attachment"("message_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_message_attachment_quarantine_key_key" ON "tbl_message_attachment"("quarantine_key");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_message_attachment_storage_key_key" ON "tbl_message_attachment"("storage_key");

-- CreateIndex
CREATE INDEX "tbl_message_attachment_uploader_user_id_created_date_idx" ON "tbl_message_attachment"("uploader_user_id", "created_date");

-- AddForeignKey
ALTER TABLE "tbl_message" ADD CONSTRAINT "tbl_message_reply_to_id_fkey" FOREIGN KEY ("reply_to_id") REFERENCES "tbl_message"("message_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_message_attachment" ADD CONSTRAINT "tbl_message_attachment_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "tbl_conversation"("conversation_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_message_attachment" ADD CONSTRAINT "tbl_message_attachment_uploader_user_id_fkey" FOREIGN KEY ("uploader_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_message_attachment" ADD CONSTRAINT "tbl_message_attachment_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "tbl_message"("message_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_message_reaction" ADD CONSTRAINT "tbl_message_reaction_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "tbl_message"("message_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_message_reaction" ADD CONSTRAINT "tbl_message_reaction_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

