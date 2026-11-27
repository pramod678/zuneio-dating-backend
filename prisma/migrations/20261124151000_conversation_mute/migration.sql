-- AlterTable
ALTER TABLE "tbl_conversation" ADD COLUMN     "muted_user_ids" BIGINT[] DEFAULT ARRAY[]::BIGINT[];

