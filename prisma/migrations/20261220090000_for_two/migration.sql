-- AlterEnum
ALTER TYPE "ReportContentType" ADD VALUE 'shared';

-- CreateTable
CREATE TABLE "tbl_shared_event" (
    "event_id" BIGSERIAL NOT NULL,
    "conversation_id" BIGINT NOT NULL,
    "created_by" BIGINT NOT NULL,
    "details_enc" TEXT NOT NULL,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "reminder_sent_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_shared_event_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "tbl_shared_memory" (
    "memory_id" BIGSERIAL NOT NULL,
    "conversation_id" BIGINT NOT NULL,
    "message_id" BIGINT NOT NULL,
    "added_by" BIGINT NOT NULL,
    "caption_enc" TEXT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_shared_memory_pkey" PRIMARY KEY ("memory_id")
);

-- CreateTable
CREATE TABLE "tbl_shared_song" (
    "song_id" BIGSERIAL NOT NULL,
    "conversation_id" BIGINT NOT NULL,
    "added_by" BIGINT NOT NULL,
    "details_enc" TEXT NOT NULL,
    "song_key" TEXT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_shared_song_pkey" PRIMARY KEY ("song_id")
);

-- CreateTable
CREATE TABLE "tbl_pair_game" (
    "game_id" BIGSERIAL NOT NULL,
    "conversation_id" BIGINT NOT NULL,
    "game_key" TEXT NOT NULL,
    "question_keys" TEXT[],
    "started_by" BIGINT NOT NULL,
    "low_answers_enc" TEXT,
    "high_answers_enc" TEXT,
    "finished_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_pair_game_pkey" PRIMARY KEY ("game_id")
);

-- CreateTable
CREATE TABLE "tbl_pair_challenge" (
    "conversation_id" BIGINT NOT NULL,
    "week_start" DATE NOT NULL,
    "challenge_key" TEXT NOT NULL,
    "completed_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_pair_challenge_pkey" PRIMARY KEY ("conversation_id","week_start","challenge_key")
);

-- CreateIndex
CREATE INDEX "tbl_shared_event_conversation_id_starts_at_idx" ON "tbl_shared_event"("conversation_id", "starts_at");

-- CreateIndex
CREATE INDEX "tbl_shared_event_starts_at_idx" ON "tbl_shared_event"("starts_at");

-- CreateIndex
CREATE INDEX "tbl_shared_event_created_by_idx" ON "tbl_shared_event"("created_by");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_shared_memory_message_id_key" ON "tbl_shared_memory"("message_id");

-- CreateIndex
CREATE INDEX "tbl_shared_memory_conversation_id_memory_id_idx" ON "tbl_shared_memory"("conversation_id", "memory_id");

-- CreateIndex
CREATE INDEX "tbl_shared_memory_added_by_idx" ON "tbl_shared_memory"("added_by");

-- CreateIndex
CREATE INDEX "tbl_shared_song_conversation_id_song_id_idx" ON "tbl_shared_song"("conversation_id", "song_id");

-- CreateIndex
CREATE INDEX "tbl_shared_song_added_by_idx" ON "tbl_shared_song"("added_by");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_shared_song_conversation_id_song_key_key" ON "tbl_shared_song"("conversation_id", "song_key");

-- CreateIndex
CREATE INDEX "tbl_pair_game_conversation_id_game_id_idx" ON "tbl_pair_game"("conversation_id", "game_id");

-- CreateIndex
CREATE INDEX "tbl_pair_game_created_date_idx" ON "tbl_pair_game"("created_date");

-- CreateIndex
CREATE INDEX "tbl_pair_challenge_week_start_idx" ON "tbl_pair_challenge"("week_start");

-- AddForeignKey
ALTER TABLE "tbl_shared_event" ADD CONSTRAINT "tbl_shared_event_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "tbl_conversation"("conversation_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_shared_event" ADD CONSTRAINT "tbl_shared_event_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_shared_memory" ADD CONSTRAINT "tbl_shared_memory_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "tbl_conversation"("conversation_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_shared_memory" ADD CONSTRAINT "tbl_shared_memory_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "tbl_message"("message_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_shared_memory" ADD CONSTRAINT "tbl_shared_memory_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_shared_song" ADD CONSTRAINT "tbl_shared_song_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "tbl_conversation"("conversation_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_shared_song" ADD CONSTRAINT "tbl_shared_song_added_by_fkey" FOREIGN KEY ("added_by") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_pair_game" ADD CONSTRAINT "tbl_pair_game_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "tbl_conversation"("conversation_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_pair_challenge" ADD CONSTRAINT "tbl_pair_challenge_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "tbl_conversation"("conversation_id") ON DELETE CASCADE ON UPDATE CASCADE;

