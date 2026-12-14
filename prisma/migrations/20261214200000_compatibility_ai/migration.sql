-- CreateEnum
CREATE TYPE "RecommendationRating" AS ENUM ('more', 'less');

-- CreateTable
CREATE TABLE "tbl_user_personality" (
    "user_id" BIGINT NOT NULL,
    "quiz_version" INTEGER NOT NULL,
    "answers" JSONB NOT NULL,
    "traits" JSONB NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_user_personality_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "tbl_recommendation_feedback" (
    "feedback_id" BIGSERIAL NOT NULL,
    "actor_user_id" BIGINT NOT NULL,
    "target_user_id" BIGINT NOT NULL,
    "rating" "RecommendationRating" NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_recommendation_feedback_pkey" PRIMARY KEY ("feedback_id")
);

-- CreateTable
CREATE TABLE "tbl_ai_usage" (
    "usage_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT,
    "feature" TEXT NOT NULL,
    "engine" TEXT NOT NULL,
    "model" TEXT,
    "status" TEXT NOT NULL,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "cost_micros" INTEGER NOT NULL DEFAULT 0,
    "duration_ms" INTEGER NOT NULL DEFAULT 0,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_ai_usage_pkey" PRIMARY KEY ("usage_id")
);

-- CreateIndex
CREATE INDEX "tbl_recommendation_feedback_target_user_id_idx" ON "tbl_recommendation_feedback"("target_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_recommendation_feedback_actor_user_id_target_user_id_key" ON "tbl_recommendation_feedback"("actor_user_id", "target_user_id");

-- CreateIndex
CREATE INDEX "tbl_ai_usage_created_date_idx" ON "tbl_ai_usage"("created_date");

-- CreateIndex
CREATE INDEX "tbl_ai_usage_user_id_idx" ON "tbl_ai_usage"("user_id");

-- AddForeignKey
ALTER TABLE "tbl_user_personality" ADD CONSTRAINT "tbl_user_personality_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_recommendation_feedback" ADD CONSTRAINT "tbl_recommendation_feedback_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_recommendation_feedback" ADD CONSTRAINT "tbl_recommendation_feedback_target_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_ai_usage" ADD CONSTRAINT "tbl_ai_usage_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE SET NULL ON UPDATE CASCADE;

