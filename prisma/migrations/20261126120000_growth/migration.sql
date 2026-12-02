-- Milestone 4, growth: launch cities with waitlists and thresholds, invite codes (FR-GRO-01/02).

-- CreateEnum
CREATE TYPE "CityStatus" AS ENUM ('waitlist', 'open');

-- CreateEnum
CREATE TYPE "InviteKind" AS ENUM ('cohort', 'member');

-- CreateTable
CREATE TABLE "tbl_city_master" (
    "city_id" BIGSERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "state_name" TEXT,
    "center_geohash" TEXT NOT NULL,
    "radius_km" INTEGER NOT NULL DEFAULT 30,
    "status" "CityStatus" NOT NULL DEFAULT 'waitlist',
    "launch_threshold" INTEGER NOT NULL DEFAULT 500,
    "auto_open" BOOLEAN NOT NULL DEFAULT false,
    "opened_at" TIMESTAMP(3),
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "tbl_city_master_pkey" PRIMARY KEY ("city_id")
);

-- CreateTable
CREATE TABLE "tbl_city_waitlist" (
    "user_id" BIGINT NOT NULL,
    "city_id" BIGINT NOT NULL,
    "joined_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notified_at" TIMESTAMP(3),
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_city_waitlist_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "tbl_invite_code" (
    "code_id" BIGSERIAL NOT NULL,
    "code" TEXT NOT NULL,
    "kind" "InviteKind" NOT NULL,
    "label" TEXT,
    "owner_user_id" BIGINT,
    "city_id" BIGINT,
    "max_uses" INTEGER NOT NULL,
    "used_count" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3),
    "created_by" BIGINT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_activated" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "tbl_invite_code_pkey" PRIMARY KEY ("code_id")
);

-- CreateTable
CREATE TABLE "tbl_invite_redemption" (
    "user_id" BIGINT NOT NULL,
    "code_id" BIGINT NOT NULL,
    "redeemed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_invite_redemption_pkey" PRIMARY KEY ("user_id")
);

-- CreateIndex
CREATE INDEX "tbl_city_master_status_idx" ON "tbl_city_master"("status");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_city_master_name_state_name_key" ON "tbl_city_master"("name", "state_name");

-- CreateIndex
CREATE INDEX "tbl_city_waitlist_city_id_joined_at_idx" ON "tbl_city_waitlist"("city_id", "joined_at");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_invite_code_code_key" ON "tbl_invite_code"("code");

-- CreateIndex
CREATE INDEX "tbl_invite_code_owner_user_id_idx" ON "tbl_invite_code"("owner_user_id");

-- CreateIndex
CREATE INDEX "tbl_invite_redemption_code_id_idx" ON "tbl_invite_redemption"("code_id");

-- AddForeignKey
ALTER TABLE "tbl_city_waitlist" ADD CONSTRAINT "tbl_city_waitlist_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_city_waitlist" ADD CONSTRAINT "tbl_city_waitlist_city_id_fkey" FOREIGN KEY ("city_id") REFERENCES "tbl_city_master"("city_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_invite_code" ADD CONSTRAINT "tbl_invite_code_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_invite_code" ADD CONSTRAINT "tbl_invite_code_city_id_fkey" FOREIGN KEY ("city_id") REFERENCES "tbl_city_master"("city_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_invite_redemption" ADD CONSTRAINT "tbl_invite_redemption_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_invite_redemption" ADD CONSTRAINT "tbl_invite_redemption_code_id_fkey" FOREIGN KEY ("code_id") REFERENCES "tbl_invite_code"("code_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Growth is managed by administrators (seed keeps role bundles in sync).
INSERT INTO "tbl_admin_role_permission" ("role_id", "permission_key")
SELECT "role_id", 'growth.manage' FROM "tbl_admin_role_permission" WHERE "permission_key" = 'config.manage'
ON CONFLICT ("role_id", "permission_key") DO NOTHING;
