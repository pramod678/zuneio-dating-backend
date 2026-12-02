-- "Your date is coming up" reminders, an hour before an accepted date.
ALTER TABLE "tbl_date_plan" ADD COLUMN "reminder_sent_at" TIMESTAMP(3);
CREATE INDEX "tbl_date_plan_status_starts_at_idx" ON "tbl_date_plan"("status", "starts_at");
