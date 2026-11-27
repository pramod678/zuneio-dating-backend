-- Milestone 4, account and data rights: deletion requests with a grace period, data exports,
-- support and grievance tickets, field visibility and help articles (FR-ACC-02..07, FR-PROF-08).

-- CreateEnum
CREATE TYPE "DeletionStatus" AS ENUM ('pending', 'cancelled', 'completed');

-- CreateEnum
CREATE TYPE "ExportStatus" AS ENUM ('pending', 'ready', 'failed', 'expired');

-- CreateEnum
CREATE TYPE "TicketCategory" AS ENUM ('help', 'account', 'safety', 'billing', 'data_access', 'data_correction', 'grievance', 'feedback');

-- CreateEnum
CREATE TYPE "TicketStatus" AS ENUM ('open', 'in_progress', 'waiting_on_member', 'resolved', 'closed');

-- CreateTable
CREATE TABLE "tbl_user_visibility_setting" (
    "user_id" BIGINT NOT NULL,
    "hidden_fields" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_user_visibility_setting_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "tbl_user_deletion_request" (
    "request_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "status" "DeletionStatus" NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "previous_status" "AccountStatus" NOT NULL,
    "due_at" TIMESTAMP(3) NOT NULL,
    "cancelled_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "legal_hold" BOOLEAN NOT NULL DEFAULT false,
    "hold_reason" TEXT,
    "hold_by" BIGINT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_user_deletion_request_pkey" PRIMARY KEY ("request_id")
);

-- CreateTable
CREATE TABLE "tbl_data_export" (
    "export_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "status" "ExportStatus" NOT NULL DEFAULT 'pending',
    "storage_key" TEXT,
    "size_bytes" INTEGER,
    "error" TEXT,
    "expires_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "downloaded_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_data_export_pkey" PRIMARY KEY ("export_id")
);

-- CreateTable
CREATE TABLE "tbl_support_ticket" (
    "ticket_id" BIGSERIAL NOT NULL,
    "ticket_ref" TEXT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "category" "TicketCategory" NOT NULL,
    "subject" TEXT NOT NULL,
    "status" "TicketStatus" NOT NULL DEFAULT 'open',
    "priority" INTEGER NOT NULL DEFAULT 3,
    "assigned_admin_id" BIGINT,
    "ack_due_at" TIMESTAMP(3),
    "due_at" TIMESTAMP(3) NOT NULL,
    "first_response_at" TIMESTAMP(3),
    "resolved_at" TIMESTAMP(3),
    "resolution" TEXT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_support_ticket_pkey" PRIMARY KEY ("ticket_id")
);

-- CreateTable
CREATE TABLE "tbl_support_message" (
    "message_id" BIGSERIAL NOT NULL,
    "ticket_id" BIGINT NOT NULL,
    "author_type" "ActorType" NOT NULL,
    "author_id" BIGINT,
    "body" TEXT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_support_message_pkey" PRIMARY KEY ("message_id")
);

-- CreateTable
CREATE TABLE "tbl_help_article" (
    "article_id" BIGSERIAL NOT NULL,
    "title" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_activated" BOOLEAN NOT NULL DEFAULT true,
    "is_deleted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "tbl_help_article_pkey" PRIMARY KEY ("article_id")
);

-- CreateIndex
CREATE INDEX "tbl_user_deletion_request_status_due_at_idx" ON "tbl_user_deletion_request"("status", "due_at");

-- CreateIndex
CREATE INDEX "tbl_user_deletion_request_user_id_idx" ON "tbl_user_deletion_request"("user_id");

-- CreateIndex
CREATE INDEX "tbl_data_export_user_id_created_date_idx" ON "tbl_data_export"("user_id", "created_date");

-- CreateIndex
CREATE INDEX "tbl_data_export_status_expires_at_idx" ON "tbl_data_export"("status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_support_ticket_ticket_ref_key" ON "tbl_support_ticket"("ticket_ref");

-- CreateIndex
CREATE INDEX "tbl_support_ticket_status_due_at_idx" ON "tbl_support_ticket"("status", "due_at");

-- CreateIndex
CREATE INDEX "tbl_support_ticket_user_id_created_date_idx" ON "tbl_support_ticket"("user_id", "created_date");

-- CreateIndex
CREATE INDEX "tbl_support_message_ticket_id_message_id_idx" ON "tbl_support_message"("ticket_id", "message_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_help_article_title_key" ON "tbl_help_article"("title");

-- AddForeignKey
ALTER TABLE "tbl_user_visibility_setting" ADD CONSTRAINT "tbl_user_visibility_setting_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_deletion_request" ADD CONSTRAINT "tbl_user_deletion_request_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_data_export" ADD CONSTRAINT "tbl_data_export_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_support_ticket" ADD CONSTRAINT "tbl_support_ticket_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_support_ticket" ADD CONSTRAINT "tbl_support_ticket_assigned_admin_id_fkey" FOREIGN KEY ("assigned_admin_id") REFERENCES "tbl_admin_user"("admin_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_support_message" ADD CONSTRAINT "tbl_support_message_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "tbl_support_ticket"("ticket_id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Support staff work the data-rights queue too.
INSERT INTO "tbl_admin_role_permission" ("role_id", "permission_key")
SELECT "role_id", 'data_rights.manage' FROM "tbl_admin_role_permission" WHERE "permission_key" = 'support.view'
ON CONFLICT ("role_id", "permission_key") DO NOTHING;
