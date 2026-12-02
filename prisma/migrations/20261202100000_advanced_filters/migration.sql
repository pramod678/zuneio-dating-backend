-- Advanced filters (plan feature advancedFilters): verified only, recently active, lifestyle values.
-- Additive only: new nullable/defaulted columns and a new table.
-- AlterTable
ALTER TABLE "tbl_user_preference" ADD COLUMN     "active_within_days" INTEGER,
ADD COLUMN     "verified_only" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "tbl_user_preference_lookup" (
    "preference_lookup_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "lookup_id" BIGINT NOT NULL,
    "lookup_type" TEXT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_user_preference_lookup_pkey" PRIMARY KEY ("preference_lookup_id")
);

-- CreateIndex
CREATE INDEX "tbl_user_preference_lookup_user_id_lookup_type_idx" ON "tbl_user_preference_lookup"("user_id", "lookup_type");

-- CreateIndex
CREATE INDEX "tbl_user_preference_lookup_lookup_id_idx" ON "tbl_user_preference_lookup"("lookup_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_preference_lookup_user_id_lookup_id_key" ON "tbl_user_preference_lookup"("user_id", "lookup_id");

-- AddForeignKey
ALTER TABLE "tbl_user_preference_lookup" ADD CONSTRAINT "tbl_user_preference_lookup_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_preference_lookup" ADD CONSTRAINT "tbl_user_preference_lookup_lookup_id_fkey" FOREIGN KEY ("lookup_id") REFERENCES "tbl_lookup_master"("lookup_id") ON DELETE RESTRICT ON UPDATE CASCADE;

