-- CreateEnum
CREATE TYPE "VouchStatus" AS ENUM ('invited', 'waiting', 'shown', 'hidden', 'removed');

-- CreateEnum
CREATE TYPE "MysteryChoice" AS ENUM ('yes', 'no');

-- CreateTable
CREATE TABLE "tbl_friend_vouch" (
    "vouch_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "status" "VouchStatus" NOT NULL DEFAULT 'invited',
    "friend_name" VARCHAR(40),
    "relation" VARCHAR(20),
    "qualities" TEXT[],
    "body" VARCHAR(1000),
    "expires_at" TIMESTAMP(3) NOT NULL,
    "answered_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_friend_vouch_pkey" PRIMARY KEY ("vouch_id")
);

-- CreateTable
CREATE TABLE "tbl_mystery_pick" (
    "pick_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "other_user_id" BIGINT NOT NULL,
    "pick_day" DATE NOT NULL,
    "choice" "MysteryChoice",
    "decided_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_mystery_pick_pkey" PRIMARY KEY ("pick_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tbl_friend_vouch_token_hash_key" ON "tbl_friend_vouch"("token_hash");

-- CreateIndex
CREATE INDEX "tbl_friend_vouch_user_id_status_idx" ON "tbl_friend_vouch"("user_id", "status");

-- CreateIndex
CREATE INDEX "tbl_friend_vouch_status_expires_at_idx" ON "tbl_friend_vouch"("status", "expires_at");

-- CreateIndex
CREATE INDEX "tbl_mystery_pick_pick_day_other_user_id_idx" ON "tbl_mystery_pick"("pick_day", "other_user_id");

-- CreateIndex
CREATE INDEX "tbl_mystery_pick_other_user_id_idx" ON "tbl_mystery_pick"("other_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_mystery_pick_user_id_pick_day_key" ON "tbl_mystery_pick"("user_id", "pick_day");

-- AddForeignKey
ALTER TABLE "tbl_friend_vouch" ADD CONSTRAINT "tbl_friend_vouch_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_mystery_pick" ADD CONSTRAINT "tbl_mystery_pick_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_mystery_pick" ADD CONSTRAINT "tbl_mystery_pick_other_user_id_fkey" FOREIGN KEY ("other_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

