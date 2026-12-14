-- CreateTable
CREATE TABLE "tbl_user_travel" (
    "user_id" BIGINT NOT NULL,
    "city_code" TEXT NOT NULL,
    "home_geohash" TEXT NOT NULL,
    "ends_at" TIMESTAMP(3) NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_user_travel_pkey" PRIMARY KEY ("user_id")
);

-- CreateIndex
CREATE INDEX "tbl_user_travel_ends_at_idx" ON "tbl_user_travel"("ends_at");

-- AddForeignKey
ALTER TABLE "tbl_user_travel" ADD CONSTRAINT "tbl_user_travel_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;
