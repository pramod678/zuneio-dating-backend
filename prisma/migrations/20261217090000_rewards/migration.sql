-- CreateTable
CREATE TABLE "tbl_reward_entry" (
    "entry_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "entry_key" TEXT NOT NULL,
    "points" INTEGER NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_reward_entry_pkey" PRIMARY KEY ("entry_id")
);

-- CreateIndex
CREATE INDEX "tbl_reward_entry_created_date_idx" ON "tbl_reward_entry"("created_date");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_reward_entry_user_id_entry_key_key" ON "tbl_reward_entry"("user_id", "entry_key");

-- AddForeignKey
ALTER TABLE "tbl_reward_entry" ADD CONSTRAINT "tbl_reward_entry_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;
