-- CreateEnum
CREATE TYPE "StoryStatus" AS ENUM ('pending_upload', 'live');

-- CreateEnum
CREATE TYPE "ChatVideoStatus" AS ENUM ('pending_upload', 'ready', 'rejected');

-- AlterEnum
ALTER TYPE "ReportContentType" ADD VALUE 'story';

-- CreateTable
CREATE TABLE "tbl_story" (
    "story_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "status" "StoryStatus" NOT NULL DEFAULT 'pending_upload',
    "quarantine_key" TEXT NOT NULL,
    "storage_key" TEXT,
    "caption_enc" TEXT,
    "width" INTEGER,
    "height" INTEGER,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),

    CONSTRAINT "tbl_story_pkey" PRIMARY KEY ("story_id")
);

-- CreateTable
CREATE TABLE "tbl_story_view" (
    "story_id" BIGINT NOT NULL,
    "viewer_user_id" BIGINT NOT NULL,
    "viewed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_story_view_pkey" PRIMARY KEY ("story_id","viewer_user_id")
);

-- CreateTable
CREATE TABLE "tbl_chat_video" (
    "video_id" BIGSERIAL NOT NULL,
    "conversation_id" BIGINT NOT NULL,
    "uploader_user_id" BIGINT NOT NULL,
    "message_id" BIGINT,
    "status" "ChatVideoStatus" NOT NULL DEFAULT 'pending_upload',
    "quarantine_key" TEXT NOT NULL,
    "storage_key" TEXT,
    "size_bytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "duration_ms" INTEGER NOT NULL,
    "mirrored" BOOLEAN NOT NULL DEFAULT false,
    "safety_check" VARCHAR(40),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_chat_video_pkey" PRIMARY KEY ("video_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tbl_story_quarantine_key_key" ON "tbl_story"("quarantine_key");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_story_storage_key_key" ON "tbl_story"("storage_key");

-- CreateIndex
CREATE INDEX "tbl_story_user_id_expires_at_idx" ON "tbl_story"("user_id", "expires_at");

-- CreateIndex
CREATE INDEX "tbl_story_expires_at_idx" ON "tbl_story"("expires_at");

-- CreateIndex
CREATE INDEX "tbl_story_created_date_idx" ON "tbl_story"("created_date");

-- CreateIndex
CREATE INDEX "tbl_story_view_viewer_user_id_idx" ON "tbl_story_view"("viewer_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_chat_video_message_id_key" ON "tbl_chat_video"("message_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_chat_video_quarantine_key_key" ON "tbl_chat_video"("quarantine_key");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_chat_video_storage_key_key" ON "tbl_chat_video"("storage_key");

-- CreateIndex
CREATE INDEX "tbl_chat_video_conversation_id_idx" ON "tbl_chat_video"("conversation_id");

-- CreateIndex
CREATE INDEX "tbl_chat_video_uploader_user_id_created_date_idx" ON "tbl_chat_video"("uploader_user_id", "created_date");

-- CreateIndex
CREATE INDEX "tbl_chat_video_status_created_date_idx" ON "tbl_chat_video"("status", "created_date");

-- AddForeignKey
ALTER TABLE "tbl_story" ADD CONSTRAINT "tbl_story_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_story_view" ADD CONSTRAINT "tbl_story_view_story_id_fkey" FOREIGN KEY ("story_id") REFERENCES "tbl_story"("story_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_story_view" ADD CONSTRAINT "tbl_story_view_viewer_user_id_fkey" FOREIGN KEY ("viewer_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_chat_video" ADD CONSTRAINT "tbl_chat_video_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "tbl_conversation"("conversation_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_chat_video" ADD CONSTRAINT "tbl_chat_video_uploader_user_id_fkey" FOREIGN KEY ("uploader_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_chat_video" ADD CONSTRAINT "tbl_chat_video_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "tbl_message"("message_id") ON DELETE SET NULL ON UPDATE CASCADE;

