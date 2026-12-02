-- CreateEnum
CREATE TYPE "VerificationStatus" AS ENUM ('awaiting_selfie', 'pending', 'approved', 'rejected', 'expired', 'revoked');

-- AlterTable
ALTER TABLE "tbl_user_master" ADD COLUMN     "photo_verified_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "tbl_user_verification" (
    "verification_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "method" TEXT NOT NULL DEFAULT 'photo_pose',
    "provider" TEXT NOT NULL DEFAULT 'manual',
    "provider_ref" TEXT,
    "pose_code" TEXT NOT NULL,
    "status" "VerificationStatus" NOT NULL DEFAULT 'awaiting_selfie',
    "selfie_key" TEXT,
    "challenge_expires_at" TIMESTAMP(3) NOT NULL,
    "submitted_at" TIMESTAMP(3),
    "decided_at" TIMESTAMP(3),
    "decided_by" BIGINT,
    "decision_reason" TEXT,
    "evidence_deleted_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_user_verification_pkey" PRIMARY KEY ("verification_id")
);

-- CreateIndex
CREATE INDEX "tbl_user_verification_user_id_created_date_idx" ON "tbl_user_verification"("user_id", "created_date");

-- CreateIndex
CREATE INDEX "tbl_user_verification_status_submitted_at_idx" ON "tbl_user_verification"("status", "submitted_at");

-- AddForeignKey
ALTER TABLE "tbl_user_verification" ADD CONSTRAINT "tbl_user_verification_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_verification" ADD CONSTRAINT "tbl_user_verification_decided_by_fkey" FOREIGN KEY ("decided_by") REFERENCES "tbl_admin_user"("admin_id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Verification review goes to everyone who reviews photos (seed keeps role bundles in sync).
INSERT INTO "tbl_admin_role_permission" ("role_id", "permission_key")
SELECT "role_id", 'verification.review' FROM "tbl_admin_role_permission" WHERE "permission_key" = 'moderation.media_review'
ON CONFLICT ("role_id", "permission_key") DO NOTHING;
