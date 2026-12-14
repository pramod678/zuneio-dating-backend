-- App releases managed in the admin console: which version the app offers or requires.
CREATE TABLE "tbl_app_release" (
    "release_id" BIGSERIAL NOT NULL,
    "platform" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "build_number" INTEGER NOT NULL DEFAULT 0,
    "is_mandatory" BOOLEAN NOT NULL DEFAULT false,
    "is_live" BOOLEAN NOT NULL DEFAULT false,
    "store_url" TEXT NOT NULL,
    "release_notes" TEXT,
    "published_date" TIMESTAMP(3),
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_app_release_pkey" PRIMARY KEY ("release_id")
);
CREATE UNIQUE INDEX "tbl_app_release_platform_version_build_number_key" ON "tbl_app_release"("platform", "version", "build_number");
