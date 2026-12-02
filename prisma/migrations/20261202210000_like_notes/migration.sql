-- Like with a note: an optional note on a like, and what was liked (a photo or a prompt).
-- Additive only: new nullable columns.
ALTER TABLE "tbl_user_like" ADD COLUMN IF NOT EXISTS "note_enc" TEXT;
ALTER TABLE "tbl_user_like" ADD COLUMN IF NOT EXISTS "liked_item" JSONB;
ALTER TABLE "tbl_message" ADD COLUMN IF NOT EXISTS "liked_item" JSONB;
