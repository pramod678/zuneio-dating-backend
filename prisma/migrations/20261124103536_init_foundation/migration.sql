-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('onboarding', 'active', 'deactivated', 'deletion_pending', 'deleted');

-- CreateEnum
CREATE TYPE "AgeAssuranceStatus" AS ENUM ('self_declared', 'verified');

-- CreateEnum
CREATE TYPE "Gender" AS ENUM ('woman', 'man', 'non_binary', 'other');

-- CreateEnum
CREATE TYPE "Intent" AS ENUM ('dating', 'friendship', 'long_term', 'other');

-- CreateEnum
CREATE TYPE "MediaStatus" AS ENUM ('pending_upload', 'processing', 'pending_review', 'approved', 'rejected');

-- CreateEnum
CREATE TYPE "LikeType" AS ENUM ('like', 'super_like');

-- CreateEnum
CREATE TYPE "MatchStatus" AS ENUM ('active', 'unmatched', 'blocked');

-- CreateEnum
CREATE TYPE "ReportContentType" AS ENUM ('profile', 'photo', 'prompt', 'message');

-- CreateEnum
CREATE TYPE "CaseType" AS ENUM ('child_safety', 'harassment', 'scam', 'content');

-- CreateEnum
CREATE TYPE "CaseStatus" AS ENUM ('open', 'in_review', 'escalated', 'actioned', 'dismissed');

-- CreateEnum
CREATE TYPE "EnforcementType" AS ENUM ('warning', 'content_removal', 'temporary_restriction', 'suspension', 'permanent_ban');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('approved', 'pending_approval', 'rejected');

-- CreateEnum
CREATE TYPE "ActorType" AS ENUM ('user', 'admin', 'system');

-- CreateEnum
CREATE TYPE "AdminStatus" AS ENUM ('active', 'disabled');

-- CreateTable
CREATE TABLE "tbl_user_master" (
    "user_id" BIGSERIAL NOT NULL,
    "phone_e164" TEXT,
    "email" TEXT,
    "account_status" "AccountStatus" NOT NULL DEFAULT 'onboarding',
    "age_assurance_status" "AgeAssuranceStatus" NOT NULL DEFAULT 'self_declared',
    "age_confirmed_at" TIMESTAMP(3),
    "discovery_eligible" BOOLEAN NOT NULL DEFAULT false,
    "restricted_until" TIMESTAMP(3),
    "suspended_until" TIMESTAMP(3),
    "banned_at" TIMESTAMP(3),
    "last_active_at" TIMESTAMP(3),
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "deleted_by" BIGINT,
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_activated" BOOLEAN DEFAULT true,
    "is_deleted" BOOLEAN DEFAULT false,

    CONSTRAINT "tbl_user_master_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "tbl_otp_request" (
    "otp_id" BIGSERIAL NOT NULL,
    "channel" TEXT NOT NULL,
    "identifier" TEXT NOT NULL,
    "code_hash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "request_ip" TEXT,
    "device_id" TEXT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_otp_request_pkey" PRIMARY KEY ("otp_id")
);

-- CreateTable
CREATE TABLE "tbl_user_session" (
    "session_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "refresh_token_hash" TEXT NOT NULL,
    "device_id" TEXT,
    "device_name" TEXT,
    "platform" TEXT,
    "ip_address" TEXT,
    "last_activity_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "revoked_reason" TEXT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_user_session_pkey" PRIMARY KEY ("session_id")
);

-- CreateTable
CREATE TABLE "tbl_consent_record" (
    "consent_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "purpose" TEXT NOT NULL,
    "notice_version" TEXT NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "evidence" JSONB,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_consent_record_pkey" PRIMARY KEY ("consent_id")
);

-- CreateTable
CREATE TABLE "tbl_risk_signal" (
    "risk_signal_id" BIGSERIAL NOT NULL,
    "subject_hash" TEXT NOT NULL,
    "signal_type" TEXT NOT NULL,
    "metadata" JSONB,
    "retain_until" TIMESTAMP(3) NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_risk_signal_pkey" PRIMARY KEY ("risk_signal_id")
);

-- CreateTable
CREATE TABLE "tbl_user_profile" (
    "profile_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "display_name" TEXT,
    "date_of_birth" DATE NOT NULL,
    "gender" "Gender",
    "pronouns" TEXT,
    "bio" TEXT,
    "education" TEXT,
    "profession" TEXT,
    "languages" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "onboarding_step" TEXT,
    "discovery_paused" BOOLEAN NOT NULL DEFAULT false,
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_deleted" BOOLEAN DEFAULT false,

    CONSTRAINT "tbl_user_profile_pkey" PRIMARY KEY ("profile_id")
);

-- CreateTable
CREATE TABLE "tbl_user_preference" (
    "preference_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "intent" "Intent",
    "age_min" INTEGER NOT NULL DEFAULT 18,
    "age_max" INTEGER NOT NULL DEFAULT 60,
    "distance_km" INTEGER NOT NULL DEFAULT 50,
    "gender_preferences" "Gender"[] DEFAULT ARRAY[]::"Gender"[],
    "intent_preferences" "Intent"[] DEFAULT ARRAY[]::"Intent"[],
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_user_preference_pkey" PRIMARY KEY ("preference_id")
);

-- CreateTable
CREATE TABLE "tbl_user_location_cell" (
    "user_id" BIGINT NOT NULL,
    "geohash" TEXT NOT NULL,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_user_location_cell_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "tbl_interest_master" (
    "interest_id" BIGSERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_activated" BOOLEAN DEFAULT true,
    "is_deleted" BOOLEAN DEFAULT false,

    CONSTRAINT "tbl_interest_master_pkey" PRIMARY KEY ("interest_id")
);

-- CreateTable
CREATE TABLE "tbl_user_interest" (
    "user_interest_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "interest_id" BIGINT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_user_interest_pkey" PRIMARY KEY ("user_interest_id")
);

-- CreateTable
CREATE TABLE "tbl_prompt_master" (
    "prompt_id" BIGSERIAL NOT NULL,
    "prompt_text" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "locale" TEXT NOT NULL DEFAULT 'en',
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_activated" BOOLEAN DEFAULT true,
    "is_deleted" BOOLEAN DEFAULT false,

    CONSTRAINT "tbl_prompt_master_pkey" PRIMARY KEY ("prompt_id")
);

-- CreateTable
CREATE TABLE "tbl_user_prompt_answer" (
    "answer_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "prompt_id" BIGINT NOT NULL,
    "answer_text" TEXT NOT NULL,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "moderation_status" "MediaStatus" NOT NULL DEFAULT 'approved',
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_user_prompt_answer_pkey" PRIMARY KEY ("answer_id")
);

-- CreateTable
CREATE TABLE "tbl_profile_media" (
    "media_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "quarantine_key" TEXT NOT NULL,
    "public_key" TEXT,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "width" INTEGER,
    "height" INTEGER,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "moderation_status" "MediaStatus" NOT NULL DEFAULT 'pending_upload',
    "auto_check_result" TEXT,
    "rejection_reason" TEXT,
    "reviewed_by" BIGINT,
    "reviewed_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_deleted" BOOLEAN DEFAULT false,
    "deleted_by" BIGINT,

    CONSTRAINT "tbl_profile_media_pkey" PRIMARY KEY ("media_id")
);

-- CreateTable
CREATE TABLE "tbl_user_like" (
    "like_id" BIGSERIAL NOT NULL,
    "actor_user_id" BIGINT NOT NULL,
    "target_user_id" BIGINT NOT NULL,
    "action_type" "LikeType" NOT NULL DEFAULT 'like',
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_user_like_pkey" PRIMARY KEY ("like_id")
);

-- CreateTable
CREATE TABLE "tbl_user_pass_history" (
    "pass_id" BIGSERIAL NOT NULL,
    "actor_user_id" BIGINT NOT NULL,
    "target_user_id" BIGINT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_user_pass_history_pkey" PRIMARY KEY ("pass_id")
);

-- CreateTable
CREATE TABLE "tbl_match_master" (
    "match_id" BIGSERIAL NOT NULL,
    "user_low_id" BIGINT NOT NULL,
    "user_high_id" BIGINT NOT NULL,
    "status" "MatchStatus" NOT NULL DEFAULT 'active',
    "matched_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "unmatched_at" TIMESTAMP(3),
    "unmatched_by" BIGINT,

    CONSTRAINT "tbl_match_master_pkey" PRIMARY KEY ("match_id")
);

-- CreateTable
CREATE TABLE "tbl_conversation" (
    "conversation_id" BIGSERIAL NOT NULL,
    "match_id" BIGINT NOT NULL,
    "is_open" BOOLEAN NOT NULL DEFAULT true,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMP(3),

    CONSTRAINT "tbl_conversation_pkey" PRIMARY KEY ("conversation_id")
);

-- CreateTable
CREATE TABLE "tbl_user_block" (
    "block_id" BIGSERIAL NOT NULL,
    "blocker_user_id" BIGINT NOT NULL,
    "blocked_user_id" BIGINT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_user_block_pkey" PRIMARY KEY ("block_id")
);

-- CreateTable
CREATE TABLE "tbl_report_reason_master" (
    "reason_code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "case_type" "CaseType" NOT NULL,
    "priority" INTEGER NOT NULL,
    "display_order" INTEGER NOT NULL DEFAULT 0,
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_activated" BOOLEAN DEFAULT true,

    CONSTRAINT "tbl_report_reason_master_pkey" PRIMARY KEY ("reason_code")
);

-- CreateTable
CREATE TABLE "tbl_user_report" (
    "report_id" BIGSERIAL NOT NULL,
    "reference_code" TEXT NOT NULL,
    "reporter_user_id" BIGINT NOT NULL,
    "reported_user_id" BIGINT NOT NULL,
    "content_type" "ReportContentType" NOT NULL,
    "content_ref" TEXT,
    "reason_code" TEXT NOT NULL,
    "details" TEXT,
    "case_id" BIGINT,
    "idempotency_key" TEXT,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_user_report_pkey" PRIMARY KEY ("report_id")
);

-- CreateTable
CREATE TABLE "tbl_moderation_case" (
    "case_id" BIGSERIAL NOT NULL,
    "subject_user_id" BIGINT NOT NULL,
    "case_type" "CaseType" NOT NULL,
    "priority" INTEGER NOT NULL,
    "status" "CaseStatus" NOT NULL DEFAULT 'open',
    "assigned_admin_id" BIGINT,
    "due_at" TIMESTAMP(3) NOT NULL,
    "decision" TEXT,
    "reason_code" TEXT,
    "resolution_notes" TEXT,
    "resolved_by" BIGINT,
    "resolved_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tbl_moderation_case_pkey" PRIMARY KEY ("case_id")
);

-- CreateTable
CREATE TABLE "tbl_enforcement_action" (
    "action_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "case_id" BIGINT,
    "action_type" "EnforcementType" NOT NULL,
    "reason_code" TEXT NOT NULL,
    "notes" TEXT,
    "starts_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ends_at" TIMESTAMP(3),
    "approval_status" "ApprovalStatus" NOT NULL DEFAULT 'approved',
    "issued_by" BIGINT NOT NULL,
    "approved_by" BIGINT,
    "approved_at" TIMESTAMP(3),
    "revoked_by" BIGINT,
    "revoked_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_enforcement_action_pkey" PRIMARY KEY ("action_id")
);

-- CreateTable
CREATE TABLE "tbl_notification" (
    "notification_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "category" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "deep_link" TEXT,
    "read_at" TIMESTAMP(3),
    "delivery_state" TEXT NOT NULL DEFAULT 'queued',
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_notification_pkey" PRIMARY KEY ("notification_id")
);

-- CreateTable
CREATE TABLE "tbl_device_token" (
    "device_token_id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "token" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "device_id" TEXT,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_device_token_pkey" PRIMARY KEY ("device_token_id")
);

-- CreateTable
CREATE TABLE "tbl_app_setting" (
    "setting_key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "description" TEXT,
    "updated_by" BIGINT,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_app_setting_pkey" PRIMARY KEY ("setting_key")
);

-- CreateTable
CREATE TABLE "tbl_feature_flag" (
    "flag_key" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "rollout_percentage" INTEGER NOT NULL DEFAULT 100,
    "description" TEXT,
    "updated_by" BIGINT,
    "updated_date" TIMESTAMP(3),

    CONSTRAINT "tbl_feature_flag_pkey" PRIMARY KEY ("flag_key")
);

-- CreateTable
CREATE TABLE "tbl_admin_role" (
    "role_id" BIGSERIAL NOT NULL,
    "role_key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_activated" BOOLEAN DEFAULT true,

    CONSTRAINT "tbl_admin_role_pkey" PRIMARY KEY ("role_id")
);

-- CreateTable
CREATE TABLE "tbl_admin_role_permission" (
    "role_permission_id" BIGSERIAL NOT NULL,
    "role_id" BIGINT NOT NULL,
    "permission_key" TEXT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_admin_role_permission_pkey" PRIMARY KEY ("role_permission_id")
);

-- CreateTable
CREATE TABLE "tbl_admin_user" (
    "admin_id" BIGSERIAL NOT NULL,
    "email" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "role_id" BIGINT NOT NULL,
    "status" "AdminStatus" NOT NULL DEFAULT 'active',
    "mfa_secret_enc" TEXT,
    "mfa_enabled" BOOLEAN NOT NULL DEFAULT false,
    "failed_attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMP(3),
    "last_login_at" TIMESTAMP(3),
    "created_by" BIGINT,
    "updated_by" BIGINT,
    "created_date" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "updated_date" TIMESTAMP(3),
    "is_deleted" BOOLEAN DEFAULT false,

    CONSTRAINT "tbl_admin_user_pkey" PRIMARY KEY ("admin_id")
);

-- CreateTable
CREATE TABLE "tbl_admin_session" (
    "admin_session_id" BIGSERIAL NOT NULL,
    "admin_id" BIGINT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "mfa_verified" BOOLEAN NOT NULL DEFAULT false,
    "ip_address" TEXT,
    "user_agent" TEXT,
    "last_activity_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_admin_session_pkey" PRIMARY KEY ("admin_session_id")
);

-- CreateTable
CREATE TABLE "tbl_audit_log" (
    "audit_id" BIGSERIAL NOT NULL,
    "actor_type" "ActorType" NOT NULL,
    "actor_id" BIGINT,
    "action" TEXT NOT NULL,
    "object_type" TEXT,
    "object_id" TEXT,
    "reason" TEXT,
    "metadata" JSONB,
    "ip_address" TEXT,
    "request_id" TEXT,
    "prev_hash" TEXT,
    "entry_hash" TEXT NOT NULL,
    "created_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_audit_log_pkey" PRIMARY KEY ("audit_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_master_phone_e164_key" ON "tbl_user_master"("phone_e164");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_master_email_key" ON "tbl_user_master"("email");

-- CreateIndex
CREATE INDEX "tbl_user_master_account_status_discovery_eligible_idx" ON "tbl_user_master"("account_status", "discovery_eligible");

-- CreateIndex
CREATE INDEX "tbl_otp_request_identifier_created_date_idx" ON "tbl_otp_request"("identifier", "created_date");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_session_refresh_token_hash_key" ON "tbl_user_session"("refresh_token_hash");

-- CreateIndex
CREATE INDEX "tbl_user_session_user_id_revoked_at_idx" ON "tbl_user_session"("user_id", "revoked_at");

-- CreateIndex
CREATE INDEX "tbl_consent_record_user_id_purpose_created_date_idx" ON "tbl_consent_record"("user_id", "purpose", "created_date");

-- CreateIndex
CREATE INDEX "tbl_risk_signal_subject_hash_signal_type_idx" ON "tbl_risk_signal"("subject_hash", "signal_type");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_profile_user_id_key" ON "tbl_user_profile"("user_id");

-- CreateIndex
CREATE INDEX "tbl_user_profile_gender_date_of_birth_idx" ON "tbl_user_profile"("gender", "date_of_birth");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_preference_user_id_key" ON "tbl_user_preference"("user_id");

-- CreateIndex
CREATE INDEX "tbl_user_location_cell_geohash_idx" ON "tbl_user_location_cell"("geohash");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_interest_master_name_key" ON "tbl_interest_master"("name");

-- CreateIndex
CREATE INDEX "tbl_user_interest_interest_id_idx" ON "tbl_user_interest"("interest_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_interest_user_id_interest_id_key" ON "tbl_user_interest"("user_id", "interest_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_prompt_master_prompt_text_key" ON "tbl_prompt_master"("prompt_text");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_prompt_answer_user_id_prompt_id_key" ON "tbl_user_prompt_answer"("user_id", "prompt_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_profile_media_quarantine_key_key" ON "tbl_profile_media"("quarantine_key");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_profile_media_public_key_key" ON "tbl_profile_media"("public_key");

-- CreateIndex
CREATE INDEX "tbl_profile_media_user_id_moderation_status_idx" ON "tbl_profile_media"("user_id", "moderation_status");

-- CreateIndex
CREATE INDEX "tbl_profile_media_moderation_status_created_date_idx" ON "tbl_profile_media"("moderation_status", "created_date");

-- CreateIndex
CREATE INDEX "tbl_user_like_target_user_id_idx" ON "tbl_user_like"("target_user_id");

-- CreateIndex
CREATE INDEX "tbl_user_like_actor_user_id_created_date_idx" ON "tbl_user_like"("actor_user_id", "created_date");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_like_actor_user_id_target_user_id_key" ON "tbl_user_like"("actor_user_id", "target_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_pass_history_actor_user_id_target_user_id_key" ON "tbl_user_pass_history"("actor_user_id", "target_user_id");

-- CreateIndex
CREATE INDEX "tbl_match_master_user_high_id_idx" ON "tbl_match_master"("user_high_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_match_master_user_low_id_user_high_id_key" ON "tbl_match_master"("user_low_id", "user_high_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_conversation_match_id_key" ON "tbl_conversation"("match_id");

-- CreateIndex
CREATE INDEX "tbl_user_block_blocked_user_id_idx" ON "tbl_user_block"("blocked_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_block_blocker_user_id_blocked_user_id_key" ON "tbl_user_block"("blocker_user_id", "blocked_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_report_reference_code_key" ON "tbl_user_report"("reference_code");

-- CreateIndex
CREATE INDEX "tbl_user_report_reported_user_id_idx" ON "tbl_user_report"("reported_user_id");

-- CreateIndex
CREATE INDEX "tbl_user_report_reporter_user_id_created_date_idx" ON "tbl_user_report"("reporter_user_id", "created_date");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_user_report_reporter_user_id_idempotency_key_key" ON "tbl_user_report"("reporter_user_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "tbl_moderation_case_status_priority_due_at_idx" ON "tbl_moderation_case"("status", "priority", "due_at");

-- CreateIndex
CREATE INDEX "tbl_moderation_case_subject_user_id_status_idx" ON "tbl_moderation_case"("subject_user_id", "status");

-- CreateIndex
CREATE INDEX "tbl_enforcement_action_user_id_approval_status_idx" ON "tbl_enforcement_action"("user_id", "approval_status");

-- CreateIndex
CREATE INDEX "tbl_enforcement_action_approval_status_created_date_idx" ON "tbl_enforcement_action"("approval_status", "created_date");

-- CreateIndex
CREATE INDEX "tbl_notification_user_id_created_date_idx" ON "tbl_notification"("user_id", "created_date");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_device_token_token_key" ON "tbl_device_token"("token");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_admin_role_role_key_key" ON "tbl_admin_role"("role_key");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_admin_role_permission_role_id_permission_key_key" ON "tbl_admin_role_permission"("role_id", "permission_key");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_admin_user_email_key" ON "tbl_admin_user"("email");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_admin_session_token_hash_key" ON "tbl_admin_session"("token_hash");

-- CreateIndex
CREATE INDEX "tbl_admin_session_admin_id_idx" ON "tbl_admin_session"("admin_id");

-- CreateIndex
CREATE INDEX "tbl_audit_log_actor_type_actor_id_created_date_idx" ON "tbl_audit_log"("actor_type", "actor_id", "created_date");

-- CreateIndex
CREATE INDEX "tbl_audit_log_object_type_object_id_idx" ON "tbl_audit_log"("object_type", "object_id");

-- CreateIndex
CREATE INDEX "tbl_audit_log_action_created_date_idx" ON "tbl_audit_log"("action", "created_date");

-- AddForeignKey
ALTER TABLE "tbl_user_session" ADD CONSTRAINT "tbl_user_session_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_consent_record" ADD CONSTRAINT "tbl_consent_record_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_profile" ADD CONSTRAINT "tbl_user_profile_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_preference" ADD CONSTRAINT "tbl_user_preference_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_location_cell" ADD CONSTRAINT "tbl_user_location_cell_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_interest" ADD CONSTRAINT "tbl_user_interest_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_interest" ADD CONSTRAINT "tbl_user_interest_interest_id_fkey" FOREIGN KEY ("interest_id") REFERENCES "tbl_interest_master"("interest_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_prompt_answer" ADD CONSTRAINT "tbl_user_prompt_answer_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_prompt_answer" ADD CONSTRAINT "tbl_user_prompt_answer_prompt_id_fkey" FOREIGN KEY ("prompt_id") REFERENCES "tbl_prompt_master"("prompt_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_profile_media" ADD CONSTRAINT "tbl_profile_media_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_like" ADD CONSTRAINT "tbl_user_like_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_like" ADD CONSTRAINT "tbl_user_like_target_user_id_fkey" FOREIGN KEY ("target_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_pass_history" ADD CONSTRAINT "tbl_user_pass_history_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_match_master" ADD CONSTRAINT "tbl_match_master_user_low_id_fkey" FOREIGN KEY ("user_low_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_match_master" ADD CONSTRAINT "tbl_match_master_user_high_id_fkey" FOREIGN KEY ("user_high_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_conversation" ADD CONSTRAINT "tbl_conversation_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "tbl_match_master"("match_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_block" ADD CONSTRAINT "tbl_user_block_blocker_user_id_fkey" FOREIGN KEY ("blocker_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_block" ADD CONSTRAINT "tbl_user_block_blocked_user_id_fkey" FOREIGN KEY ("blocked_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_report" ADD CONSTRAINT "tbl_user_report_reporter_user_id_fkey" FOREIGN KEY ("reporter_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_report" ADD CONSTRAINT "tbl_user_report_reported_user_id_fkey" FOREIGN KEY ("reported_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_user_report" ADD CONSTRAINT "tbl_user_report_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "tbl_moderation_case"("case_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_moderation_case" ADD CONSTRAINT "tbl_moderation_case_subject_user_id_fkey" FOREIGN KEY ("subject_user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_moderation_case" ADD CONSTRAINT "tbl_moderation_case_assigned_admin_id_fkey" FOREIGN KEY ("assigned_admin_id") REFERENCES "tbl_admin_user"("admin_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_enforcement_action" ADD CONSTRAINT "tbl_enforcement_action_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_enforcement_action" ADD CONSTRAINT "tbl_enforcement_action_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "tbl_moderation_case"("case_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_notification" ADD CONSTRAINT "tbl_notification_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_device_token" ADD CONSTRAINT "tbl_device_token_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "tbl_user_master"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_admin_role_permission" ADD CONSTRAINT "tbl_admin_role_permission_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "tbl_admin_role"("role_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_admin_user" ADD CONSTRAINT "tbl_admin_user_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "tbl_admin_role"("role_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tbl_admin_session" ADD CONSTRAINT "tbl_admin_session_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "tbl_admin_user"("admin_id") ON DELETE CASCADE ON UPDATE CASCADE;
