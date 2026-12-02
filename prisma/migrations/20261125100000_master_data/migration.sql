-- Master data module: lookup lists for optional profile fields (FR-PROF-05), audit fields on
-- report reasons, and the masters.manage permission for every role that managed catalogues.

-- AlterTable
ALTER TABLE "tbl_report_reason_master" ADD COLUMN     "created_by" BIGINT,
ADD COLUMN     "updated_by" BIGINT,
ADD COLUMN     "is_deleted" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "tbl_user_profile" DROP COLUMN "languages";

-- CreateTable
CREATE TABLE "tbl_lookup_master" (
    "lookup_id" BIGSERIAL NOT NULL,
    "lookup_type" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_activated" BOOLEAN NOT NULL DEFAULT true,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "tbl_lookup_master_pkey" PRIMARY KEY ("lookup_id")
);

-- CreateTable
CREATE TABLE "tbl_user_lookup" (
    "user_lookup_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "lookup_id" BIGINT NOT NULL,
    "lookup_type" TEXT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_user_lookup_pkey" PRIMARY KEY ("user_lookup_id")
);

-- CreateIndex
CREATE INDEX "tbl_lookup_master_lookup_type_display_order_idx" ON "tbl_lookup_master"("lookup_type", "display_order");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_lookup_master_lookup_type_code_key" ON "tbl_lookup_master"("lookup_type", "code");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_lookup_master_lookup_type_label_key" ON "tbl_lookup_master"("lookup_type", "label");

-- CreateIndex
CREATE INDEX "tbl_user_lookup_user_id_lookup_type_idx" ON "tbl_user_lookup"("user_id", "lookup_type");

-- CreateIndex
CREATE INDEX "tbl_user_lookup_lookup_id_idx" ON "tbl_user_lookup"("lookup_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_lookup_user_id_lookup_id_key" ON "tbl_user_lookup"("user_id", "lookup_id");

-- AddForeignKey
ALTER TABLE "tbl_user_lookup" ADD CONSTRAINT "tbl_user_lookup_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_lookup" ADD CONSTRAINT "tbl_user_lookup_lookup_id_fkey" FOREIGN KEY ("lookup_id") REFERENCES "tbl_lookup_master"("lookup_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Catalogue management moves from config.manage to masters.manage; roles keep the access they had.
INSERT INTO "tbl_admin_role_permission" ("role_id", "permission_key")
SELECT "role_id", 'masters.manage' FROM "tbl_admin_role_permission" WHERE "permission_key" = 'config.manage'
ON CONFLICT ("role_id", "permission_key") DO NOTHING;
