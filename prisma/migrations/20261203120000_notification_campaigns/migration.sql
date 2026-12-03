-- Admin notification campaigns: announcements and promotions to a filtered audience.
CREATE TABLE "tbl_notification_campaign" (
    "campaign_id" BIGSERIAL NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "deep_link" TEXT,
    "send_push" BOOLEAN NOT NULL DEFAULT true,
    "audience" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "scheduled_at" TIMESTAMP(3),
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "recipient_count" INTEGER NOT NULL DEFAULT 0,
    "last_user_id" BIGINT,
    "error" TEXT,
    "created_by" BIGINT NOT NULL,
    "cancelled_by" BIGINT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_notification_campaign_pkey" PRIMARY KEY ("campaign_id")
);
CREATE INDEX "tbl_notification_campaign_status_scheduled_at_idx" ON "tbl_notification_campaign"("status", "scheduled_at");

ALTER TABLE "tbl_notification" ADD COLUMN "campaign_id" BIGINT;
CREATE INDEX "tbl_notification_campaign_id_delivery_state_idx" ON "tbl_notification"("campaign_id", "delivery_state");
ALTER TABLE "tbl_notification" ADD CONSTRAINT "tbl_notification_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "tbl_notification_campaign"("campaign_id") ON DELETE SET NULL ON UPDATE CASCADE;
