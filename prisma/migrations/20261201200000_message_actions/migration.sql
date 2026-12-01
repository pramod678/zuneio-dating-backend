-- WhatsApp-style message actions: forward, delete for me / for everyone, star.
ALTER TABLE "tbl_message" ADD COLUMN "forwarded" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "tbl_message" ADD COLUMN "unsent_at" TIMESTAMP(3);
ALTER TABLE "tbl_message" ADD COLUMN "hidden_for_user_ids" BIGINT[] DEFAULT ARRAY[]::BIGINT[];

CREATE TABLE "tbl_message_star" (
    "user_id" BIGINT NOT NULL,
    "message_id" BIGINT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tbl_message_star_pkey" PRIMARY KEY ("user_id","message_id")
);
CREATE INDEX "tbl_message_star_user_id_created_date_idx" ON "tbl_message_star"("user_id", "created_date");
ALTER TABLE "tbl_message_star" ADD CONSTRAINT "tbl_message_star_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tbl_message_star" ADD CONSTRAINT "tbl_message_star_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "tbl_message"("message_id") ON DELETE CASCADE ON UPDATE CASCADE;
