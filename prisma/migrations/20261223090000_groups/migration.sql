-- CreateEnum
CREATE TYPE "GroupKind" AS ENUM ('circle', 'double_date');

-- CreateEnum
CREATE TYPE "GroupStatus" AS ENUM ('forming', 'open', 'ended');

-- CreateEnum
CREATE TYPE "GroupMemberStatus" AS ENUM ('invited', 'joined', 'declined', 'left', 'removed');

-- AlterEnum
ALTER TYPE "ReportContentType" ADD VALUE 'group';

-- CreateTable
CREATE TABLE "tbl_friend" (
    "friend_id" BIGSERIAL NOT NULL,
    "user_low_id" BIGINT NOT NULL,
    "user_high_id" BIGINT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_friend_pkey" PRIMARY KEY ("friend_id")
);

-- CreateTable
CREATE TABLE "tbl_friend_code" (
    "user_id" BIGINT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_friend_code_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "tbl_group" (
    "group_id" BIGSERIAL NOT NULL,
    "kind" "GroupKind" NOT NULL,
    "status" "GroupStatus" NOT NULL,
    "owner_user_id" BIGINT NOT NULL,
    "name_enc" TEXT,
    "last_message_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_group_pkey" PRIMARY KEY ("group_id")
);

-- CreateTable
CREATE TABLE "tbl_group_member" (
    "group_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "status" "GroupMemberStatus" NOT NULL DEFAULT 'invited',
    "invited_by" BIGINT NOT NULL,
    "side" INTEGER,
    "muted" BOOLEAN NOT NULL DEFAULT false,
    "last_read_id" BIGINT NOT NULL DEFAULT 0,
    "joined_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_group_member_pkey" PRIMARY KEY ("group_id","user_id")
);

-- CreateTable
CREATE TABLE "tbl_group_message" (
    "group_message_id" BIGSERIAL NOT NULL,
    "group_id" BIGINT NOT NULL,
    "sender_user_id" BIGINT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'text',
    "body_enc" TEXT,
    "safety_flags" TEXT[],
    "client_message_id" TEXT,
    "unsent_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_group_message_pkey" PRIMARY KEY ("group_message_id")
);

-- CreateTable
CREATE TABLE "tbl_group_plan" (
    "plan_id" BIGSERIAL NOT NULL,
    "group_id" BIGINT NOT NULL,
    "proposed_by" BIGINT NOT NULL,
    "activity" TEXT NOT NULL,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "details_enc" TEXT NOT NULL,
    "called_off_at" TIMESTAMP(3),
    "reminder_sent_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_group_plan_pkey" PRIMARY KEY ("plan_id")
);

-- CreateTable
CREATE TABLE "tbl_group_plan_answer" (
    "plan_id" BIGINT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "coming" BOOLEAN NOT NULL,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_group_plan_answer_pkey" PRIMARY KEY ("plan_id","user_id")
);

-- CreateIndex
CREATE INDEX "tbl_friend_user_high_id_idx" ON "tbl_friend"("user_high_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_friend_user_low_id_user_high_id_key" ON "tbl_friend"("user_low_id", "user_high_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_friend_code_code_hash_key" ON "tbl_friend_code"("code_hash");

-- CreateIndex
CREATE INDEX "tbl_group_owner_user_id_status_idx" ON "tbl_group"("owner_user_id", "status");

-- CreateIndex
CREATE INDEX "tbl_group_status_created_date_idx" ON "tbl_group"("status", "created_date");

-- CreateIndex
CREATE INDEX "tbl_group_member_user_id_status_idx" ON "tbl_group_member"("user_id", "status");

-- CreateIndex
CREATE INDEX "tbl_group_message_group_id_group_message_id_idx" ON "tbl_group_message"("group_id", "group_message_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_group_message_sender_user_id_client_message_id_key" ON "tbl_group_message"("sender_user_id", "client_message_id");

-- CreateIndex
CREATE INDEX "tbl_group_plan_group_id_plan_id_idx" ON "tbl_group_plan"("group_id", "plan_id");

-- CreateIndex
CREATE INDEX "tbl_group_plan_starts_at_idx" ON "tbl_group_plan"("starts_at");

-- CreateIndex
CREATE INDEX "tbl_group_plan_answer_user_id_idx" ON "tbl_group_plan_answer"("user_id");

-- AddForeignKey
ALTER TABLE "tbl_friend" ADD CONSTRAINT "tbl_friend_user_low_id_fkey" FOREIGN KEY ("user_low_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_friend" ADD CONSTRAINT "tbl_friend_user_high_id_fkey" FOREIGN KEY ("user_high_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_friend_code" ADD CONSTRAINT "tbl_friend_code_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_group" ADD CONSTRAINT "tbl_group_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_group_member" ADD CONSTRAINT "tbl_group_member_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "tbl_group"("group_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_group_member" ADD CONSTRAINT "tbl_group_member_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_group_message" ADD CONSTRAINT "tbl_group_message_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "tbl_group"("group_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_group_message" ADD CONSTRAINT "tbl_group_message_sender_user_id_fkey" FOREIGN KEY ("sender_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_group_plan" ADD CONSTRAINT "tbl_group_plan_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "tbl_group"("group_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_group_plan" ADD CONSTRAINT "tbl_group_plan_proposed_by_fkey" FOREIGN KEY ("proposed_by") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_group_plan_answer" ADD CONSTRAINT "tbl_group_plan_answer_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "tbl_group_plan"("plan_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_group_plan_answer" ADD CONSTRAINT "tbl_group_plan_answer_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

