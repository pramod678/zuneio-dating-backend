-- Chat: "Plan a date" cards and the "Active now" privacy switch.
ALTER TYPE "MessageKind" ADD VALUE 'date';

CREATE TYPE "DatePlanStatus" AS ENUM ('proposed', 'accepted', 'declined', 'countered', 'cancelled');

ALTER TABLE "tbl_user_preference" ADD COLUMN "show_active_status" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "tbl_date_plan" (
    "plan_id" BIGSERIAL NOT NULL,
    "message_id" BIGINT NOT NULL,
    "activity" TEXT NOT NULL,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "details_enc" TEXT NOT NULL,
    "status" "DatePlanStatus" NOT NULL DEFAULT 'proposed',
    "responded_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "tbl_date_plan_pkey" PRIMARY KEY ("plan_id")
);
CREATE UNIQUE INDEX "tbl_date_plan_message_id_key" ON "tbl_date_plan"("message_id");
ALTER TABLE "tbl_date_plan" ADD CONSTRAINT "tbl_date_plan_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "tbl_message"("message_id") ON DELETE CASCADE ON UPDATE CASCADE;
