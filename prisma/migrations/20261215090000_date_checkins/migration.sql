-- CreateEnum
CREATE TYPE "TrustedContactStatus" AS ENUM ('pending', 'confirmed', 'declined');

-- CreateEnum
CREATE TYPE "DateCheckinStatus" AS ENUM ('scheduled', 'asked', 'safe', 'help', 'missed', 'cancelled');

-- CreateTable
CREATE TABLE "tbl_trusted_contact" (
    "user_id" BIGINT NOT NULL,
    "details_enc" TEXT NOT NULL,
    "email_hash" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "status" "TrustedContactStatus" NOT NULL DEFAULT 'pending',
    "invited_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "responded_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_trusted_contact_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "tbl_contact_opt_out" (
    "email_hash" TEXT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_contact_opt_out_pkey" PRIMARY KEY ("email_hash")
);

-- CreateTable
CREATE TABLE "tbl_date_checkin" (
    "checkin_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "plan_id" BIGINT,
    "details_enc" TEXT NOT NULL,
    "due_at" TIMESTAMP(3) NOT NULL,
    "status" "DateCheckinStatus" NOT NULL DEFAULT 'scheduled',
    "asked_at" TIMESTAMP(3),
    "answered_at" TIMESTAMP(3),
    "alert_sent_at" TIMESTAMP(3),
    "alert_attempts" INTEGER NOT NULL DEFAULT 0,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_date_checkin_pkey" PRIMARY KEY ("checkin_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tbl_trusted_contact_token_hash_key" ON "tbl_trusted_contact"("token_hash");

-- CreateIndex
CREATE INDEX "tbl_trusted_contact_email_hash_idx" ON "tbl_trusted_contact"("email_hash");

-- CreateIndex
CREATE INDEX "tbl_date_checkin_status_due_at_idx" ON "tbl_date_checkin"("status", "due_at");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_date_checkin_user_id_plan_id_key" ON "tbl_date_checkin"("user_id", "plan_id");

-- AddForeignKey
ALTER TABLE "tbl_trusted_contact" ADD CONSTRAINT "tbl_trusted_contact_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_date_checkin" ADD CONSTRAINT "tbl_date_checkin_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_date_checkin" ADD CONSTRAINT "tbl_date_checkin_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "tbl_date_plan"("plan_id") ON DELETE SET NULL ON UPDATE CASCADE;

