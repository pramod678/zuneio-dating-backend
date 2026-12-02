-- Master data icons (keys from src/modules/masters/icons.json) and optional photos.

-- AlterTable
ALTER TABLE "tbl_interest_master" ADD COLUMN     "icon" TEXT,
ADD COLUMN     "image_key" TEXT;

-- AlterTable
ALTER TABLE "tbl_lookup_master" ADD COLUMN     "icon" TEXT,
ADD COLUMN     "image_key" TEXT;

-- AlterTable
ALTER TABLE "tbl_report_reason_master" ADD COLUMN     "icon" TEXT;

