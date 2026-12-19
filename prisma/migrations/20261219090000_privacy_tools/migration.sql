-- CreateTable
CREATE TABLE "tbl_media_blur" (
    "media_id" BIGINT NOT NULL,
    "blur_key" TEXT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_media_blur_pkey" PRIMARY KEY ("media_id")
);

-- CreateTable
CREATE TABLE "tbl_privacy_setting" (
    "user_id" BIGINT NOT NULL,
    "blur_photos" BOOLEAN NOT NULL DEFAULT false,
    "blur_chat_photos" BOOLEAN NOT NULL DEFAULT false,
    "share_visits" BOOLEAN NOT NULL DEFAULT false,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_privacy_setting_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "tbl_profile_visit" (
    "owner_user_id" BIGINT NOT NULL,
    "viewer_user_id" BIGINT NOT NULL,
    "visit_day" DATE NOT NULL,
    "shared" BOOLEAN NOT NULL DEFAULT false,
    "last_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_profile_visit_pkey" PRIMARY KEY ("owner_user_id","viewer_user_id","visit_day")
);

-- CreateIndex
CREATE UNIQUE INDEX "tbl_media_blur_blur_key_key" ON "tbl_media_blur"("blur_key");

-- CreateIndex
CREATE INDEX "tbl_profile_visit_viewer_user_id_idx" ON "tbl_profile_visit"("viewer_user_id");

-- CreateIndex
CREATE INDEX "tbl_profile_visit_visit_day_idx" ON "tbl_profile_visit"("visit_day");

-- AddForeignKey
ALTER TABLE "tbl_media_blur" ADD CONSTRAINT "tbl_media_blur_media_id_fkey" FOREIGN KEY ("media_id") REFERENCES "tbl_profile_media"("media_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_privacy_setting" ADD CONSTRAINT "tbl_privacy_setting_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_profile_visit" ADD CONSTRAINT "tbl_profile_visit_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_profile_visit" ADD CONSTRAINT "tbl_profile_visit_viewer_user_id_fkey" FOREIGN KEY ("viewer_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

