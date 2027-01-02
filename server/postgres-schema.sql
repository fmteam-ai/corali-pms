-- v206 (Red Team RT-02): one-time data changes are recorded here and run once per database. On a database that
-- existed before v206 they were applied by every earlier install: they are recorded as applied WITHOUT running again,
-- so hotel settings edited since are never overwritten by an install.
CREATE TABLE IF NOT EXISTS schema_data_migrations (
 key TEXT PRIMARY KEY,
 applied_at BIGINT NOT NULL,
 how TEXT NOT NULL
);
-- Each key is recorded as already applied only on evidence that the install which ran it happened here: the table it
-- changes existed (climate fee, policy texts, message templates — all pre-v100), or for the v202 flood stop the
-- column v202 added in the same step (alerts.reminded_at). The hotel defaults of init-postgres are recorded per owner
-- by scripts/migrate-core.mjs.
INSERT INTO schema_data_migrations(key,applied_at,how)
 SELECT x.k,(extract(epoch from now())*1000)::bigint,'baseline: applied by the installs before v206'
 FROM (VALUES
   ('schema:climate-fee-per-room-night', to_regclass('public.mandatory_charges') IS NOT NULL),
   ('schema:climate-fee-per-room-night-v52', to_regclass('public.mandatory_charges') IS NOT NULL),
   ('schema:checkin-13-policy-texts', to_regclass('public.booking_policy_texts') IS NOT NULL),
   ('schema:checkin-13-message-templates', to_regclass('public.message_automation_settings') IS NOT NULL),
   ('schema:v202-outbox-flood-stop', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='alerts' AND column_name='reminded_at'))
 ) AS x(k, evidence)
 WHERE x.evidence
ON CONFLICT (key) DO NOTHING;

-- Generated from drizzle/meta/0014_snapshot.json.
-- Hotel Corali PMS PostgreSQL schema.

CREATE TABLE IF NOT EXISTS "automation_runs" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "automation_key" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'queued',
  "message_body" TEXT NOT NULL,
  "scheduled_for" TEXT NOT NULL,
  "created_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "automation_settings" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "checkin_days_before" BIGINT NOT NULL DEFAULT 5,
  "poststay_days_after" BIGINT NOT NULL DEFAULT 2,
  "channels" TEXT NOT NULL DEFAULT 'email',
  "checkin_template" TEXT NOT NULL,
  "review_template" TEXT NOT NULL,
  "templates_json" TEXT NOT NULL DEFAULT '{}',
  "review_url" TEXT NOT NULL DEFAULT '',
  "active" BIGINT NOT NULL DEFAULT 1,
  "updated_at" BIGINT NOT NULL
);

ALTER TABLE "automation_settings" ADD COLUMN IF NOT EXISTS "templates_json" TEXT NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS "balance_reminder_runs" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "balance_cents" BIGINT NOT NULL,
  "payment_link" TEXT,
  "status" TEXT NOT NULL DEFAULT 'queued',
  "scheduled_for" TEXT NOT NULL,
  "created_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "booking_recovery_runs" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "session_id" BIGINT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'queued',
  "message_body" TEXT NOT NULL,
  "created_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "booking_sessions" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "token" TEXT NOT NULL,
  "guest_first_name" TEXT NOT NULL,
  "guest_last_name" TEXT NOT NULL,
  "guest_email" TEXT NOT NULL,
  "guest_phone" TEXT NOT NULL,
  "country" TEXT NOT NULL,
  "check_in" TEXT NOT NULL,
  "check_out" TEXT NOT NULL,
  "guests" BIGINT NOT NULL DEFAULT 1,
  "children" BIGINT NOT NULL DEFAULT 0,
  "child_ages" TEXT NOT NULL DEFAULT '[]',
  "rooms_count" BIGINT NOT NULL DEFAULT 1,
  "room_allocations" TEXT NOT NULL DEFAULT '[]',
  "room_key" TEXT NOT NULL,
  "rate_policy" TEXT NOT NULL DEFAULT 'flexible',
  "payment_gateway" TEXT NOT NULL DEFAULT 'stripe',
  "arrival_time" TEXT NOT NULL DEFAULT '',
  "travel_details" TEXT NOT NULL DEFAULT '',
  "special_requests" TEXT NOT NULL DEFAULT '',
  "luggage_assistance" BIGINT NOT NULL DEFAULT 0,
  "access_acknowledged" BIGINT NOT NULL DEFAULT 0,
  "policy_version" TEXT NOT NULL DEFAULT '2026-09-21',
  "policy_accepted_at" BIGINT,
  "selected_extra_ids" TEXT NOT NULL DEFAULT '[]',
  "room_subtotal_cents" BIGINT NOT NULL,
  "extras_cents" BIGINT NOT NULL DEFAULT 0,
  "charges_cents" BIGINT NOT NULL DEFAULT 0,
  "charge_breakdown" TEXT NOT NULL DEFAULT '[]',
  "total_cents" BIGINT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'started',
  "recovery_due_at" BIGINT NOT NULL,
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);
ALTER TABLE "booking_sessions" ADD COLUMN IF NOT EXISTS "payable_cents" BIGINT;

CREATE TABLE IF NOT EXISTS "bookings" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "guest_name" TEXT NOT NULL,
  "guest_email" TEXT,
  "guest_language" TEXT NOT NULL DEFAULT 'en',
  "room_id" BIGINT,
  "check_in" TEXT NOT NULL,
  "check_out" TEXT NOT NULL,
  "channel" TEXT NOT NULL DEFAULT 'direct',
  "status" TEXT NOT NULL DEFAULT 'confirmed',
  "total_cents" BIGINT NOT NULL DEFAULT 0,
  "balance_cents" BIGINT NOT NULL DEFAULT 0,
  "rate_policy" TEXT NOT NULL DEFAULT 'flexible',
  "cancellation_days" BIGINT NOT NULL DEFAULT 7,
  "created_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "booking_messages" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "sender" TEXT NOT NULL DEFAULT 'guest',
  "body" TEXT NOT NULL,
  "read_at" BIGINT,
  "email_notified" BIGINT NOT NULL DEFAULT 0,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_booking_messages_booking_created" ON "booking_messages" ("booking_id", "created_at");
CREATE INDEX IF NOT EXISTS "idx_booking_messages_owner_unread" ON "booking_messages" ("owner_id", "read_at");

ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "guest_language" TEXT NOT NULL DEFAULT 'en';
ALTER TABLE "booking_sessions" ADD COLUMN IF NOT EXISTS "language" TEXT NOT NULL DEFAULT 'en';

CREATE TABLE IF NOT EXISTS "integration_settings" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "whatsapp_provider" TEXT NOT NULL DEFAULT 'meta_cloud',
  "whatsapp_phone_number_id" TEXT NOT NULL DEFAULT '',
  "whatsapp_business_account_id" TEXT NOT NULL DEFAULT '',
  "whatsapp_connected" BIGINT NOT NULL DEFAULT 0,
  "email_client" TEXT NOT NULL DEFAULT 'internal',
  "external_email_address" TEXT NOT NULL DEFAULT '',
  "smtp_host" TEXT NOT NULL DEFAULT '',
  "smtp_port" BIGINT NOT NULL DEFAULT 587,
  "smtp_username" TEXT NOT NULL DEFAULT '',
  "email_connected" BIGINT NOT NULL DEFAULT 0,
  "updated_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "provider_connections" (
  "owner_id" TEXT NOT NULL,
  "provider_key" TEXT NOT NULL,
  "active" BIGINT NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'configured',
  "settings_json" TEXT NOT NULL DEFAULT '{}',
  "secrets_encrypted" TEXT NOT NULL,
  "last_test_at" BIGINT,
  "last_test_result" TEXT,
  "updated_by" TEXT NOT NULL,
  "updated_at" BIGINT NOT NULL,
  PRIMARY KEY ("owner_id", "provider_key")
);

CREATE TABLE IF NOT EXISTS "provider_connection_audit" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "provider_key" TEXT NOT NULL,
  "actor_id" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "created_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "channel_connections" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "provider_key" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "connection_type" TEXT NOT NULL DEFAULT 'ota',
  "status" TEXT NOT NULL DEFAULT 'planned',
  "capabilities" TEXT NOT NULL DEFAULT '["reservations","rates","availability"]',
  "active" BIGINT NOT NULL DEFAULT 0,
  "connection_method" TEXT NOT NULL DEFAULT 'channel_manager',
  "property_code" TEXT NOT NULL DEFAULT '',
  "provider_endpoint" TEXT NOT NULL DEFAULT '',
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);

ALTER TABLE "channel_connections" ADD COLUMN IF NOT EXISTS "connection_method" TEXT NOT NULL DEFAULT 'channel_manager';
ALTER TABLE "channel_connections" ADD COLUMN IF NOT EXISTS "property_code" TEXT NOT NULL DEFAULT '';
ALTER TABLE "channel_connections" ADD COLUMN IF NOT EXISTS "provider_endpoint" TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS "pricing_seasons" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "start_date" TEXT NOT NULL,
  "end_date" TEXT NOT NULL,
  "double_rate_cents" BIGINT NOT NULL,
  "apartment_rate_cents" BIGINT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "cancellation_policies" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "start_date" TEXT NOT NULL,
  "end_date" TEXT NOT NULL,
  "free_cancellation_days" BIGINT NOT NULL DEFAULT 7,
  "updated_at" BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS "idx_pricing_seasons_owner_dates" ON "pricing_seasons" ("owner_id", "start_date", "end_date");
CREATE INDEX IF NOT EXISTS "idx_cancellation_policies_owner_dates" ON "cancellation_policies" ("owner_id", "start_date", "end_date");

CREATE TABLE IF NOT EXISTS "rate_plans" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "plan_key" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "adjustment_percent" BIGINT NOT NULL DEFAULT 0,
  "payment_policy" TEXT NOT NULL DEFAULT 'flexible',
  "active" BIGINT NOT NULL DEFAULT 1,
  "updated_at" BIGINT NOT NULL DEFAULT 0
);

-- Upgrade rate_plans created by earlier releases without losing its rows.
ALTER TABLE "rate_plans" ADD COLUMN IF NOT EXISTS "plan_key" TEXT;
ALTER TABLE "rate_plans" ADD COLUMN IF NOT EXISTS "updated_at" BIGINT NOT NULL DEFAULT 0;
UPDATE "rate_plans"
SET "plan_key" = CASE
  WHEN LOWER(COALESCE("name", '')) LIKE '%non%' THEN 'non_refundable'
  WHEN LOWER(COALESCE("name", '')) LIKE '%direct%' THEN 'direct_web'
  WHEN LOWER(COALESCE("name", '')) LIKE '%flex%' THEN 'flexible'
  ELSE 'legacy_' || "id"::TEXT
END
WHERE "plan_key" IS NULL OR "plan_key" = '';
ALTER TABLE "rate_plans" ALTER COLUMN "plan_key" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "idx_rate_plans_owner_key" ON "rate_plans" ("owner_id", "plan_key");

CREATE TABLE IF NOT EXISTS "coupons" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "discount_type" TEXT NOT NULL DEFAULT 'percentage',
  "discount_value" BIGINT NOT NULL,
  "applies_to" TEXT NOT NULL DEFAULT 'room_only',
  "valid_from" TEXT NOT NULL,
  "valid_to" TEXT NOT NULL,
  "max_uses" BIGINT,
  "usage_count" BIGINT NOT NULL DEFAULT 0,
  "active" BIGINT NOT NULL DEFAULT 1,
  "created_at" BIGINT NOT NULL
);
ALTER TABLE "coupons" ADD COLUMN IF NOT EXISTS "combinable" BIGINT NOT NULL DEFAULT 1;
ALTER TABLE "coupons" ADD COLUMN IF NOT EXISTS "purpose" TEXT NOT NULL DEFAULT 'general';

CREATE TABLE IF NOT EXISTS "extras" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "price_cents" BIGINT NOT NULL,
  "pricing_mode" TEXT NOT NULL DEFAULT 'per_stay',
  "active" BIGINT NOT NULL DEFAULT 1,
  "sort_order" BIGINT NOT NULL DEFAULT 0,
  "created_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "guest_checkins" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "booking_reference" TEXT,
  "first_name" TEXT NOT NULL,
  "last_name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "arrival_time" TEXT NOT NULL,
  "document_number" TEXT NOT NULL,
  "travel_details" TEXT NOT NULL DEFAULT '',
  "special_requests" TEXT NOT NULL DEFAULT '',
  "luggage_assistance" BIGINT NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'submitted',
  "submitted_at" BIGINT NOT NULL
);
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "owner_id" TEXT;
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "booking_id" BIGINT;
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "document_type" TEXT NOT NULL DEFAULT 'passport';
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "date_of_birth_encrypted" TEXT;
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "birth_month" BIGINT;
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "birth_day" BIGINT;
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "adult_at_submission" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "preferred_language" TEXT NOT NULL DEFAULT 'en';
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "email_marketing_consent" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "whatsapp_marketing_consent" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "marketing_consent_at" BIGINT;
ALTER TABLE "guest_checkins" ADD COLUMN IF NOT EXISTS "marketing_consent_version" TEXT;

CREATE TABLE IF NOT EXISTS "checkin_access_tokens" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "token_hash" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'active',
  "expires_at" BIGINT NOT NULL,
  "used_at" BIGINT,
  "created_by" TEXT NOT NULL,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_checkin_tokens_booking" ON "checkin_access_tokens" ("owner_id", "booking_id", "status");

CREATE TABLE IF NOT EXISTS "booking_manage_tokens" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "token_hash" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'active',
  "expires_at" BIGINT NOT NULL,
  "created_by" TEXT NOT NULL,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_manage_tokens_booking" ON "booking_manage_tokens" ("owner_id", "booking_id", "status");

CREATE TABLE IF NOT EXISTS "public_request_limits" (
  "key_hash" TEXT PRIMARY KEY,
  "attempts" BIGINT NOT NULL DEFAULT 0,
  "window_started_at" BIGINT NOT NULL,
  "blocked_until" BIGINT,
  "updated_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_public_request_limits_updated" ON "public_request_limits" ("updated_at");

CREATE TABLE IF NOT EXISTS "guest_messages" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "direction" TEXT NOT NULL,
  "channel" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "sent_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "housekeeping_tasks" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "room_id" BIGINT NOT NULL,
  "task_type" TEXT NOT NULL DEFAULT 'cleaning',
  "status" TEXT NOT NULL DEFAULT 'todo',
  "assigned_to" TEXT,
  "notes" TEXT,
  "due_at" BIGINT,
  "completed_at" BIGINT
);
ALTER TABLE "housekeeping_tasks" ADD COLUMN IF NOT EXISTS "checklist_json" TEXT NOT NULL DEFAULT '{}';
ALTER TABLE "housekeeping_tasks" ADD COLUMN IF NOT EXISTS "cleaned_by_staff_id" BIGINT;
ALTER TABLE "housekeeping_tasks" ADD COLUMN IF NOT EXISTS "inspection_status" TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE "housekeeping_tasks" ADD COLUMN IF NOT EXISTS "inspected_by_staff_id" BIGINT;
ALTER TABLE "housekeeping_tasks" ADD COLUMN IF NOT EXISTS "inspected_at" BIGINT;
ALTER TABLE "housekeeping_tasks" ADD COLUMN IF NOT EXISTS "inspection_notes" TEXT;

CREATE TABLE IF NOT EXISTS "housekeeping_staff_room_defaults" (
  "owner_id" TEXT NOT NULL,
  "staff_user_id" BIGINT NOT NULL,
  "room_id" BIGINT NOT NULL,
  "created_at" BIGINT NOT NULL,
  PRIMARY KEY ("owner_id", "staff_user_id", "room_id")
);
CREATE INDEX IF NOT EXISTS "idx_housekeeping_defaults_room" ON "housekeeping_staff_room_defaults" ("owner_id", "room_id");

CREATE TABLE IF NOT EXISTS "birthday_message_runs" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "guest_checkin_id" BIGINT NOT NULL,
  "recipient_key" TEXT NOT NULL,
  "birthday_year" BIGINT NOT NULL,
  "coupon_id" BIGINT,
  "email_status" TEXT NOT NULL DEFAULT 'skipped',
  "whatsapp_status" TEXT NOT NULL DEFAULT 'skipped',
  "created_at" BIGINT NOT NULL,
  UNIQUE ("owner_id", "recipient_key", "birthday_year")
);
ALTER TABLE "birthday_message_runs" ADD COLUMN IF NOT EXISTS "recipient_key" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "idx_birthday_run_recipient_year" ON "birthday_message_runs" ("owner_id", "recipient_key", "birthday_year") WHERE "recipient_key" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "mandatory_charges" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "category" TEXT NOT NULL DEFAULT 'extra_charge',
  "amount_cents" BIGINT NOT NULL,
  "calculation_mode" TEXT NOT NULL DEFAULT 'per_booking',
  "valid_from" TEXT,
  "valid_to" TEXT,
  "active" BIGINT NOT NULL DEFAULT 1,
  "created_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "payment_policies" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "full_payment" BIGINT NOT NULL DEFAULT 0,
  "deposit_percent" BIGINT NOT NULL DEFAULT 30,
  "balance_due_days" BIGINT NOT NULL DEFAULT 5,
  "full_payment_days_before_arrival" BIGINT NOT NULL DEFAULT 7,
  "full_payment_window_active" BIGINT NOT NULL DEFAULT 1,
  "reminder_channels" TEXT NOT NULL DEFAULT 'email',
  "active" BIGINT NOT NULL DEFAULT 1,
  "updated_at" BIGINT NOT NULL
);

ALTER TABLE "payment_policies"
  ADD COLUMN IF NOT EXISTS "full_payment_days_before_arrival" BIGINT NOT NULL DEFAULT 7;
ALTER TABLE "payment_policies" ADD COLUMN IF NOT EXISTS "full_payment_window_active" BIGINT NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS "payment_transactions" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "provider" TEXT NOT NULL,
  "provider_reference" TEXT,
  "kind" TEXT NOT NULL DEFAULT 'payment',
  "status" TEXT NOT NULL DEFAULT 'pending',
  "amount_cents" BIGINT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'EUR',
  "created_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "quotes" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "guest_name" TEXT NOT NULL,
  "guest_email" TEXT NOT NULL,
  "room_type" TEXT NOT NULL,
  "check_in" TEXT NOT NULL,
  "check_out" TEXT NOT NULL,
  "total_cents" BIGINT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'held',
  "expires_at" BIGINT NOT NULL,
  "created_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "rate_rules" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "rate_plan_id" BIGINT,
  "room_type" TEXT,
  "starts_on" TEXT NOT NULL,
  "ends_on" TEXT NOT NULL,
  "price_cents" BIGINT,
  "minimum_stay" BIGINT,
  "maximum_stay" BIGINT,
  "cancellation_days" BIGINT NOT NULL DEFAULT 7,
  "cancellation_penalty_percent" BIGINT NOT NULL DEFAULT 100,
  "modification_allowed" BIGINT NOT NULL DEFAULT 1,
  "closed_to_arrival" BIGINT NOT NULL DEFAULT 0,
  "closed_to_departure" BIGINT NOT NULL DEFAULT 0,
  "closed" BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS "rate_widget_settings" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "active" BIGINT NOT NULL DEFAULT 1,
  "position" TEXT NOT NULL DEFAULT 'right',
  "updated_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "reminder_workflows" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "stage" TEXT NOT NULL,
  "trigger_offset_minutes" BIGINT NOT NULL,
  "channels" TEXT NOT NULL DEFAULT 'email',
  "fallback_language" TEXT NOT NULL DEFAULT 'en',
  "template_key" TEXT NOT NULL,
  "active" BIGINT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "revenue_settings" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "member_discount_percent" BIGINT NOT NULL DEFAULT 5,
  "member_rates_active" BIGINT NOT NULL DEFAULT 0,
  "google_hotel_status" TEXT NOT NULL DEFAULT 'not_connected',
  "updated_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "rooms" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "room_type" TEXT NOT NULL,
  "capacity" BIGINT NOT NULL DEFAULT 2,
  "active" BIGINT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS "room_categories" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "name_el" TEXT NOT NULL,
  "name_en" TEXT NOT NULL,
  "description_el" TEXT NOT NULL DEFAULT '',
  "description_en" TEXT NOT NULL DEFAULT '',
  "display_order" BIGINT NOT NULL DEFAULT 0,
  "show_in_booking" BIGINT NOT NULL DEFAULT 1,
  "active" BIGINT NOT NULL DEFAULT 1,
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "room_amenities" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "name_el" TEXT NOT NULL,
  "name_en" TEXT NOT NULL,
  "description_el" TEXT NOT NULL DEFAULT '',
  "description_en" TEXT NOT NULL DEFAULT '',
  "icon" TEXT NOT NULL DEFAULT 'sparkles',
  "amenity_group" TEXT NOT NULL DEFAULT 'comfort',
  "display_order" BIGINT NOT NULL DEFAULT 0,
  "show_on_card" BIGINT NOT NULL DEFAULT 0,
  "active" BIGINT NOT NULL DEFAULT 1,
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "room_amenity_assignments" (
  "room_id" BIGINT NOT NULL,
  "amenity_id" BIGINT NOT NULL,
  PRIMARY KEY ("room_id", "amenity_id")
);

CREATE TABLE IF NOT EXISTS "special_prices" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "starts_on" TEXT NOT NULL,
  "ends_on" TEXT NOT NULL,
  "adjustment_type" TEXT NOT NULL DEFAULT 'percentage',
  "adjustment_value" BIGINT NOT NULL DEFAULT 0,
  "operation" TEXT NOT NULL DEFAULT 'charge',
  "weekdays" TEXT NOT NULL DEFAULT '[]',
  "room_codes" TEXT NOT NULL DEFAULT '[]',
  "rate_plan_keys" TEXT NOT NULL DEFAULT '[]',
  "minimum_stay" BIGINT NOT NULL DEFAULT 1,
  "tied_to_year" BIGINT NOT NULL DEFAULT 1,
  "promotion" BIGINT NOT NULL DEFAULT 0,
  "priority" BIGINT NOT NULL DEFAULT 0,
  "active" BIGINT NOT NULL DEFAULT 1,
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "booking_restrictions" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "starts_on" TEXT NOT NULL,
  "ends_on" TEXT NOT NULL,
  "minimum_stay" BIGINT NOT NULL DEFAULT 1,
  "maximum_stay" BIGINT,
  "closed_arrival_weekdays" TEXT NOT NULL DEFAULT '[]',
  "closed_departure_weekdays" TEXT NOT NULL DEFAULT '[]',
  "room_codes" TEXT NOT NULL DEFAULT '[]',
  "rate_plan_keys" TEXT NOT NULL DEFAULT '[]',
  "priority" BIGINT NOT NULL DEFAULT 0,
  "active" BIGINT NOT NULL DEFAULT 1,
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "pms_sessions" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "token_hash" TEXT NOT NULL,
  "expires_at" BIGINT NOT NULL,
  "created_at" BIGINT NOT NULL,
  "last_seen_at" BIGINT NOT NULL,
  "revoked_at" BIGINT,
  "user_agent" TEXT NOT NULL DEFAULT '',
  "ip_hash" TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS "pms_staff_users" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "username" TEXT NOT NULL,
  "display_name" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "password_hash" TEXT NOT NULL,
  "totp_secret" TEXT NOT NULL,
  "permissions_json" TEXT NOT NULL DEFAULT '{}',
  "active" BIGINT NOT NULL DEFAULT 1,
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL,
  UNIQUE ("owner_id", "username")
);
ALTER TABLE "pms_staff_users" ADD COLUMN IF NOT EXISTS "role" TEXT NOT NULL DEFAULT 'readonly';
ALTER TABLE "pms_staff_users" ADD COLUMN IF NOT EXISTS "totp_confirmed_at" BIGINT;
ALTER TABLE "pms_staff_users" ADD COLUMN IF NOT EXISTS "recovery_codes_json" TEXT NOT NULL DEFAULT '[]';
DO $$ BEGIN
  ALTER TABLE "pms_staff_users" ADD CONSTRAINT "pms_staff_users_role_check"
    CHECK ("role" IN ('owner', 'admin', 'reception', 'housekeeping', 'readonly')) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE "pms_sessions" ADD COLUMN IF NOT EXISTS "staff_user_id" BIGINT;
CREATE INDEX IF NOT EXISTS "idx_staff_sessions" ON "pms_sessions" ("owner_id", "staff_user_id");

CREATE TABLE IF NOT EXISTS "pms_login_attempts" (
  "key_hash" TEXT PRIMARY KEY NOT NULL,
  "attempts" BIGINT NOT NULL DEFAULT 0,
  "window_started_at" BIGINT NOT NULL,
  "blocked_until" BIGINT,
  "updated_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "pms_profiles" (
  "owner_id" TEXT PRIMARY KEY NOT NULL,
  "display_name" TEXT NOT NULL DEFAULT 'Hotel Corali',
  "email" TEXT NOT NULL DEFAULT 'admin@hotelcorali.gr',
  "phone" TEXT NOT NULL DEFAULT '',
  "role" TEXT NOT NULL DEFAULT 'administrator',
  "updated_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "pms_dashboard_notes" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "color" TEXT NOT NULL DEFAULT 'yellow',
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS "pms_notification_reads" (
  "owner_id" TEXT NOT NULL,
  "notification_key" TEXT NOT NULL,
  "read_at" BIGINT NOT NULL,
  PRIMARY KEY ("owner_id", "notification_key")
);

ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "description" TEXT NOT NULL DEFAULT '';
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "base_rate_cents" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "amenities" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "images" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "category_id" BIGINT;
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "operational_status" TEXT NOT NULL DEFAULT 'available';
CREATE TABLE IF NOT EXISTS "reservation_audit" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "actor_id" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "before_json" TEXT NOT NULL,
  "after_json" TEXT NOT NULL,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_reservation_audit_booking" ON "reservation_audit" ("owner_id", "booking_id", "created_at");
CREATE TABLE IF NOT EXISTS "folio_entries" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "entry_type" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "amount_cents" BIGINT NOT NULL,
  "payer" TEXT NOT NULL DEFAULT 'guest',
  "actor_id" TEXT NOT NULL,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_folio_booking" ON "folio_entries" ("owner_id", "booking_id", "created_at");
ALTER TABLE "folio_entries" ADD COLUMN IF NOT EXISTS "payment_method" TEXT;
ALTER TABLE "folio_entries" ADD COLUMN IF NOT EXISTS "receipt_reference" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "idx_folio_payment_reference" ON "folio_entries" ("owner_id", "booking_id", "receipt_reference") WHERE "entry_type" = 'payment' AND "receipt_reference" IS NOT NULL;
ALTER TABLE "housekeeping_tasks" ADD COLUMN IF NOT EXISTS "photo_data" TEXT;
CREATE TABLE IF NOT EXISTS "guest_preferences" (
  "owner_id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "preferences" TEXT NOT NULL DEFAULT '',
  "updated_by" TEXT NOT NULL,
  "updated_at" BIGINT NOT NULL,
  PRIMARY KEY ("owner_id", "email")
);
CREATE TABLE IF NOT EXISTS "balance_payment_links" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "token_hash" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL DEFAULT 'active',
  "expires_at" BIGINT NOT NULL,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_balance_links_booking" ON "balance_payment_links" ("owner_id", "booking_id", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_payment_provider_reference" ON "payment_transactions" ("provider", "provider_reference") WHERE "provider_reference" IS NOT NULL;

ALTER TABLE "booking_sessions" ADD COLUMN IF NOT EXISTS "coupon_code" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "idx_automation_runs_booking_key" ON "automation_runs" ("booking_id", "automation_key");
CREATE INDEX IF NOT EXISTS "idx_automation_runs_owner_status" ON "automation_runs" ("owner_id", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_automation_settings_owner" ON "automation_settings" ("owner_id");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_balance_reminders_booking" ON "balance_reminder_runs" ("booking_id");
CREATE INDEX IF NOT EXISTS "idx_balance_reminders_owner_status" ON "balance_reminder_runs" ("owner_id", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_booking_recovery_session" ON "booking_recovery_runs" ("session_id");
CREATE INDEX IF NOT EXISTS "idx_booking_recovery_owner_status" ON "booking_recovery_runs" ("owner_id", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_booking_sessions_token" ON "booking_sessions" ("token");
CREATE INDEX IF NOT EXISTS "idx_booking_sessions_owner_status_due" ON "booking_sessions" ("owner_id", "status", "recovery_due_at");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_bookings_owner_reference" ON "bookings" ("owner_id", "reference");
CREATE INDEX IF NOT EXISTS "idx_bookings_owner_checkin" ON "bookings" ("owner_id", "check_in");
CREATE INDEX IF NOT EXISTS "idx_bookings_owner_status" ON "bookings" ("owner_id", "status");
CREATE INDEX IF NOT EXISTS "idx_bookings_owner_room_dates" ON "bookings" ("owner_id", "room_id", "check_in", "check_out") WHERE "status" != 'cancelled';
CREATE UNIQUE INDEX IF NOT EXISTS "idx_channel_connections_owner_provider" ON "channel_connections" ("owner_id", "provider_key");
CREATE INDEX IF NOT EXISTS "idx_channel_connections_owner_status" ON "channel_connections" ("owner_id", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_coupons_owner_code" ON "coupons" ("owner_id", "code");
CREATE INDEX IF NOT EXISTS "idx_coupons_owner_active" ON "coupons" ("owner_id", "active");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_extras_owner_code" ON "extras" ("owner_id", "code");
CREATE INDEX IF NOT EXISTS "idx_extras_owner_active" ON "extras" ("owner_id", "active");
CREATE INDEX IF NOT EXISTS "idx_guest_checkins_reference" ON "guest_checkins" ("booking_reference");
CREATE INDEX IF NOT EXISTS "idx_guest_checkins_owner_booking" ON "guest_checkins" ("owner_id", "booking_id");
CREATE INDEX IF NOT EXISTS "idx_messages_booking_sent" ON "guest_messages" ("booking_id", "sent_at");
CREATE INDEX IF NOT EXISTS "idx_housekeeping_owner_status" ON "housekeeping_tasks" ("owner_id", "status");
CREATE INDEX IF NOT EXISTS "idx_mandatory_charges_owner_active" ON "mandatory_charges" ("owner_id", "active");

ALTER TABLE "extras" ADD COLUMN IF NOT EXISTS "name_el" TEXT NOT NULL DEFAULT '';
ALTER TABLE "extras" ADD COLUMN IF NOT EXISTS "name_en" TEXT NOT NULL DEFAULT '';
ALTER TABLE "extras" ADD COLUMN IF NOT EXISTS "description_el" TEXT NOT NULL DEFAULT '';
ALTER TABLE "extras" ADD COLUMN IF NOT EXISTS "description_en" TEXT NOT NULL DEFAULT '';
ALTER TABLE "mandatory_charges" ADD COLUMN IF NOT EXISTS "name_el" TEXT NOT NULL DEFAULT '';
ALTER TABLE "mandatory_charges" ADD COLUMN IF NOT EXISTS "name_en" TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS "idx_payment_policies_owner" ON "payment_policies" ("owner_id");
CREATE INDEX IF NOT EXISTS "idx_payments_booking" ON "payment_transactions" ("booking_id");
CREATE INDEX IF NOT EXISTS "idx_payments_provider_reference" ON "payment_transactions" ("provider", "provider_reference");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_quotes_owner_reference" ON "quotes" ("owner_id", "reference");
CREATE INDEX IF NOT EXISTS "idx_quotes_owner_status_expiry" ON "quotes" ("owner_id", "status", "expires_at");
CREATE INDEX IF NOT EXISTS "idx_rate_plans_owner" ON "rate_plans" ("owner_id");
CREATE INDEX IF NOT EXISTS "idx_rate_rules_owner_dates" ON "rate_rules" ("owner_id", "starts_on", "ends_on");
CREATE INDEX IF NOT EXISTS "idx_room_categories_owner_order" ON "room_categories" ("owner_id", "display_order");
CREATE INDEX IF NOT EXISTS "idx_room_amenities_owner_order" ON "room_amenities" ("owner_id", "display_order");
CREATE INDEX IF NOT EXISTS "idx_special_prices_owner_dates" ON "special_prices" ("owner_id", "starts_on", "ends_on");
CREATE INDEX IF NOT EXISTS "idx_booking_restrictions_owner_dates" ON "booking_restrictions" ("owner_id", "starts_on", "ends_on");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_pms_sessions_token_hash" ON "pms_sessions" ("token_hash");
CREATE INDEX IF NOT EXISTS "idx_pms_sessions_owner_expiry" ON "pms_sessions" ("owner_id", "expires_at");
CREATE INDEX IF NOT EXISTS "idx_pms_dashboard_notes_owner_updated" ON "pms_dashboard_notes" ("owner_id", "updated_at");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_rate_widget_settings_owner" ON "rate_widget_settings" ("owner_id");
CREATE INDEX IF NOT EXISTS "idx_reminder_workflows_owner_stage" ON "reminder_workflows" ("owner_id", "stage");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_revenue_settings_owner" ON "revenue_settings" ("owner_id");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_rooms_owner_code" ON "rooms" ("owner_id", "code");

-- 2027 metadata: additive, safe to apply again to an existing PMS database.
-- Attributes are an object so JSONB containment queries (attributes @> ...) work.
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "attributes" JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "ai_metadata" JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE "rooms" ADD COLUMN IF NOT EXISTS "description_translations" JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE "booking_sessions" ADD COLUMN IF NOT EXISTS "guest_segment" TEXT NOT NULL DEFAULT 'leisure';
ALTER TABLE "booking_sessions" ADD COLUMN IF NOT EXISTS "ai_upsell_logs" JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE "booking_sessions" ADD COLUMN IF NOT EXISTS "device_metadata" JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "checked_in_at" BIGINT;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "checked_out_at" BIGINT;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "guest_phone" TEXT NOT NULL DEFAULT '';
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "guest_country" TEXT NOT NULL DEFAULT '';
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "adults" BIGINT NOT NULL DEFAULT 1;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "children" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "special_requests" TEXT NOT NULL DEFAULT '';
ALTER TABLE "guest_preferences" ADD COLUMN IF NOT EXISTS "ai_guest_summary" TEXT NOT NULL DEFAULT '';
ALTER TABLE "booking_messages" ADD COLUMN IF NOT EXISTS "ai_intent" TEXT;
ALTER TABLE "booking_messages" ADD COLUMN IF NOT EXISTS "ai_sentiment" TEXT NOT NULL DEFAULT 'neutral';
ALTER TABLE "booking_messages" ADD COLUMN IF NOT EXISTS "is_handled_by_ai" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "booking_messages" ADD COLUMN IF NOT EXISTS "external_event_id" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "idx_booking_messages_external_event" ON "booking_messages" ("owner_id", "external_event_id") WHERE "external_event_id" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "mydata_invoice_sync" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "folio_entry_id" BIGINT NOT NULL,
  "mark" TEXT,
  "uid" TEXT,
  "qr_url" TEXT,
  "sync_status" TEXT NOT NULL DEFAULT 'pending',
  "error_log" TEXT,
  "updated_at" BIGINT NOT NULL,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_mydata_invoice_sync_owner_folio" ON "mydata_invoice_sync" ("owner_id", "folio_entry_id");
CREATE INDEX IF NOT EXISTS "idx_rooms_attributes_jsonb" ON "rooms" USING gin ("attributes");
CREATE TABLE IF NOT EXISTS "app_key_fingerprints" (
  "owner_id" TEXT NOT NULL,
  "app_role" TEXT NOT NULL,
  "key_fingerprint" TEXT NOT NULL,
  "updated_at" BIGINT NOT NULL,
  PRIMARY KEY ("owner_id", "app_role")
);
CREATE INDEX IF NOT EXISTS "idx_booking_messages_ai_triage" ON "booking_messages" ("owner_id", "is_handled_by_ai", "read_at") WHERE "read_at" IS NULL;
-- The bookings primary key already indexes id; an additional (id, version) index is unnecessary.

CREATE TABLE IF NOT EXISTS pms_user_audit (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  actor_id BIGINT NOT NULL,
  target_user_id BIGINT NOT NULL,
  action TEXT NOT NULL,
  changes_json TEXT NOT NULL DEFAULT '{}',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pms_user_audit_owner_target ON pms_user_audit(owner_id,target_user_id,created_at);

-- Per-language public booking copy. Existing Greek/English columns remain as fallback.
ALTER TABLE room_categories ADD COLUMN IF NOT EXISTS name_translations_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE room_categories ADD COLUMN IF NOT EXISTS description_translations_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE extras ADD COLUMN IF NOT EXISTS name_translations_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE extras ADD COLUMN IF NOT EXISTS description_translations_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE mandatory_charges ADD COLUMN IF NOT EXISTS name_translations_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE rate_plans ADD COLUMN IF NOT EXISTS name_translations_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE housekeeping_tasks ADD COLUMN IF NOT EXISTS started_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_folio_owner_created ON folio_entries(owner_id,created_at,entry_type);
CREATE INDEX IF NOT EXISTS idx_housekeeping_owner_completed ON housekeeping_tasks(owner_id,completed_at);

-- Scheduled guest communication, separated by event and delivery channel.
CREATE TABLE IF NOT EXISTS message_automation_settings (
 owner_id TEXT PRIMARY KEY,
 enabled BIGINT NOT NULL DEFAULT 0,
 email_enabled BIGINT NOT NULL DEFAULT 1,
 whatsapp_enabled BIGINT NOT NULL DEFAULT 0,
 checkin_days_before BIGINT NOT NULL DEFAULT 3,
 balance_days_before_checkout BIGINT NOT NULL DEFAULT 1,
 review_days_after_checkout BIGINT NOT NULL DEFAULT 2,
 send_hour BIGINT NOT NULL DEFAULT 10,
 review_url TEXT NOT NULL DEFAULT '',
 templates_json TEXT NOT NULL DEFAULT '{}',
 updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS message_deliveries (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 booking_id BIGINT NOT NULL,
 event_key TEXT NOT NULL,
 channel TEXT NOT NULL,
 scheduled_at BIGINT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending',
 attempts BIGINT NOT NULL DEFAULT 0,
 last_error TEXT,
 provider_reference TEXT,
 sent_at BIGINT,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL,
 UNIQUE(owner_id,booking_id,event_key,channel)
);
CREATE INDEX IF NOT EXISTS idx_message_deliveries_due ON message_deliveries(owner_id,status,scheduled_at);
ALTER TABLE balance_payment_links ADD COLUMN IF NOT EXISTS checkout_session_id TEXT;
ALTER TABLE balance_payment_links ADD COLUMN IF NOT EXISTS checkout_url TEXT;
ALTER TABLE balance_payment_links ADD COLUMN IF NOT EXISTS checkout_expires_at BIGINT;
ALTER TABLE balance_payment_links ADD COLUMN IF NOT EXISTS amount_cents BIGINT;
ALTER TABLE balance_payment_links ADD COLUMN IF NOT EXISTS paid_at BIGINT;
ALTER TABLE balance_payment_links ADD COLUMN IF NOT EXISTS token_encrypted TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS whatsapp_opt_in BIGINT NOT NULL DEFAULT 0;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS whatsapp_opt_in BIGINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS automation_access_tokens (
 owner_id TEXT NOT NULL,booking_id BIGINT NOT NULL,kind TEXT NOT NULL,
 token_encrypted TEXT NOT NULL,expires_at BIGINT NOT NULL,
 PRIMARY KEY(owner_id,booking_id,kind)
);
ALTER TABLE message_automation_settings ADD COLUMN IF NOT EXISTS events_json TEXT NOT NULL DEFAULT '{"confirmation":true,"checkin":true,"balance":true,"review":false}';
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS email_marketing_opt_in BIGINT NOT NULL DEFAULT 0;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS email_marketing_opt_in BIGINT NOT NULL DEFAULT 0;

-- Staff notifications (direct bookings, OTA changes, housekeeping alerts). Guest messages and arrivals are derived at read time.
CREATE TABLE IF NOT EXISTS pms_notifications (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 kind TEXT NOT NULL,
 title_el TEXT NOT NULL,
 title_en TEXT NOT NULL,
 link TEXT NOT NULL DEFAULT '/pms',
 created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pms_notifications_owner_created ON pms_notifications(owner_id,created_at DESC);
-- v206: home-page action items already notified (one bell notification each; again only after it was resolved).
CREATE TABLE IF NOT EXISTS pms_action_alerts (
 owner_id TEXT NOT NULL,
 key TEXT NOT NULL,
 level TEXT NOT NULL,
 text TEXT NOT NULL,
 link TEXT NOT NULL,
 first_at BIGINT NOT NULL,
 last_seen_at BIGINT NOT NULL,
 resolved_at BIGINT,
 PRIMARY KEY (owner_id, key)
);
CREATE INDEX IF NOT EXISTS idx_bookings_owner_phone ON bookings(owner_id,guest_phone);

-- Unified administrative and security audit trail (who, from where, what, before/after).
CREATE TABLE IF NOT EXISTS audit_logs (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 user_id BIGINT,
 action TEXT NOT NULL,
 entity_name TEXT NOT NULL,
 entity_id TEXT,
 payload_before JSONB,
 payload_after JSONB,
 ip_address TEXT NOT NULL DEFAULT '',
 user_agent TEXT NOT NULL DEFAULT '',
 created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_owner_created ON audit_logs(owner_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_owner_user ON audit_logs(owner_id,user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_owner_entity ON audit_logs(owner_id,entity_name,created_at DESC);

-- Folio v2: per-night accommodation rates, charge categories and billing details per payer.
CREATE TABLE IF NOT EXISTS booking_nightly_rates (
 owner_id TEXT NOT NULL,
 booking_id BIGINT NOT NULL,
 stay_date TEXT NOT NULL,
 amount_cents BIGINT NOT NULL,
 original_cents BIGINT NOT NULL,
 payer TEXT NOT NULL DEFAULT 'guest',
 updated_by TEXT NOT NULL DEFAULT 'system',
 updated_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id, booking_id, stay_date)
);
ALTER TABLE folio_entries ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT 'other';
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS folio_initialized_at BIGINT;
CREATE TABLE IF NOT EXISTS booking_payers (
 owner_id TEXT NOT NULL,
 booking_id BIGINT NOT NULL,
 payer_type TEXT NOT NULL,
 name TEXT NOT NULL DEFAULT '',
 vat_number TEXT NOT NULL DEFAULT '',
 tax_office TEXT NOT NULL DEFAULT '',
 address TEXT NOT NULL DEFAULT '',
 email TEXT NOT NULL DEFAULT '',
 updated_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id, booking_id, payer_type)
);

-- Identity-data retention and personal birthday offers.
ALTER TABLE guest_checkins ADD COLUMN IF NOT EXISTS identity_purged_at BIGINT;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS restricted_email TEXT;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS minimum_age BIGINT;
CREATE INDEX IF NOT EXISTS idx_guest_checkins_owner_email ON guest_checkins(owner_id,lower(email));
ALTER TABLE guest_preferences ADD COLUMN IF NOT EXISTS dietary TEXT NOT NULL DEFAULT '';
ALTER TABLE guest_preferences ADD COLUMN IF NOT EXISTS allergies TEXT NOT NULL DEFAULT '';
ALTER TABLE guest_preferences ADD COLUMN IF NOT EXISTS tags TEXT NOT NULL DEFAULT '';

-- The specification forbids storing photos: clear any legacy housekeeping photo data.
UPDATE housekeeping_tasks SET photo_data=NULL WHERE photo_data IS NOT NULL;

-- Direct-website discount shown against the standard rate (PMS → Rates).
ALTER TABLE revenue_settings ADD COLUMN IF NOT EXISTS direct_discount_percent BIGINT NOT NULL DEFAULT 5;
ALTER TABLE revenue_settings ADD COLUMN IF NOT EXISTS direct_discount_active BIGINT NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS idx_booking_sessions_coupon ON booking_sessions(owner_id,coupon_code) WHERE coupon_code IS NOT NULL;

-- Saved payment method for automatic balance collection (Stripe off-session), and collection attempts.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_provider TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_customer_ref TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_method_ref TEXT;
CREATE TABLE IF NOT EXISTS balance_collection_attempts (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 booking_id BIGINT NOT NULL,
 amount_cents BIGINT NOT NULL,
 status TEXT NOT NULL,
 provider_reference TEXT,
 error TEXT,
 created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_balance_attempts_booking ON balance_collection_attempts(owner_id,booking_id,created_at DESC);

-- Tax documents sent to AADE myDATA (receipts 11.2, invoices 2.1) with sequential numbering and a retry queue.
CREATE TABLE IF NOT EXISTS fiscal_series (
 owner_id TEXT NOT NULL,
 series TEXT NOT NULL,
 invoice_type TEXT NOT NULL,
 last_number BIGINT NOT NULL DEFAULT 0,
 PRIMARY KEY (owner_id, series, invoice_type)
);
CREATE TABLE IF NOT EXISTS fiscal_documents (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 booking_id BIGINT NOT NULL,
 payer TEXT NOT NULL,
 invoice_type TEXT NOT NULL,
 series TEXT NOT NULL,
 aa BIGINT NOT NULL,
 issue_date TEXT NOT NULL,
 buckets_json TEXT NOT NULL,
 payments_json TEXT NOT NULL DEFAULT '[]',
 document_json TEXT NOT NULL,
 total_cents BIGINT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending',
 mark TEXT,
 uid TEXT,
 qr_url TEXT,
 cancellation_mark TEXT,
 attempts BIGINT NOT NULL DEFAULT 0,
 last_error TEXT,
 next_attempt_at BIGINT,
 environment TEXT NOT NULL DEFAULT 'dev',
 created_by TEXT NOT NULL,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL,
 UNIQUE (owner_id, series, invoice_type, aa)
);
CREATE INDEX IF NOT EXISTS idx_fiscal_documents_booking ON fiscal_documents(owner_id,booking_id);
CREATE INDEX IF NOT EXISTS idx_fiscal_documents_queue ON fiscal_documents(owner_id,status,next_attempt_at);

-- Channel manager: room type mapping, availability outbox and OTA reservation import.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS external_reservation_id TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS external_channel TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_external ON bookings(owner_id,external_channel,external_reservation_id,room_id) WHERE external_reservation_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS channel_room_mappings (
 owner_id TEXT NOT NULL,
 room_type TEXT NOT NULL,
 external_room_type_id TEXT NOT NULL,
 updated_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id, room_type)
);
CREATE TABLE IF NOT EXISTS channel_sync_outbox (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 date_from TEXT NOT NULL,
 date_to TEXT NOT NULL,
 reason TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'pending',
 attempts BIGINT NOT NULL DEFAULT 0,
 last_error TEXT,
 next_attempt_at BIGINT NOT NULL DEFAULT 0,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channel_outbox_due ON channel_sync_outbox(owner_id,status,next_attempt_at);
CREATE TABLE IF NOT EXISTS channel_import_log (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 revision_id TEXT NOT NULL,
 status TEXT NOT NULL,
 booking_ids TEXT NOT NULL DEFAULT '[]',
 error TEXT,
 created_at BIGINT NOT NULL,
 UNIQUE (owner_id, revision_id)
);

-- Decisions on rule-based dynamic pricing suggestions (approved ones become special prices).
CREATE TABLE IF NOT EXISTS pricing_suggestion_decisions (
 owner_id TEXT NOT NULL,
 suggestion_key TEXT NOT NULL,
 decision TEXT NOT NULL,
 special_price_id BIGINT,
 decided_by TEXT NOT NULL,
 decided_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id, suggestion_key)
);

-- Social media: posts with a human approval gate, and inbound Facebook/Instagram messages (DM-to-booking).
CREATE TABLE IF NOT EXISTS social_posts (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 channels TEXT NOT NULL DEFAULT '[]',
 caption TEXT NOT NULL,
 image_url TEXT NOT NULL DEFAULT '',
 link_url TEXT NOT NULL DEFAULT '',
 scheduled_at BIGINT NOT NULL,
 status TEXT NOT NULL DEFAULT 'draft',
 created_by BIGINT NOT NULL,
 approved_by BIGINT,
 approved_at BIGINT,
 results_json TEXT NOT NULL DEFAULT '{}',
 attempts BIGINT NOT NULL DEFAULT 0,
 published_at BIGINT,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_social_posts_due ON social_posts(owner_id,status,scheduled_at);
CREATE TABLE IF NOT EXISTS social_messages (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 platform TEXT NOT NULL,
 sender_id TEXT NOT NULL,
 direction TEXT NOT NULL,
 body TEXT NOT NULL,
 external_id TEXT,
 status TEXT NOT NULL DEFAULT 'new',
 sent_by BIGINT,
 created_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_social_messages_external ON social_messages(owner_id,external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_social_messages_thread ON social_messages(owner_id,platform,sender_id,created_at);

-- v48: birthday code stay-date rules (allowed stay window and excluded periods, e.g. 07-20 → 08-20)
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS stay_from TEXT;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS stay_to TEXT;
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS blackout_json TEXT NOT NULL DEFAULT '[]';
CREATE TABLE IF NOT EXISTS birthday_settings (
 owner_id TEXT PRIMARY KEY,
 discount_percent BIGINT NOT NULL DEFAULT 10,
 valid_days BIGINT NOT NULL DEFAULT 60,
 stay_from TEXT,
 stay_to TEXT,
 blackout_json TEXT NOT NULL DEFAULT '[]',
 updated_by BIGINT,
 updated_at BIGINT NOT NULL
);

-- v48: maintenance notices. Never deleted: resolution adds timestamped metadata so management keeps the full history.
CREATE TABLE IF NOT EXISTS maintenance_notices (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 housekeeping_task_id BIGINT,
 severity TEXT NOT NULL DEFAULT 'minor' CHECK (severity IN ('minor','major','out_of_order')),
 description TEXT NOT NULL,
 reported_by BIGINT,
 reported_at BIGINT NOT NULL,
 status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
 resolved_by BIGINT,
 resolved_at BIGINT,
 resolution_notes TEXT,
 labor_hours NUMERIC(6,2),
 cost_cents BIGINT,
 vendor_reference TEXT,
 post_repair_state TEXT CHECK (post_repair_state IS NULL OR post_repair_state IN ('clean','dirty')),
 CHECK (status='open' OR (resolved_at IS NOT NULL AND resolution_notes IS NOT NULL AND length(trim(resolution_notes))>0))
);
CREATE INDEX IF NOT EXISTS idx_maintenance_notices_open ON maintenance_notices(owner_id,room_id) WHERE status='open';
CREATE INDEX IF NOT EXISTS idx_maintenance_notices_history ON maintenance_notices(owner_id,reported_at DESC);
CREATE TABLE IF NOT EXISTS maintenance_notice_photos (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 notice_id BIGINT NOT NULL REFERENCES maintenance_notices(id),
 mime TEXT NOT NULL,
 data_base64 TEXT NOT NULL,
 byte_size BIGINT NOT NULL,
 uploaded_by BIGINT,
 created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_maintenance_photos_notice ON maintenance_notice_photos(owner_id,notice_id);
CREATE OR REPLACE FUNCTION corali_keep_maintenance_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'maintenance history is append-only; resolve notices instead of deleting them';
END;
$$;
DROP TRIGGER IF EXISTS trg_maintenance_notices_no_delete ON maintenance_notices;
CREATE TRIGGER trg_maintenance_notices_no_delete BEFORE DELETE ON maintenance_notices FOR EACH ROW EXECUTE PROCEDURE corali_keep_maintenance_history();
DROP TRIGGER IF EXISTS trg_maintenance_photos_no_delete ON maintenance_notice_photos;
CREATE TRIGGER trg_maintenance_photos_no_delete BEFORE DELETE ON maintenance_notice_photos FOR EACH ROW EXECUTE PROCEDURE corali_keep_maintenance_history();

-- v48: arrival instructions (per mode/hub templates) and transfer ordering
CREATE TABLE IF NOT EXISTS arrival_settings (
 owner_id TEXT PRIMARY KEY,
 settings_json TEXT NOT NULL DEFAULT '{}',
 updated_by BIGINT,
 updated_at BIGINT NOT NULL
);
ALTER TABLE guest_checkins ADD COLUMN IF NOT EXISTS arrival_mode TEXT;
ALTER TABLE guest_checkins ADD COLUMN IF NOT EXISTS arrival_hub TEXT;
CREATE TABLE IF NOT EXISTS transfer_requests (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 booking_id BIGINT NOT NULL,
 guest_checkin_id BIGINT,
 arrival_mode TEXT NOT NULL,
 arrival_hub TEXT NOT NULL,
 vehicle_key TEXT NOT NULL,
 vehicle_name TEXT NOT NULL,
 passengers BIGINT NOT NULL,
 price_cents BIGINT NOT NULL,
 arrival_time TEXT,
 travel_details TEXT,
 folio_entry_id BIGINT,
 status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','confirmed','cancelled')),
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transfer_requests_booking ON transfer_requests(owner_id,booking_id);

-- v48: guest messaging pipeline (72h pre-arrival, welcome, pre-departure) and post-stay review shield
ALTER TABLE message_automation_settings ADD COLUMN IF NOT EXISTS tripadvisor_url TEXT NOT NULL DEFAULT '';
ALTER TABLE message_automation_settings ADD COLUMN IF NOT EXISTS pre_arrival_hour BIGINT NOT NULL DEFAULT 15;
ALTER TABLE message_automation_settings ADD COLUMN IF NOT EXISTS welcome_hour BIGINT NOT NULL DEFAULT 16;
ALTER TABLE message_automation_settings ADD COLUMN IF NOT EXISTS pre_departure_hour BIGINT NOT NULL DEFAULT 18;
CREATE TABLE IF NOT EXISTS review_requests (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 booking_id BIGINT NOT NULL,
 token_hash TEXT NOT NULL UNIQUE,
 token_encrypted TEXT NOT NULL,
 expires_at BIGINT NOT NULL,
 rating BIGINT CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
 route TEXT CHECK (route IS NULL OR route IN ('public','private')),
 comment TEXT,
 contact_ok BIGINT NOT NULL DEFAULT 0,
 public_clicked TEXT,
 status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','rated','feedback','resolved')),
 created_at BIGINT NOT NULL,
 rated_at BIGINT,
 resolved_by BIGINT,
 resolved_at BIGINT,
 resolution_notes TEXT,
 UNIQUE(owner_id,booking_id)
);
CREATE INDEX IF NOT EXISTS idx_review_requests_status ON review_requests(owner_id,status,rated_at DESC);

-- v48: revenue strategy analytics (pace & pickup, channel net yield, competitor rates)
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancelled_at BIGINT;
CREATE OR REPLACE FUNCTION corali_booking_cancelled_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'cancelled' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'cancelled') AND NEW.cancelled_at IS NULL THEN
    NEW.cancelled_at := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  ELSIF NEW.status <> 'cancelled' THEN
    NEW.cancelled_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_bookings_cancelled_at ON bookings;
CREATE TRIGGER trg_bookings_cancelled_at BEFORE INSERT OR UPDATE OF status ON bookings FOR EACH ROW EXECUTE PROCEDURE corali_booking_cancelled_at();
CREATE INDEX IF NOT EXISTS idx_bookings_pace ON bookings(owner_id,check_in,check_out);
CREATE TABLE IF NOT EXISTS channel_commissions (
 owner_id TEXT NOT NULL,
 channel TEXT NOT NULL,
 commission_percent NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (commission_percent BETWEEN 0 AND 60),
 payment_fee_percent NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (payment_fee_percent BETWEEN 0 AND 20),
 updated_by BIGINT,
 updated_at BIGINT NOT NULL,
 PRIMARY KEY(owner_id,channel)
);
CREATE TABLE IF NOT EXISTS competitors (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 name TEXT NOT NULL,
 website TEXT NOT NULL DEFAULT '',
 source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','api')),
 api_url TEXT NOT NULL DEFAULT '',
 active BIGINT NOT NULL DEFAULT 1,
 last_fetch_at BIGINT,
 last_fetch_error TEXT,
 created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS competitor_rates (
 owner_id TEXT NOT NULL,
 competitor_id BIGINT NOT NULL REFERENCES competitors(id) ON DELETE CASCADE,
 stay_date TEXT NOT NULL,
 rate_cents BIGINT,
 previous_rate_cents BIGINT,
 sold_out BIGINT NOT NULL DEFAULT 0,
 source TEXT NOT NULL DEFAULT 'manual',
 captured_at BIGINT NOT NULL,
 PRIMARY KEY(owner_id,competitor_id,stay_date)
);

-- v48: DM-to-booking drafts with live availability (reviewed and sent by reception)
ALTER TABLE social_messages ADD COLUMN IF NOT EXISTS suggested_reply TEXT;
ALTER TABLE social_messages ADD COLUMN IF NOT EXISTS stay_request_json TEXT;
-- v144: WhatsApp guest messages in the same inbox (the guest's WhatsApp profile name)
ALTER TABLE social_messages ADD COLUMN IF NOT EXISTS sender_name TEXT;
-- v148: e-mail notifications (PMS → Συνδέσεις → «Εισερχόμενα email», IMAP): where the automation cron left off
CREATE TABLE IF NOT EXISTS mail_inbox_state (
 owner_id TEXT PRIMARY KEY,
 uid_validity BIGINT NOT NULL DEFAULT 0,
 last_uid BIGINT NOT NULL DEFAULT 0,
 checked_at BIGINT NOT NULL DEFAULT 0,
 last_error TEXT
);

-- v49: payment terms per rate plan (cancellation policy) and booking policy texts per language
ALTER TABLE rate_plans ADD COLUMN IF NOT EXISTS deposit_percent BIGINT; -- its CHECK: see «v206: PostgreSQL 10» at the end
ALTER TABLE rate_plans ADD COLUMN IF NOT EXISTS balance_mode TEXT NOT NULL DEFAULT 'general';
ALTER TABLE rate_plans ADD COLUMN IF NOT EXISTS balance_days_before BIGINT;
ALTER TABLE rate_plans ADD COLUMN IF NOT EXISTS full_prepayment BIGINT NOT NULL DEFAULT 0;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS balance_charge_days BIGINT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS balance_charge_days BIGINT;
CREATE TABLE IF NOT EXISTS booking_policy_texts (
 owner_id TEXT PRIMARY KEY,
 texts_json TEXT NOT NULL DEFAULT '{}',
 updated_by BIGINT,
 updated_at BIGINT NOT NULL
);
-- The Greek climate crisis resilience fee is charged per room per night, never per booking.
-- v206 (RT-02): one-time — never again on a database where it ran (an owner's later edit stays).
-- R23 L1: the bare «κλιματ» / 'climate' match below would also catch «Κλιματισμός» / 'Climate control', but it cannot
-- fire on existing data: the baseline at the top records this key whenever mandatory_charges already existed, so it
-- runs only on a fresh database, where mandatory_charges is still empty.
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_data_migrations WHERE key='schema:climate-fee-per-room-night') THEN
UPDATE mandatory_charges SET calculation_mode='per_room_night'
 WHERE calculation_mode='per_booking' AND (category IN ('climate_resilience','climate_tax') OR name ILIKE '%climate%' OR name ILIKE '%κλιματ%' OR COALESCE(name_el,'') ILIKE '%κλιματ%' OR COALESCE(name_en,'') ILIKE '%climate%');
INSERT INTO schema_data_migrations(key,applied_at,how) VALUES ('schema:climate-fee-per-room-night',(extract(epoch from now())*1000)::bigint,'applied');
END IF; END $$;

-- v49: room photos uploaded from the PMS (served publicly to the booking engine) and per-user dashboard layout
CREATE TABLE IF NOT EXISTS room_photos (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
 mime TEXT NOT NULL,
 data_base64 TEXT NOT NULL,
 byte_size BIGINT NOT NULL,
 sort_order BIGINT NOT NULL DEFAULT 0,
 created_by BIGINT,
 created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_room_photos_room ON room_photos(owner_id,room_id,sort_order);
CREATE TABLE IF NOT EXISTS pms_dashboard_layouts (
 owner_id TEXT NOT NULL,
 staff_user_id BIGINT NOT NULL,
 layout_json TEXT NOT NULL,
 updated_at BIGINT NOT NULL,
 PRIMARY KEY(owner_id,staff_user_id)
);
ALTER TABLE room_amenities ADD COLUMN IF NOT EXISTS name_translations_json TEXT NOT NULL DEFAULT '{}';

-- v50: season prices (nightly price per period for all rooms, a room type or specific rooms), managed in PMS → Pricing
ALTER TABLE "rate_rules" ADD COLUMN IF NOT EXISTS "name" TEXT NOT NULL DEFAULT '';
ALTER TABLE "rate_rules" ADD COLUMN IF NOT EXISTS "room_codes" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "rate_rules" ADD COLUMN IF NOT EXISTS "weekdays" TEXT NOT NULL DEFAULT '[]';
ALTER TABLE "rate_rules" ADD COLUMN IF NOT EXISTS "active" BIGINT NOT NULL DEFAULT 1;
ALTER TABLE "rate_rules" ADD COLUMN IF NOT EXISTS "updated_at" BIGINT NOT NULL DEFAULT 0;

-- v51: minimum stay per room category (room type): all-year value and per-period values, checked on the check-in date
CREATE TABLE IF NOT EXISTS "min_stay_rules" (
  "id" BIGSERIAL PRIMARY KEY NOT NULL,
  "owner_id" TEXT NOT NULL,
  "room_type" TEXT,
  "starts_on" TEXT,
  "ends_on" TEXT,
  "min_nights" BIGINT NOT NULL DEFAULT 1,
  "active" BIGINT NOT NULL DEFAULT 1,
  "updated_at" BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS "idx_min_stay_rules_owner" ON "min_stay_rules" ("owner_id", "room_type");

-- v52: the climate resilience fee match above missed Greek capitals on C-locale databases; match common spellings explicitly.
-- v206 (RT-02): one-time — never again on a database where it ran (an owner's later edit stays).
-- R23 L1: the bare «κλιματ» / 'climate' match below (κλιματ|climate) would also catch «Κλιματισμός» / 'Climate control', but it cannot
-- fire on existing data: the baseline at the top records this key whenever mandatory_charges already existed, so it
-- runs only on a fresh database, where mandatory_charges is still empty.
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_data_migrations WHERE key='schema:climate-fee-per-room-night-v52') THEN
UPDATE mandatory_charges SET calculation_mode='per_room_night'
 WHERE calculation_mode<>'per_room_night' AND (
   COALESCE(name,'')||' '||COALESCE(name_el,'')||' '||COALESCE(name_en,'')||' '||COALESCE(name_translations_json,'') ~* '(κλιματ|Κλιματ|ΚΛΙΜΑΤ|ανθεκτικ|Ανθεκτικ|ΑΝΘΕΚΤΙΚ|climate|resilience)');
INSERT INTO schema_data_migrations(key,applied_at,how) VALUES ('schema:climate-fee-per-room-night-v52',(extract(epoch from now())*1000)::bigint,'applied');
END IF; END $$;

-- v52: databases created before sticky-note colours existed kept the old pms_dashboard_notes table (CREATE TABLE IF NOT EXISTS
-- never adds columns); add them explicitly so the dashboard notes load.
ALTER TABLE "pms_dashboard_notes" ADD COLUMN IF NOT EXISTS "color" TEXT NOT NULL DEFAULT 'yellow';
ALTER TABLE "pms_dashboard_notes" ADD COLUMN IF NOT EXISTS "created_at" BIGINT NOT NULL DEFAULT 0;

-- Promotions (VikBooking-style special prices): guest-facing text, last-minute / early-booking windows,
-- arrival within the period, rounding and per-length value overrides.
ALTER TABLE special_prices ADD COLUMN IF NOT EXISTS promotion_text_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE special_prices ADD COLUMN IF NOT EXISTS last_minute_days BIGINT;
ALTER TABLE special_prices ADD COLUMN IF NOT EXISTS min_advance_days BIGINT;
ALTER TABLE special_prices ADD COLUMN IF NOT EXISTS checkin_in_season BIGINT NOT NULL DEFAULT 0;
ALTER TABLE special_prices ADD COLUMN IF NOT EXISTS round_integer BIGINT NOT NULL DEFAULT 0;
ALTER TABLE special_prices ADD COLUMN IF NOT EXISTS nights_overrides_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '';
ALTER TABLE coupons ADD COLUMN IF NOT EXISTS updated_at BIGINT;
-- v60: offers choose which other discounts they combine with (1 = yes, 0 = the guest gets the better of the two).
ALTER TABLE special_prices ADD COLUMN IF NOT EXISTS combine_offers BIGINT NOT NULL DEFAULT 1;
ALTER TABLE special_prices ADD COLUMN IF NOT EXISTS combine_plan BIGINT NOT NULL DEFAULT 1;
ALTER TABLE special_prices ADD COLUMN IF NOT EXISTS combine_direct BIGINT NOT NULL DEFAULT 1;
ALTER TABLE special_prices ADD COLUMN IF NOT EXISTS combine_coupons BIGINT NOT NULL DEFAULT 1;
-- v61: Stripe "Authorization" payment type — the hold to capture or release from the reservation.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS stripe_authorization_ref TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS stripe_authorized_cents BIGINT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS stripe_authorized_at BIGINT;
-- v61: free-cancellation days per rate plan (NULL = the general cancellation policy of the period), carried to the booking.
ALTER TABLE rate_plans ADD COLUMN IF NOT EXISTS cancellation_days BIGINT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS cancellation_days BIGINT;
-- v62: after a failed automatic balance charge the guest gets a payment link with a 48-hour deadline; unpaid → cancelled.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS balance_deadline_at BIGINT;
-- v63: triggered guest messages (payment problem, cancellation) carry their details (reason, refund, deadline).
ALTER TABLE message_deliveries ADD COLUMN IF NOT EXISTS payload_json TEXT NOT NULL DEFAULT '{}';
-- v63: partly refundable rate plans — share of the amount paid that is refunded when cancelled in time (NULL = 100%).
ALTER TABLE rate_plans ADD COLUMN IF NOT EXISTS refund_percent BIGINT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS refund_percent BIGINT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS refund_percent BIGINT;
-- v64: the "Partly refundable" rate plan is always listed in Payment policy (inactive until switched on there).
INSERT INTO rate_plans(owner_id,plan_key,name,adjustment_percent,payment_policy,active,deposit_percent,balance_mode,full_prepayment,cancellation_days,refund_percent,updated_at)
SELECT DISTINCT owner_id,'partly_refundable','Partly refundable',-5,'flexible',0,50,'general',0,30,50,0 FROM rate_plans
ON CONFLICT (owner_id,plan_key) DO NOTHING;
-- v65: AI help for guest messages — automatic replies are marked, and the switch lives with the automation settings.
ALTER TABLE booking_messages ADD COLUMN IF NOT EXISTS ai_generated BIGINT NOT NULL DEFAULT 0;
ALTER TABLE message_automation_settings ADD COLUMN IF NOT EXISTS ai_auto_reply BIGINT NOT NULL DEFAULT 0;
-- v69: Corali TV — a welcome screen per room (TV stick + kiosk browser, or a guest's phone via QR). The secret link is
-- the token; the screen shows only the current guest's first name, never other booking data.
CREATE TABLE IF NOT EXISTS tv_settings (
 owner_id TEXT PRIMARY KEY,
 settings_json TEXT NOT NULL DEFAULT '{}',
 updated_by BIGINT,
 updated_at BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS tv_screens (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 token TEXT NOT NULL UNIQUE,
 wifi_ssid TEXT NOT NULL DEFAULT '',
 wifi_password TEXT NOT NULL DEFAULT '',
 active BIGINT NOT NULL DEFAULT 1,
 last_seen_at BIGINT,
 created_at BIGINT NOT NULL,
 UNIQUE(owner_id, room_id)
);

-- v72: check-in is from 13:00 (welcome letter). Saved copies of the default policy texts and message templates follow.
-- v206 (RT-02): one-time — never again on a database where it ran (an owner's later edit stays).
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_data_migrations WHERE key='schema:checkin-13-policy-texts') THEN
UPDATE booking_policy_texts SET texts_json=replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(texts_json,'Check-in is from 15:00','Check-in is from 13:00'),'Το check-in ξεκινά στις 15:00','Το check-in ξεκινά στις 13:00'),'L’enregistrement commence à 15h00','L’enregistrement commence à 13h00'),'Check-in ist ab 15:00 Uhr','Check-in ist ab 13:00 Uhr'),'Il check-in è dalle 15:00','Il check-in è dalle 13:00'),'La entrada es a partir de las 15:00','La entrada es a partir de las 13:00'),'Check-in από τις 15:00','Check-in από τις 13:00'),'Check-in from 15:00','Check-in from 13:00'),'Arrivée à partir de 15h00','Arrivée à partir de 13h00'),'Check-in ab 15:00 Uhr','Check-in ab 13:00 Uhr'),'Check-in dalle 15:00','Check-in dalle 13:00'),'Entrada a partir de las 15:00','Entrada a partir de las 13:00') WHERE texts_json LIKE '%15:00%' OR texts_json LIKE '%15h00%';
INSERT INTO schema_data_migrations(key,applied_at,how) VALUES ('schema:checkin-13-policy-texts',(extract(epoch from now())*1000)::bigint,'applied');
END IF; END $$;
-- v206 (RT-02): one-time — never again on a database where it ran (an owner's later edit stays).
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_data_migrations WHERE key='schema:checkin-13-message-templates') THEN
UPDATE message_automation_settings SET templates_json=replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(templates_json,'Check-in is from 15:00','Check-in is from 13:00'),'Το check-in ξεκινά στις 15:00','Το check-in ξεκινά στις 13:00'),'L’enregistrement commence à 15h00','L’enregistrement commence à 13h00'),'Check-in ist ab 15:00 Uhr','Check-in ist ab 13:00 Uhr'),'Il check-in è dalle 15:00','Il check-in è dalle 13:00'),'La entrada es a partir de las 15:00','La entrada es a partir de las 13:00'),'Check-in από τις 15:00','Check-in από τις 13:00'),'Check-in from 15:00','Check-in from 13:00'),'Arrivée à partir de 15h00','Arrivée à partir de 13h00'),'Check-in ab 15:00 Uhr','Check-in ab 13:00 Uhr'),'Check-in dalle 15:00','Check-in dalle 13:00'),'Entrada a partir de las 15:00','Entrada a partir de las 13:00') WHERE templates_json LIKE '%15:00%' OR templates_json LIKE '%15h00%';
INSERT INTO schema_data_migrations(key,applied_at,how) VALUES ('schema:checkin-13-message-templates',(extract(epoch from now())*1000)::bigint,'applied');
END IF; END $$;

-- v79: Corali TV app setup. Staff create a 6-digit code per room in PMS → Corali TV; the TV app exchanges it once for
-- the room's screen link. Only a SHA-256 of the code is stored; it expires after 30 minutes.
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS setup_code_hash TEXT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS setup_expires_at BIGINT;

-- v80: Corali TV power through Shelly Cloud smart plugs. The cloud key is stored encrypted (PMS_DOCUMENT_KEY).
-- power_auto_state is the last state the automation decided (it only acts when that decision changes, so a manual
-- switch from PMS stays until the next arrival/departure); power_state is the last command actually sent.
CREATE TABLE IF NOT EXISTS tv_power_settings (
 owner_id TEXT PRIMARY KEY,
 settings_json TEXT NOT NULL DEFAULT '{}',
 auth_key_encrypted TEXT NOT NULL DEFAULT '',
 updated_by BIGINT,
 updated_at BIGINT NOT NULL DEFAULT 0
);
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS power_device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS power_channel BIGINT NOT NULL DEFAULT 0;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS power_auto_state BIGINT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS power_state BIGINT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS power_changed_at BIGINT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS power_error TEXT NOT NULL DEFAULT '';

-- v81: messages from reception to the guest's TV (one or more rooms). Each room has its own expiry and "seen"
-- (the guest pressed OK on the TV). Urgent messages bring the Corali TV app to the front.
CREATE TABLE IF NOT EXISTS tv_messages (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 body_json TEXT NOT NULL,
 urgent BIGINT NOT NULL DEFAULT 0,
 created_by BIGINT,
 created_at BIGINT NOT NULL,
 cancelled_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_tv_messages_owner_created ON tv_messages(owner_id, created_at);
CREATE TABLE IF NOT EXISTS tv_message_rooms (
 message_id BIGINT NOT NULL REFERENCES tv_messages(id) ON DELETE CASCADE,
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 expires_at BIGINT NOT NULL,
 seen_at BIGINT,
 PRIMARY KEY(message_id, room_id)
);
CREATE INDEX IF NOT EXISTS idx_tv_message_rooms_room ON tv_message_rooms(owner_id, room_id, expires_at);

-- v82: optional photo on a TV message (JPEG/PNG/WebP resized in the browser; served only to the screens it was sent to).
ALTER TABLE tv_messages ADD COLUMN IF NOT EXISTS image_mime TEXT;
ALTER TABLE tv_messages ADD COLUMN IF NOT EXISTS image_base64 TEXT;
ALTER TABLE tv_messages ADD COLUMN IF NOT EXISTS theme TEXT NOT NULL DEFAULT 'standard';

-- v83: optional sound when a message appears on the TV (on by default).
ALTER TABLE tv_messages ADD COLUMN IF NOT EXISTS sound BIGINT NOT NULL DEFAULT 1;

-- v84: urgent messages can turn the TV on (Corali TV app wakes the screen; a Shelly plug powers / power-cycles a TV in standby).
ALTER TABLE tv_messages ADD COLUMN IF NOT EXISTS wake BIGINT NOT NULL DEFAULT 0;

-- v85: requests from the guest's TV to reception (Corali TV → "Requests"): do not disturb, cleaning, towels, call me…
-- Do not disturb is also a room state (tv_screens.dnd_since), shown in Housekeeping and cleared at check-out.
CREATE TABLE IF NOT EXISTS tv_requests (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 booking_id BIGINT,
 kind TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'open',
 created_at BIGINT NOT NULL,
 handled_at BIGINT,
 handled_by BIGINT
);
CREATE INDEX IF NOT EXISTS idx_tv_requests_owner_status ON tv_requests(owner_id, status, created_at);
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS dnd_since BIGINT;

-- v88: Channex review. OTA bookings that could not be given a room keep their room type, so they still reduce the
-- availability sent to the OTAs (no second sale of the same room).
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS external_room_type TEXT;
-- Last channel-sync run (shown in PMS → Integrations; a run older than a few minutes means the cron stopped).
CREATE TABLE IF NOT EXISTS channel_sync_state (
 owner_id TEXT PRIMARY KEY,
 last_run_at BIGINT,
 last_ok_at BIGINT,
 last_error TEXT
);

-- v89: stop sell. A booking restriction can close a period for sale (booking engine and OTAs). Restrictions (min stay,
-- stop sell, closed to arrival/departure) are sent to Channex per mapped rate plan; the last values sent are kept so
-- only changed dates go out.
ALTER TABLE booking_restrictions ADD COLUMN IF NOT EXISTS stop_sell BIGINT NOT NULL DEFAULT 0;
ALTER TABLE channel_room_mappings ADD COLUMN IF NOT EXISTS external_rate_plan_id TEXT;
CREATE TABLE IF NOT EXISTS channel_restriction_state (
 owner_id TEXT NOT NULL,
 rate_plan_id TEXT NOT NULL,
 date TEXT NOT NULL,
 values_json TEXT NOT NULL,
 PRIMARY KEY (owner_id, rate_plan_id, date)
);

-- v90: transfer requests from the TV carry destination / day / time / people; TV channels live in tv_settings.
ALTER TABLE tv_requests ADD COLUMN IF NOT EXISTS details_json TEXT;

-- v90: housekeeping linen & towel changes during a stay (every N nights) with a daily reminder, and what was done.
CREATE TABLE IF NOT EXISTS housekeeping_service_settings (
 owner_id TEXT PRIMARY KEY,
 sheets_every BIGINT NOT NULL DEFAULT 3,
 towels_every BIGINT NOT NULL DEFAULT 2,
 reminder_hour BIGINT NOT NULL DEFAULT 9,
 last_reminder_date TEXT,
 updated_at BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS housekeeping_service_done (
 owner_id TEXT NOT NULL,
 booking_id BIGINT NOT NULL,
 service TEXT NOT NULL,
 date TEXT NOT NULL,
 room_id BIGINT,
 done_by BIGINT,
 done_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id, booking_id, service, date)
);

-- v94: messages between reception and housekeeping (mobile page /hk). to_staff_id NULL = every housekeeper.
CREATE TABLE IF NOT EXISTS "hk_messages" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "direction" TEXT NOT NULL,
  "from_staff_id" BIGINT NOT NULL,
  "to_staff_id" BIGINT,
  "room_id" BIGINT,
  "body" TEXT NOT NULL,
  "created_at" BIGINT NOT NULL,
  "read_at" BIGINT
);
CREATE INDEX IF NOT EXISTS "idx_hk_messages_owner_time" ON "hk_messages" ("owner_id", "created_at" DESC);

-- v95: Corali Staff app. Role "staff" (phone app only); specialties (team + app sections); shifts; Web Push.
ALTER TABLE "pms_staff_users" DROP CONSTRAINT IF EXISTS "pms_staff_users_role_check";
ALTER TABLE "pms_staff_users" ADD CONSTRAINT "pms_staff_users_role_check"
  CHECK ("role" IN ('owner', 'admin', 'reception', 'housekeeping', 'readonly', 'staff')) NOT VALID;
CREATE TABLE IF NOT EXISTS "staff_specialties" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "color" TEXT NOT NULL DEFAULT '#2a7d8f',
  "modules_json" TEXT NOT NULL DEFAULT '[]',
  "sort" INTEGER NOT NULL DEFAULT 0,
  "active" SMALLINT NOT NULL DEFAULT 1,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_staff_specialties_owner" ON "staff_specialties" ("owner_id", "active", "sort");
CREATE TABLE IF NOT EXISTS "staff_user_specialties" (
  "owner_id" TEXT NOT NULL,
  "staff_user_id" BIGINT NOT NULL,
  "specialty_id" BIGINT NOT NULL,
  PRIMARY KEY ("owner_id", "staff_user_id", "specialty_id")
);
CREATE TABLE IF NOT EXISTS "staff_shifts" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "staff_user_id" BIGINT NOT NULL,
  "date" TEXT NOT NULL,
  "start_time" TEXT NOT NULL,
  "end_time" TEXT NOT NULL,
  "specialty_id" BIGINT,
  "note" TEXT NOT NULL DEFAULT '',
  "created_by" BIGINT,
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_staff_shifts_owner_date" ON "staff_shifts" ("owner_id", "date");
CREATE INDEX IF NOT EXISTS "idx_staff_shifts_user_date" ON "staff_shifts" ("owner_id", "staff_user_id", "date");
ALTER TABLE "hk_messages" ADD COLUMN IF NOT EXISTS "to_specialty_id" BIGINT;
CREATE TABLE IF NOT EXISTS "push_vapid" (
  "owner_id" TEXT PRIMARY KEY,
  "public_key" TEXT NOT NULL,
  "private_key" TEXT NOT NULL,
  "created_at" BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS "push_subscriptions" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "staff_user_id" BIGINT NOT NULL,
  "endpoint" TEXT NOT NULL UNIQUE,
  "p256dh" TEXT NOT NULL,
  "auth" TEXT NOT NULL,
  "kinds_json" TEXT NOT NULL DEFAULT '[]',
  "lang" TEXT NOT NULL DEFAULT 'el',
  "user_agent" TEXT NOT NULL DEFAULT '',
  "created_at" BIGINT NOT NULL,
  "last_sent_at" BIGINT,
  "failures" INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS "idx_push_subscriptions_user" ON "push_subscriptions" ("owner_id", "staff_user_id");

-- v98: structured guest preferences (pillow, bed, floor, extra pillows/blankets, baby cot, arrival time, drink, occasion).
ALTER TABLE "guest_preferences" ADD COLUMN IF NOT EXISTS "prefs_json" TEXT NOT NULL DEFAULT '{}';

-- v98: guest orders (services, late check-out, room upgrade) from "My booking" / online check-in, confirmed by reception.
CREATE TABLE IF NOT EXISTS "guest_orders" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "kind" TEXT NOT NULL,
  "extra_id" BIGINT,
  "room_type" TEXT,
  "title_el" TEXT NOT NULL,
  "title_guest" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 1,
  "amount_cents" BIGINT NOT NULL,
  "service_date" TEXT,
  "service_time" TEXT,
  "note" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'pending',
  "source" TEXT NOT NULL DEFAULT 'manage',
  "decline_reason" TEXT NOT NULL DEFAULT '',
  "folio_entry_id" BIGINT,
  "handled_by" BIGINT,
  "handled_at" BIGINT,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_guest_orders_owner_status" ON "guest_orders" ("owner_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "idx_guest_orders_booking" ON "guest_orders" ("owner_id", "booking_id");
-- v98: a new defect goes to the maintenance person on shift (Corali Staff alert to them).
ALTER TABLE maintenance_notices ADD COLUMN IF NOT EXISTS assigned_to BIGINT;
-- v206 (owner decision 30/11/2026): an owner / admin may sign off a blocking defect they reported themselves, with a
-- written reason; the override is kept on the notice (and in the audit history with the request).
ALTER TABLE maintenance_notices ADD COLUMN IF NOT EXISTS second_review_override_reason TEXT;
ALTER TABLE "guest_orders" ADD COLUMN IF NOT EXISTS "lang" TEXT NOT NULL DEFAULT 'en';

-- v101: guest portal. Hotel departments (bar, restaurant, spa…) with their services/products and prices; guests order
-- or book them in "My booking" and the amount goes straight to the folio. Messages from the hotel to all guests in the
-- hotel or to one booking (news, offers, happy hour), optionally per department.
CREATE TABLE IF NOT EXISTS "hotel_departments" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "name_el" TEXT NOT NULL,
  "name_en" TEXT NOT NULL DEFAULT '',
  "description_el" TEXT NOT NULL DEFAULT '',
  "description_en" TEXT NOT NULL DEFAULT '',
  "icon" TEXT NOT NULL DEFAULT 'bell',
  "mode" TEXT NOT NULL DEFAULT 'order',
  "open_from" TEXT NOT NULL DEFAULT '08:00',
  "open_to" TEXT NOT NULL DEFAULT '22:00',
  "capacity" INTEGER NOT NULL DEFAULT 1,
  "active" INTEGER NOT NULL DEFAULT 1,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "deleted_at" BIGINT,
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_hotel_departments_owner" ON "hotel_departments" ("owner_id", "sort_order");
CREATE TABLE IF NOT EXISTS "department_items" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "department_id" BIGINT NOT NULL,
  "name_el" TEXT NOT NULL,
  "name_en" TEXT NOT NULL DEFAULT '',
  "description_el" TEXT NOT NULL DEFAULT '',
  "description_en" TEXT NOT NULL DEFAULT '',
  "price_cents" BIGINT NOT NULL,
  "duration_min" INTEGER NOT NULL DEFAULT 0,
  "active" INTEGER NOT NULL DEFAULT 1,
  "sort_order" INTEGER NOT NULL DEFAULT 0,
  "deleted_at" BIGINT,
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_department_items_dept" ON "department_items" ("owner_id", "department_id", "sort_order");
CREATE TABLE IF NOT EXISTS "department_orders" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "booking_id" BIGINT NOT NULL,
  "department_id" BIGINT NOT NULL,
  "item_id" BIGINT NOT NULL,
  "mode" TEXT NOT NULL,
  "title_el" TEXT NOT NULL,
  "title_guest" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 1,
  "amount_cents" BIGINT NOT NULL,
  "service_date" TEXT,
  "service_time" TEXT,
  "end_time" TEXT,
  "note" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'placed',
  "lang" TEXT NOT NULL DEFAULT 'en',
  "folio_entry_id" BIGINT,
  "cancel_reason" TEXT NOT NULL DEFAULT '',
  "handled_by" BIGINT,
  "handled_at" BIGINT,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_department_orders_owner" ON "department_orders" ("owner_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "idx_department_orders_booking" ON "department_orders" ("owner_id", "booking_id");
CREATE INDEX IF NOT EXISTS "idx_department_orders_slot" ON "department_orders" ("owner_id", "department_id", "service_date") WHERE "mode" = 'appointment' AND "status" <> 'cancelled';
CREATE TABLE IF NOT EXISTS "guest_announcements" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "department_id" BIGINT,
  "booking_id" BIGINT,
  "kind" TEXT NOT NULL DEFAULT 'info',
  "title_el" TEXT NOT NULL DEFAULT '',
  "title_en" TEXT NOT NULL DEFAULT '',
  "body_el" TEXT NOT NULL DEFAULT '',
  "body_en" TEXT NOT NULL DEFAULT '',
  "starts_at" BIGINT NOT NULL,
  "ends_at" BIGINT,
  "created_by" BIGINT,
  "deleted_at" BIGINT,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_guest_announcements_owner" ON "guest_announcements" ("owner_id", "starts_at");

-- v102: virtual access card (Apple / Google Wallet). One card per booking (sent the day before arrival, valid until
-- check-out time) or issued by hand to a visitor; opens the room and the listed hotel areas (gym…). Door readers ask
-- /api/access/verify; every answer is logged. The whole feature can be switched off in the PMS.
CREATE TABLE IF NOT EXISTS "access_card_settings" (
  "owner_id" TEXT PRIMARY KEY,
  "settings_json" TEXT NOT NULL DEFAULT '{}',
  "wallet_json" TEXT NOT NULL DEFAULT '{}',
  "wallet_secrets_encrypted" TEXT,
  "reader_key_hash" TEXT,
  "updated_at" BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS "access_cards" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'booking',
  "booking_id" BIGINT,
  "room_id" BIGINT,
  "holder_name" TEXT NOT NULL,
  "email" TEXT NOT NULL DEFAULT '',
  "lang" TEXT NOT NULL DEFAULT 'en',
  "zones_json" TEXT NOT NULL DEFAULT '[]',
  "valid_from" BIGINT NOT NULL,
  "valid_until" BIGINT NOT NULL,
  "until_locked" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'active',
  "revoked_at" BIGINT,
  "revoked_reason" TEXT NOT NULL DEFAULT '',
  "serial" TEXT NOT NULL,
  "token_hash" TEXT NOT NULL,
  "token_encrypted" TEXT NOT NULL,
  "sent_at" BIGINT,
  "send_error" TEXT NOT NULL DEFAULT '',
  "last_used_at" BIGINT,
  "created_by" TEXT NOT NULL DEFAULT 'system',
  "created_at" BIGINT NOT NULL,
  "updated_at" BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "idx_access_cards_token" ON "access_cards" ("token_hash");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_access_cards_serial" ON "access_cards" ("owner_id", "serial");
CREATE UNIQUE INDEX IF NOT EXISTS "idx_access_cards_booking" ON "access_cards" ("owner_id", "booking_id") WHERE "booking_id" IS NOT NULL AND "status" = 'active';
CREATE INDEX IF NOT EXISTS "idx_access_cards_owner" ON "access_cards" ("owner_id", "valid_until");
CREATE TABLE IF NOT EXISTS "access_card_events" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "card_id" BIGINT,
  "zone" TEXT NOT NULL,
  "room" TEXT NOT NULL DEFAULT '',
  "allowed" INTEGER NOT NULL,
  "reason" TEXT NOT NULL,
  "reader" TEXT NOT NULL DEFAULT '',
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_access_card_events_owner" ON "access_card_events" ("owner_id", "created_at");

-- v104: actions the PMS AI assistant proposes; they run only when a staff member with the right permission approves.
CREATE TABLE IF NOT EXISTS "assistant_actions" (
  "id" BIGSERIAL PRIMARY KEY,
  "owner_id" TEXT NOT NULL,
  "proposed_for" BIGINT NOT NULL,
  "type" TEXT NOT NULL,
  "payload_json" TEXT NOT NULL,
  "summary_el" TEXT NOT NULL,
  "summary_en" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "result" TEXT NOT NULL DEFAULT '',
  "decided_by" BIGINT,
  "decided_at" BIGINT,
  "created_at" BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_assistant_actions_owner" ON "assistant_actions" ("owner_id", "status", "created_at");
-- v104: the hotel's own photo for the digital key (cut to the Apple strip and the Google hero sizes, PNG base64).
ALTER TABLE access_card_settings ADD COLUMN IF NOT EXISTS wallet_images_json TEXT;
-- v107: Channex webhook (booking events start a sync at once) with a PMS-made secret link; rates go to Channex.
ALTER TABLE channel_sync_state ADD COLUMN IF NOT EXISTS webhook_token_hash TEXT;
ALTER TABLE channel_sync_state ADD COLUMN IF NOT EXISTS webhook_token_encrypted TEXT;
ALTER TABLE channel_sync_state ADD COLUMN IF NOT EXISTS last_webhook_at BIGINT;

-- v107: open API. Keys (only their SHA-256 is kept) with scopes; outgoing webhooks signed with a per-hook secret.
CREATE TABLE IF NOT EXISTS api_keys (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 name TEXT NOT NULL,
 prefix TEXT NOT NULL UNIQUE,
 key_hash TEXT NOT NULL,
 scopes_json TEXT NOT NULL DEFAULT '[]',
 created_by TEXT NOT NULL,
 created_at BIGINT NOT NULL,
 last_used_at BIGINT,
 revoked_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_api_keys_owner ON api_keys(owner_id,created_at DESC);
CREATE TABLE IF NOT EXISTS api_webhooks (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 url TEXT NOT NULL,
 events_json TEXT NOT NULL DEFAULT '[]',
 secret_encrypted TEXT NOT NULL,
 active BIGINT NOT NULL DEFAULT 1,
 created_by TEXT NOT NULL,
 created_at BIGINT NOT NULL,
 last_ok_at BIGINT,
 last_error TEXT
);
CREATE TABLE IF NOT EXISTS api_webhook_deliveries (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 webhook_id BIGINT NOT NULL,
 event TEXT NOT NULL,
 payload_json TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending',
 attempts BIGINT NOT NULL DEFAULT 0,
 next_at BIGINT NOT NULL,
 response_status BIGINT,
 last_error TEXT,
 created_at BIGINT NOT NULL,
 sent_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_api_webhook_deliveries_due ON api_webhook_deliveries(owner_id,status,next_at);
CREATE INDEX IF NOT EXISTS idx_api_webhook_deliveries_hook ON api_webhook_deliveries(owner_id,webhook_id,id DESC);
-- What the webhooks last reported per booking, and how far folio entries were read (a new hook starts at the current moment).
CREATE TABLE IF NOT EXISTS api_booking_state (
 owner_id TEXT NOT NULL,
 booking_id BIGINT NOT NULL,
 status TEXT NOT NULL,
 fingerprint TEXT NOT NULL,
 PRIMARY KEY(owner_id,booking_id)
);
CREATE TABLE IF NOT EXISTS api_event_cursor (
 owner_id TEXT PRIMARY KEY,
 folio_entry_id BIGINT NOT NULL DEFAULT 0,
 seeded_at BIGINT
);

-- v107: automatic pricing within the hotel's limits. Applied prices are one-night room-type season prices marked
-- source='auto' (hidden from the season list; a manual one-night price for the type always wins).
ALTER TABLE rate_rules ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual';
CREATE INDEX IF NOT EXISTS idx_rate_rules_owner_source ON rate_rules(owner_id,source);
CREATE TABLE IF NOT EXISTS auto_pricing_settings (
 owner_id TEXT PRIMARY KEY,
 settings_json TEXT NOT NULL,
 updated_at BIGINT NOT NULL,
 last_run_at BIGINT,
 last_summary TEXT
);
CREATE TABLE IF NOT EXISTS auto_price_days (
 owner_id TEXT NOT NULL,
 room_type TEXT NOT NULL,
 stay_date TEXT NOT NULL,
 base_cents BIGINT NOT NULL,
 price_cents BIGINT NOT NULL,
 occupancy_pct BIGINT NOT NULL,
 reasons TEXT NOT NULL DEFAULT '',
 PRIMARY KEY(owner_id,room_type,stay_date)
);

-- v108: room air conditioners on a Shelly relay (e.g. 1PM Gen4) — power only while a guest is checked in, plus manual
-- on/off from the PMS (held while the room's occupancy is unchanged; 3 hours for an empty room).
CREATE TABLE IF NOT EXISTS room_ac_devices (
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 device_id TEXT NOT NULL,
 channel BIGINT NOT NULL DEFAULT 0,
 state BIGINT,
 changed_at BIGINT,
 error TEXT NOT NULL DEFAULT '',
 override_on BIGINT,
 override_occupied BIGINT,
 override_until BIGINT,
 override_by TEXT,
 updated_at BIGINT NOT NULL,
 PRIMARY KEY(owner_id,room_id)
);
ALTER TABLE room_ac_devices ADD COLUMN IF NOT EXISTS presence_device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE room_ac_devices ADD COLUMN IF NOT EXISTS presence_now BIGINT;
ALTER TABLE room_ac_devices ADD COLUMN IF NOT EXISTS presence_seen_at BIGINT;
ALTER TABLE room_ac_devices ADD COLUMN IF NOT EXISTS presence_checked_at BIGINT;
ALTER TABLE room_ac_devices ADD COLUMN IF NOT EXISTS occupied BIGINT;
-- Short-lived provider tokens (e.g. Tuya Cloud access token), encrypted.
CREATE TABLE IF NOT EXISTS provider_tokens (
 owner_id TEXT NOT NULL,
 provider_key TEXT NOT NULL,
 token_encrypted TEXT NOT NULL,
 expires_at BIGINT NOT NULL,
 PRIMARY KEY(owner_id,provider_key)
);

-- v109: Corali TV AI assistant (voice through the remote's microphone). The conversation belongs to the stay
-- (removed when another stay uses the room); proposals run only after the guest presses Confirm on the TV.
CREATE TABLE IF NOT EXISTS tv_assistant_messages (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 booking_id BIGINT NOT NULL,
 day TEXT NOT NULL,
 role TEXT NOT NULL,
 content TEXT NOT NULL,
 action_id BIGINT,
 created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tv_assistant_messages_booking ON tv_assistant_messages(owner_id,booking_id,id);
CREATE INDEX IF NOT EXISTS idx_tv_assistant_messages_room ON tv_assistant_messages(owner_id,room_id);
CREATE TABLE IF NOT EXISTS tv_assistant_actions (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 booking_id BIGINT NOT NULL,
 payload_json TEXT NOT NULL,
 summary TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending',
 result TEXT NOT NULL DEFAULT '',
 created_at BIGINT NOT NULL,
 decided_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_tv_assistant_actions_booking ON tv_assistant_actions(owner_id,booking_id,id);

-- v112: room temperature / humidity sensors (Tuya Wi-Fi) with three alerts: damp room, A/C not cooling / heating
-- with a guest in, low battery.
CREATE TABLE IF NOT EXISTS room_climate (
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 device_id TEXT NOT NULL,
 temp NUMERIC(5,1),
 humidity BIGINT,
 battery BIGINT,
 read_at BIGINT,
 checked_at BIGINT,
 error TEXT NOT NULL DEFAULT '',
 humid_since BIGINT,
 hot_since BIGINT,
 alerted_humid_at BIGINT,
 alerted_temp_at BIGINT,
 alerted_battery_at BIGINT,
 updated_at BIGINT NOT NULL,
 PRIMARY KEY(owner_id,room_id)
);

-- v113: guest app (installable "My booking") — Web Push subscriptions per booking (removed after check-out).
CREATE TABLE IF NOT EXISTS guest_push_subscriptions (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 booking_id BIGINT NOT NULL,
 endpoint TEXT NOT NULL UNIQUE,
 p256dh TEXT NOT NULL,
 auth TEXT NOT NULL,
 lang TEXT NOT NULL DEFAULT 'en',
 created_at BIGINT NOT NULL,
 last_sent_at BIGINT,
 failures INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_guest_push_booking ON guest_push_subscriptions(owner_id,booking_id);

-- v114: partner businesses (bars, restaurants, fast food, car rentals …). Added in the PMS; each has its own
-- partner app (/partner) to manage orders, its catalogue and offers (offers need the hotel's approval). Guests see
-- them in "My booking" and order; payment is at the business (cash / POS) or with a payment link it sends. The hotel
-- keeps a commission per business.
CREATE TABLE IF NOT EXISTS partners (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 name TEXT NOT NULL,
 category TEXT NOT NULL DEFAULT 'other',
 description_el TEXT NOT NULL DEFAULT '',
 description_en TEXT NOT NULL DEFAULT '',
 phone TEXT NOT NULL DEFAULT '',
 email TEXT NOT NULL DEFAULT '',
 address TEXT NOT NULL DEFAULT '',
 website TEXT NOT NULL DEFAULT '',
 menu_url TEXT NOT NULL DEFAULT '',
 hours TEXT NOT NULL DEFAULT '',
 delivery BIGINT NOT NULL DEFAULT 0,
 pickup BIGINT NOT NULL DEFAULT 1,
 accepts_cash BIGINT NOT NULL DEFAULT 1,
 accepts_pos BIGINT NOT NULL DEFAULT 1,
 accepts_link BIGINT NOT NULL DEFAULT 0,
 commission_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
 logo_data TEXT,
 active BIGINT NOT NULL DEFAULT 1,
 sort_order BIGINT NOT NULL DEFAULT 0,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL,
 deleted_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_partners_owner ON partners(owner_id,active);
CREATE TABLE IF NOT EXISTS partner_items (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 partner_id BIGINT NOT NULL,
 section TEXT NOT NULL DEFAULT '',
 name_el TEXT NOT NULL DEFAULT '',
 name_en TEXT NOT NULL DEFAULT '',
 description TEXT NOT NULL DEFAULT '',
 price_cents BIGINT NOT NULL,
 active BIGINT NOT NULL DEFAULT 1,
 sort_order BIGINT NOT NULL DEFAULT 0,
 updated_at BIGINT NOT NULL,
 deleted_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_partner_items ON partner_items(owner_id,partner_id);
CREATE TABLE IF NOT EXISTS partner_offers (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 partner_id BIGINT NOT NULL,
 title_el TEXT NOT NULL DEFAULT '',
 title_en TEXT NOT NULL DEFAULT '',
 body_el TEXT NOT NULL DEFAULT '',
 body_en TEXT NOT NULL DEFAULT '',
 discount_percent NUMERIC(5,2),
 code TEXT,
 starts_on TEXT NOT NULL,
 ends_on TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending',
 reject_reason TEXT NOT NULL DEFAULT '',
 decided_by BIGINT,
 decided_at BIGINT,
 created_by BIGINT,
 created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_partner_offers ON partner_offers(owner_id,status,partner_id);
CREATE TABLE IF NOT EXISTS partner_users (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 partner_id BIGINT NOT NULL,
 email TEXT NOT NULL,
 display_name TEXT NOT NULL DEFAULT '',
 password_hash TEXT NOT NULL,
 active BIGINT NOT NULL DEFAULT 1,
 last_login_at BIGINT,
 created_at BIGINT NOT NULL,
 UNIQUE(owner_id,email)
);
CREATE TABLE IF NOT EXISTS partner_sessions (
 token_hash TEXT PRIMARY KEY,
 owner_id TEXT NOT NULL,
 partner_user_id BIGINT NOT NULL,
 expires_at BIGINT NOT NULL,
 created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS partner_orders (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 partner_id BIGINT NOT NULL,
 booking_id BIGINT NOT NULL,
 items_json TEXT NOT NULL,
 subtotal_cents BIGINT NOT NULL,
 discount_cents BIGINT NOT NULL DEFAULT 0,
 offer_id BIGINT,
 code TEXT,
 total_cents BIGINT NOT NULL,
 commission_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
 commission_cents BIGINT NOT NULL DEFAULT 0,
 fulfilment TEXT NOT NULL,
 wanted_at TEXT NOT NULL DEFAULT '',
 note TEXT NOT NULL DEFAULT '',
 pay_method TEXT NOT NULL,
 payment_link TEXT NOT NULL DEFAULT '',
 paid BIGINT NOT NULL DEFAULT 0,
 status TEXT NOT NULL DEFAULT 'placed',
 partner_note TEXT NOT NULL DEFAULT '',
 lang TEXT NOT NULL DEFAULT 'en',
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_partner_orders_partner ON partner_orders(owner_id,partner_id,status,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_partner_orders_booking ON partner_orders(owner_id,booking_id);
CREATE TABLE IF NOT EXISTS partner_push_subscriptions (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 partner_user_id BIGINT NOT NULL,
 endpoint TEXT NOT NULL UNIQUE,
 p256dh TEXT NOT NULL,
 auth TEXT NOT NULL,
 created_at BIGINT NOT NULL,
 failures INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE partner_offers ADD COLUMN IF NOT EXISTS guests_only BIGINT NOT NULL DEFAULT 1;
-- Guest pass: a business checks that a visitor is a hotel guest (QR / 6-digit code that changes every minute) and
-- records the use of a hotel-guests offer (counts for the commission report).
CREATE TABLE IF NOT EXISTS partner_redemptions (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 partner_id BIGINT NOT NULL,
 booking_id BIGINT NOT NULL,
 offer_id BIGINT,
 amount_cents BIGINT,
 commission_cents BIGINT NOT NULL DEFAULT 0,
 partner_user_id BIGINT,
 created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_partner_redemptions ON partner_redemptions(owner_id,partner_id,created_at DESC);
-- Uses per booking (NULL = as often as wanted during the stay).
ALTER TABLE partner_offers ADD COLUMN IF NOT EXISTS max_uses BIGINT DEFAULT 1;
-- Optional daily hours of an offer (e.g. happy hour 18:00–20:00); empty = all day.
ALTER TABLE partner_offers ADD COLUMN IF NOT EXISTS time_from TEXT NOT NULL DEFAULT '';
ALTER TABLE partner_offers ADD COLUMN IF NOT EXISTS time_to TEXT NOT NULL DEFAULT '';
-- The whole partner feature is switched on in PMS → Partner businesses (off by default): while off, guests see no
-- partners and the partner app does not sign in.
CREATE TABLE IF NOT EXISTS partner_settings (
 owner_id TEXT PRIMARY KEY,
 enabled INTEGER NOT NULL DEFAULT 0,
 updated_at BIGINT NOT NULL DEFAULT 0
);
-- Prepared for a later "Partners" tab on Corali TV (and partner offers in the TV assistant): off until the hotel turns it on.
ALTER TABLE partner_settings ADD COLUMN IF NOT EXISTS show_on_tv INTEGER NOT NULL DEFAULT 0;
-- v116: bulk messages to past guests (PMS → Bulk messages): e-mail and WhatsApp (approved Meta marketing template),
-- only to guests who agreed to marketing; every e-mail has an unsubscribe link. The cron worker sends a few per minute.
CREATE TABLE IF NOT EXISTS campaigns (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 name TEXT NOT NULL,
 send_email INTEGER NOT NULL DEFAULT 1,
 send_whatsapp INTEGER NOT NULL DEFAULT 0,
 audience_json TEXT NOT NULL DEFAULT '{}',
 content_json TEXT NOT NULL DEFAULT '{}',
 image_data TEXT,
 whatsapp_template TEXT NOT NULL DEFAULT '',
 whatsapp_languages TEXT NOT NULL DEFAULT '',
 rate_per_minute INTEGER NOT NULL DEFAULT 20,
 status TEXT NOT NULL DEFAULT 'draft',
 scheduled_at BIGINT,
 started_at BIGINT,
 finished_at BIGINT,
 created_by BIGINT,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_campaigns_owner ON campaigns(owner_id,status,scheduled_at);
CREATE TABLE IF NOT EXISTS campaign_recipients (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 campaign_id BIGINT NOT NULL,
 channel TEXT NOT NULL,
 address TEXT NOT NULL,
 name TEXT NOT NULL DEFAULT '',
 lang TEXT NOT NULL DEFAULT 'en',
 status TEXT NOT NULL DEFAULT 'pending',
 attempts INTEGER NOT NULL DEFAULT 0,
 error TEXT NOT NULL DEFAULT '',
 provider_reference TEXT NOT NULL DEFAULT '',
 sent_at BIGINT,
 updated_at BIGINT NOT NULL,
 UNIQUE(campaign_id,channel,address)
);
CREATE INDEX IF NOT EXISTS idx_campaign_recipients_queue ON campaign_recipients(owner_id,campaign_id,channel,status);
CREATE TABLE IF NOT EXISTS marketing_unsubscribes (
 owner_id TEXT NOT NULL,
 channel TEXT NOT NULL,
 address TEXT NOT NULL,
 source TEXT NOT NULL DEFAULT 'link',
 campaign_id BIGINT,
 created_at BIGINT NOT NULL,
 PRIMARY KEY(owner_id,channel,address)
);
-- v118: Google Places calls of the TV assistant per day (PMS → Integrations → Google Places has a daily limit).
CREATE TABLE IF NOT EXISTS places_api_usage (
 owner_id TEXT NOT NULL,
 day TEXT NOT NULL,
 calls INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(owner_id,day)
);
-- v120: places near the hotel (Google Places or OpenStreetMap), shared by the TV assistant and "My booking", refreshed daily.
CREATE TABLE IF NOT EXISTS nearby_places_cache (
 owner_id TEXT PRIMARY KEY,
 cache_key TEXT NOT NULL DEFAULT '',
 source TEXT NOT NULL DEFAULT 'osm',
 places_json TEXT NOT NULL DEFAULT '[]',
 fetched_at BIGINT NOT NULL DEFAULT 0,
 refreshing_until BIGINT NOT NULL DEFAULT 0
);
-- v122: automatic Google calls (daily refresh) counted apart from calls started by hand; why walking routes failed.
ALTER TABLE places_api_usage ADD COLUMN IF NOT EXISTS auto_calls INTEGER NOT NULL DEFAULT 0;
ALTER TABLE nearby_places_cache ADD COLUMN IF NOT EXISTS note TEXT NOT NULL DEFAULT '';

-- v131: look of guest e-mails / WhatsApp (hotel name, address, phone, e-mail, website, accent colour).
CREATE TABLE IF NOT EXISTS "message_brand" (
  "owner_id" TEXT PRIMARY KEY NOT NULL,
  "settings_json" TEXT NOT NULL DEFAULT '{}',
  "updated_by" BIGINT,
  "updated_at" BIGINT NOT NULL DEFAULT 0
);
-- v132: sign-in history (PMS → Ιστορικό συνδέσεων): address of every session and why it ended.
ALTER TABLE "pms_sessions" ADD COLUMN IF NOT EXISTS "ip_address" TEXT NOT NULL DEFAULT '';
ALTER TABLE "pms_sessions" ADD COLUMN IF NOT EXISTS "ended_reason" TEXT;
CREATE INDEX IF NOT EXISTS "idx_pms_sessions_owner_created" ON "pms_sessions" ("owner_id", "created_at" DESC);

-- v157: the Corali TV app turns the screen on / off itself (TV left powered). screen_cmd_* is the last manual
-- command from PMS → Corali TV; the app acts once per command id. screen_seen_at: the app's last check.
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS screen_cmd_id BIGINT NOT NULL DEFAULT 0;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS screen_cmd_on BIGINT NOT NULL DEFAULT 0;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS screen_seen_at BIGINT;

-- v158: TV screen commands with delivery and execution reports (PMS → Corali TV app ≥ 1.8). A command is EXECUTED only
-- when the app measured the screen state afterwards; undelivered ones TIMEOUT, unreported ones become UNVERIFIED.
CREATE TABLE IF NOT EXISTS tv_screen_commands (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 command TEXT NOT NULL,
 source TEXT NOT NULL DEFAULT 'manual',
 status TEXT NOT NULL DEFAULT 'PENDING',
 error TEXT NOT NULL DEFAULT '',
 created_by BIGINT,
 created_at BIGINT NOT NULL,
 expires_at BIGINT NOT NULL,
 delivered_at BIGINT,
 finished_at BIGINT
);
CREATE INDEX IF NOT EXISTS tv_screen_commands_room ON tv_screen_commands(owner_id, room_id, id DESC);
-- Per room: how the TV is powered (manual / shelly / android_agent); the agent's last measured screen state.
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS power_method TEXT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS screen_interactive BIGINT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS screen_auto_state TEXT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS app_version BIGINT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS app_admin BIGINT;
-- Existing rooms keep their v157 behaviour: plug rooms → shelly, rooms the v157 app controlled → android_agent.
UPDATE tv_screens s SET power_method = CASE
   WHEN s.screen_seen_at IS NOT NULL AND EXISTS (SELECT 1 FROM tv_power_settings p WHERE p.owner_id=s.owner_id AND p.settings_json LIKE '%"appScreen":true%') THEN 'android_agent'
   WHEN s.power_device_id<>'' THEN 'shelly' ELSE 'manual' END
 WHERE s.power_method IS NULL;

-- v159: sound control through the Corali TV app ≥ 1.9 (AudioManager). Commands reuse tv_screen_commands with a
-- value (SET_VOLUME %) and the cap applied; the sound policy per room is desired state, what the TV reports is kept
-- apart (tv_screens.volume_*), and factory Hotel Mode settings are only read and shown (caps_json), never written.
ALTER TABLE tv_screen_commands ADD COLUMN IF NOT EXISTS value INTEGER;
ALTER TABLE tv_screen_commands ADD COLUMN IF NOT EXISTS cap INTEGER;
ALTER TABLE tv_screen_commands ADD COLUMN IF NOT EXISTS result_volume INTEGER;
ALTER TABLE tv_screen_commands ADD COLUMN IF NOT EXISTS result_muted BIGINT;
CREATE TABLE IF NOT EXISTS tv_sound_policies (
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 default_volume INTEGER CHECK (default_volume BETWEEN 0 AND 100),
 max_volume INTEGER CHECK (max_volume BETWEEN 0 AND 100),
 enforce_max BIGINT NOT NULL DEFAULT 0,
 updated_by BIGINT,
 updated_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id, room_id),
 CHECK (default_volume IS NULL OR max_volume IS NULL OR default_volume <= max_volume)
);
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS volume_percent INTEGER;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS volume_muted BIGINT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS volume_fixed BIGINT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS caps_json TEXT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS policy_applied_at BIGINT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS policy_clamped_at BIGINT;

-- v160: Hotel Mode resets (software sound policies only — never a factory reset or vendor setting). One row per request:
-- the idempotency key makes a repeated click / retry return the first answer; actor, rooms, policies before / after
-- and the commands queued are kept for the audit trail. policy_rev_applied: the policy the TV app (≥ 1.10) applied.
CREATE TABLE IF NOT EXISTS tv_reset_requests (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 idempotency_key TEXT NOT NULL,
 action TEXT NOT NULL,
 room_ids TEXT NOT NULL,
 actor_id BIGINT,
 created_at BIGINT NOT NULL,
 before_json TEXT NOT NULL DEFAULT '{}',
 after_json TEXT NOT NULL DEFAULT '{}',
 commands_json TEXT NOT NULL DEFAULT '{}',
 UNIQUE (owner_id, idempotency_key)
);
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS policy_rev_applied BIGINT;

-- v161: guest app data clearing at check-out (YouTube / Netflix / Prime Video / Disney+ / YouTube Music) through the
-- hotel's on-prem gateway (tools/tv-privacy-gateway: Windows + ADB, outbound HTTPS only). A job is created by the
-- trigger below only on a real transition to checked_out after a check-in, and only for rooms an admin enabled
-- (tv_screens.privacy_clear). No login, email, token or viewing history is ever stored here.
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS privacy_clear BIGINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS tv_privacy_jobs (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  booking_id BIGINT NOT NULL,
  room_id BIGINT NOT NULL,
  tv_screen_id BIGINT NOT NULL,
  checkout_at_ms BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'QUEUED'
    CHECK (status IN ('QUEUED','RUNNING','CLEARED_LOCAL_NEEDS_REVIEW','PARTIAL','FAILED',
      'BLOCKED_NEW_GUEST','BLOCKED_UNREGISTERED','BLOCKED_SECURITY','UNVERIFIED','DRY_RUN')),
  policy_version INT NOT NULL DEFAULT 2,
  attempt_count INT NOT NULL DEFAULT 0,
  claim_hash TEXT,
  lease_until_ms BIGINT,
  package_results JSONB NOT NULL DEFAULT '[]'::jsonb,
  error_code TEXT NOT NULL DEFAULT '',
  created_at_ms BIGINT NOT NULL,
  started_at_ms BIGINT,
  finished_at_ms BIGINT,
  staff_checked_at_ms BIGINT,
  staff_checked_by BIGINT,
  UNIQUE (owner_id, booking_id, room_id)
);
CREATE INDEX IF NOT EXISTS tv_privacy_jobs_queue_idx ON tv_privacy_jobs(owner_id, status, id);
CREATE INDEX IF NOT EXISTS tv_privacy_jobs_room_idx ON tv_privacy_jobs(owner_id, room_id, id DESC);
-- The gateway's last contact (PMS → Corali TV shows whether it is online and in dry-run).
CREATE TABLE IF NOT EXISTS tv_privacy_gateway (
  owner_id TEXT PRIMARY KEY,
  last_seen_at BIGINT NOT NULL,
  dry_run BIGINT
);
CREATE OR REPLACE FUNCTION tv_privacy_enqueue_on_checkout() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE tv_id BIGINT;
BEGIN
  -- Only a real check-out: status changes to checked_out from a stay that was checked in (not a date edit).
  IF NEW.status <> 'checked_out' OR OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NEW; END IF;
  IF OLD.status <> 'checked_in' AND OLD.checked_in_at IS NULL THEN RETURN NEW; END IF;
  -- Without a single resolved room, never clear automatically.
  IF NEW.room_id IS NULL THEN RETURN NEW; END IF;
  SELECT id INTO tv_id FROM tv_screens WHERE owner_id=NEW.owner_id AND room_id=NEW.room_id AND active=1 AND privacy_clear=1;
  IF tv_id IS NULL THEN RETURN NEW; END IF;
  INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms)
  VALUES (NEW.owner_id,NEW.id,NEW.room_id,tv_id,
          COALESCE(NEW.checked_out_at, FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT),
          FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT)
  ON CONFLICT (owner_id,booking_id,room_id) DO NOTHING;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_tv_privacy_checkout ON bookings;
CREATE TRIGGER trg_tv_privacy_checkout AFTER UPDATE OF status ON bookings FOR EACH ROW EXECUTE PROCEDURE tv_privacy_enqueue_on_checkout();
-- Guest-installed apps found at check-out (gateway: third-party packages not in the room's baseline) and the
-- removals an admin approved one by one. The gateway re-checks identity, protection and «no new guest» first.
ALTER TABLE tv_privacy_jobs ADD COLUMN IF NOT EXISTS added_packages JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE TABLE IF NOT EXISTS tv_privacy_uninstalls (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  job_id BIGINT NOT NULL,
  room_id BIGINT NOT NULL,
  package TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'APPROVED'
    CHECK (status IN ('APPROVED','RUNNING','REMOVED','NOT_INSTALLED','FAILED','BLOCKED_NEW_GUEST','BLOCKED_SECURITY','BLOCKED_PROTECTED')),
  approved_by BIGINT,
  approved_at_ms BIGINT NOT NULL,
  attempt_count INT NOT NULL DEFAULT 0,
  claim_hash TEXT,
  lease_until_ms BIGINT,
  error_code TEXT NOT NULL DEFAULT '',
  finished_at_ms BIGINT,
  UNIQUE (owner_id, job_id, package)
);

-- v162: the Corali TV app (1.13, Self-ADB) can clear its own TV at check-out instead of the on-prem gateway
-- (tv_screens.privacy_executor). Its jobs stay pending until every step is proven, retry without end, and ask staff
-- for what no app can remove (guest Google account, Bluetooth pairing). No account name or device name is stored:
-- the TV compares hashes with its own baseline and reports only counts.
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS privacy_executor TEXT NOT NULL DEFAULT 'gateway'; -- its CHECK: see «v206: PostgreSQL 10» at the end
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS privacy_baseline_at BIGINT;
ALTER TABLE tv_privacy_jobs ADD COLUMN IF NOT EXISTS executor TEXT NOT NULL DEFAULT 'gateway';
ALTER TABLE tv_privacy_jobs ADD COLUMN IF NOT EXISTS checks JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE tv_privacy_jobs ADD COLUMN IF NOT EXISTS next_retry_ms BIGINT;
ALTER TABLE tv_privacy_jobs ADD COLUMN IF NOT EXISTS ready_at_ms BIGINT;
ALTER TABLE tv_privacy_jobs DROP CONSTRAINT IF EXISTS tv_privacy_jobs_status_check;
ALTER TABLE tv_privacy_jobs ADD CONSTRAINT tv_privacy_jobs_status_check CHECK (status IN ('QUEUED','RUNNING','CLEARED_LOCAL_NEEDS_REVIEW','PARTIAL','FAILED',
  'BLOCKED_NEW_GUEST','BLOCKED_UNREGISTERED','BLOCKED_SECURITY','UNVERIFIED','DRY_RUN','RETRY_PENDING','NEEDS_STAFF','READY','STAFF_CHECK'));
CREATE OR REPLACE FUNCTION tv_privacy_enqueue_on_checkout() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE tv_id BIGINT; tv_exec TEXT;
BEGIN
  -- Only a real check-out: status changes to checked_out from a stay that was checked in (not a date edit).
  IF NEW.status <> 'checked_out' OR OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NEW; END IF;
  IF OLD.status <> 'checked_in' AND OLD.checked_in_at IS NULL THEN RETURN NEW; END IF;
  -- Without a single resolved room, never clear automatically.
  IF NEW.room_id IS NULL THEN RETURN NEW; END IF;
  SELECT id,privacy_executor INTO tv_id,tv_exec FROM tv_screens WHERE owner_id=NEW.owner_id AND room_id=NEW.room_id AND active=1 AND privacy_clear=1;
  IF tv_id IS NULL THEN RETURN NEW; END IF;
  INSERT INTO tv_privacy_jobs(owner_id,booking_id,room_id,tv_screen_id,checkout_at_ms,created_at_ms,executor)
  VALUES (NEW.owner_id,NEW.id,NEW.room_id,tv_id,
          COALESCE(NEW.checked_out_at, FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT),
          FLOOR(EXTRACT(EPOCH FROM clock_timestamp())*1000)::BIGINT, COALESCE(tv_exec,'gateway'))
  ON CONFLICT (owner_id,booking_id,room_id) DO NOTHING;
  RETURN NEW;
END;
$$;

-- v163: the TV's «Lock Menu Key» as read on the TV by the Corali TV app ≥ 1.14 (PackageManager enabled states of the
-- Settings app and the Google TV side panel; no ADB). Raw "s<n>a<n>h<n>", the state derived from it, and when.
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS menu_lock_raw TEXT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS menu_lock_state TEXT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS menu_lock_seen_at BIGINT;

-- v164: Network Standby Manager (Corali TV ≥ 1.15) and verified power control. Per room: keep CPU / Wi-Fi awake in
-- standby (network_standby), how PMS OFF is done (device admin lockNow — the working default — or the sleep key through
-- the TV's own ADB), the standby diagnostics of the last check, scheduled commands (standby tests), the TV's reply
-- text (diagnostics / wake method), reachability gaps and screen changes, and the standby tests.
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS network_standby BIGINT NOT NULL DEFAULT 1;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS power_off_mode TEXT NOT NULL DEFAULT 'device_admin'; -- its CHECK follows
-- v167: + black_screen (Corali TV 1.16: PMS «off» as a black screen, so the TV restarts by itself after a power cut).
ALTER TABLE tv_screens DROP CONSTRAINT IF EXISTS tv_screens_power_off_mode_check;
ALTER TABLE tv_screens ADD CONSTRAINT tv_screens_power_off_mode_check CHECK (power_off_mode IN ('device_admin','sleep_key','black_screen'));
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS standby_diag TEXT;
ALTER TABLE tv_screen_commands ADD COLUMN IF NOT EXISTS not_before BIGINT;
ALTER TABLE tv_screen_commands ADD COLUMN IF NOT EXISTS result_text TEXT;
CREATE TABLE IF NOT EXISTS tv_power_events (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  room_id BIGINT NOT NULL,
  at BIGINT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('GAP','SCREEN')),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS tv_power_events_room ON tv_power_events(owner_id, room_id, id DESC);
CREATE TABLE IF NOT EXISTS tv_power_tests (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  room_id BIGINT NOT NULL,
  minutes INT NOT NULL,
  started_at BIGINT NOT NULL,
  off_command_id BIGINT,
  on_command_id BIGINT,
  created_by BIGINT
);
CREATE INDEX IF NOT EXISTS tv_power_tests_room ON tv_power_tests(owner_id, room_id, id DESC);

-- v170: room IR hubs (Tuya, e.g. Avatto S16): A/C on / off by infrared (on at check-in with the hotel's mode and
-- temperature, off at check-out) and the TV's Power key (a TV left fully off after a power cut). IR is one-way: the
-- result kept here is «sent by the hub», never «done by the appliance».
CREATE TABLE IF NOT EXISTS room_ir (
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 hub_id TEXT NOT NULL DEFAULT '',
 ac_remote_id TEXT NOT NULL DEFAULT '',
 tv_remote_id TEXT NOT NULL DEFAULT '',
 tv_key_json TEXT,
 last_ac TEXT NOT NULL DEFAULT '',
 last_ac_at BIGINT,
 last_ac_error TEXT NOT NULL DEFAULT '',
 last_tv_at BIGINT,
 last_tv_error TEXT NOT NULL DEFAULT '',
 updated_at BIGINT NOT NULL,
 PRIMARY KEY(owner_id,room_id)
);
-- v171: temperature limit through the room sensor (last correction, corrections in a row while out of range).
ALTER TABLE room_ir ADD COLUMN IF NOT EXISTS limit_at BIGINT;
ALTER TABLE room_ir ADD COLUMN IF NOT EXISTS limit_count INTEGER NOT NULL DEFAULT 0;

-- v176: fridge fault from the room plug's power reading (last time it drew power / when the alert was raised).
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS fridge_draw_at BIGINT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS fridge_alert_at BIGINT;

-- v177: per-booking Wi-Fi password (TP-Link Omada PPSK): added at check-in, removed after check-out.
CREATE TABLE IF NOT EXISTS guest_wifi (
  owner_id TEXT NOT NULL,
  booking_id BIGINT NOT NULL,
  room_id BIGINT,
  psk_name TEXT NOT NULL,
  psk_encrypted TEXT NOT NULL DEFAULT '',
  ssid TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed','failed')),
  error TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  removed_at BIGINT,
  PRIMARY KEY (owner_id, booking_id)
);

-- v179: Omada through the hotel's bridge (Raspberry Pi): passwords wait as «pending» / «removing» until it reports.
ALTER TABLE guest_wifi DROP CONSTRAINT IF EXISTS guest_wifi_status_check;
ALTER TABLE guest_wifi ADD CONSTRAINT guest_wifi_status_check CHECK (status IN ('active','removed','failed','pending','removing'));
CREATE TABLE IF NOT EXISTS omada_bridge (
  owner_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_seen_at BIGINT,
  last_report TEXT NOT NULL DEFAULT ''
);

-- v180: Security center. The origin lock (a secret Cloudflare adds to every request) and the counters of suspicious
-- requests (kind × address × hour, kept 30 days).
CREATE TABLE IF NOT EXISTS security_settings (
  owner_id TEXT PRIMARY KEY,
  edge_secret_hash TEXT NOT NULL DEFAULT '',
  edge_secret_created_at BIGINT,
  edge_enforce SMALLINT NOT NULL DEFAULT 0,
  edge_last_seen_at BIGINT,
  alerted_json TEXT NOT NULL DEFAULT '[]',
  updated_at BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS security_events (
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  hour_at BIGINT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  detail TEXT NOT NULL DEFAULT '',
  last_at BIGINT NOT NULL,
  PRIMARY KEY (owner_id, kind, ip, hour_at)
);
CREATE INDEX IF NOT EXISTS security_events_recent ON security_events(owner_id, hour_at);

-- v184: department sales. Each department (bar, restaurant, spa, gym, beach…) can connect its own POS with a key bound
-- to that department; the POS sends every receipt (cash, card or «charge to room»). Sales from the guest app
-- (department_orders) and from the POS together give the sales per department in the PMS. Offers to guests in house
-- can target a group of guests and carry a promo price on one item; the sales advisor (rules + Claude) watches the
-- departments every day and proposes offers.
CREATE TABLE IF NOT EXISTS department_pos (
  owner_id TEXT NOT NULL,
  department_id BIGINT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  prefix TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  created_by BIGINT,
  last_sale_at BIGINT,
  last_seen_at BIGINT,
  revoked_at BIGINT,
  PRIMARY KEY (owner_id, department_id)
);
CREATE TABLE IF NOT EXISTS pos_sales (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  department_id BIGINT NOT NULL,
  source TEXT NOT NULL DEFAULT 'pos',
  receipt_id TEXT NOT NULL,
  sold_at BIGINT NOT NULL,
  sold_date TEXT NOT NULL,
  sold_hour SMALLINT NOT NULL DEFAULT 0,
  total_cents BIGINT NOT NULL,
  payment TEXT NOT NULL DEFAULT 'other',
  covers INTEGER NOT NULL DEFAULT 0,
  booking_id BIGINT,
  folio_entry_id BIGINT,
  announcement_id BIGINT,
  status TEXT NOT NULL DEFAULT 'paid',
  created_at BIGINT NOT NULL,
  voided_at BIGINT,
  UNIQUE (owner_id, department_id, receipt_id)
);
CREATE INDEX IF NOT EXISTS idx_pos_sales_date ON pos_sales(owner_id, sold_date, department_id);
CREATE INDEX IF NOT EXISTS idx_pos_sales_booking ON pos_sales(owner_id, booking_id) WHERE booking_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS pos_sale_items (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  sale_id BIGINT NOT NULL,
  item_id BIGINT,
  name TEXT NOT NULL,
  sku TEXT NOT NULL DEFAULT '',
  quantity NUMERIC(10,3) NOT NULL DEFAULT 1,
  unit_cents BIGINT NOT NULL DEFAULT 0,
  amount_cents BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_pos_sale_items_sale ON pos_sale_items(owner_id, sale_id);
ALTER TABLE department_items ADD COLUMN IF NOT EXISTS pos_sku TEXT NOT NULL DEFAULT '';
ALTER TABLE guest_announcements ADD COLUMN IF NOT EXISTS audience_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE guest_announcements ADD COLUMN IF NOT EXISTS target_bookings_json TEXT;
ALTER TABLE guest_announcements ADD COLUMN IF NOT EXISTS item_id BIGINT;
ALTER TABLE guest_announcements ADD COLUMN IF NOT EXISTS promo_price_cents BIGINT;
ALTER TABLE guest_announcements ADD COLUMN IF NOT EXISTS suggestion_id BIGINT;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS announcement_id BIGINT;
ALTER TABLE department_orders ADD COLUMN IF NOT EXISTS list_price_cents BIGINT;
CREATE TABLE IF NOT EXISTS sales_advisor_runs (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'rules',
  summary TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_by BIGINT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_advisor_runs ON sales_advisor_runs(owner_id, created_at DESC);
CREATE TABLE IF NOT EXISTS sales_suggestions (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  run_id BIGINT NOT NULL,
  rule_key TEXT NOT NULL DEFAULT '',
  department_id BIGINT,
  kind TEXT NOT NULL DEFAULT 'offer',
  title TEXT NOT NULL,
  reasoning TEXT NOT NULL DEFAULT '',
  audience_json TEXT NOT NULL DEFAULT '{}',
  item_id BIGINT,
  discount_percent INTEGER NOT NULL DEFAULT 0,
  message_el TEXT NOT NULL DEFAULT '',
  message_en TEXT NOT NULL DEFAULT '',
  title_el TEXT NOT NULL DEFAULT '',
  title_en TEXT NOT NULL DEFAULT '',
  starts_hour SMALLINT,
  duration_hours INTEGER NOT NULL DEFAULT 0,
  confidence TEXT NOT NULL DEFAULT 'medium',
  status TEXT NOT NULL DEFAULT 'open',
  announcement_id BIGINT,
  handled_by BIGINT,
  handled_at BIGINT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_suggestions_open ON sales_suggestions(owner_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_suggestions_rule_day ON sales_suggestions(owner_id, rule_key, run_id) WHERE rule_key <> '';
-- v184: forwarding to a department. A guest message or order reaching the PMS can be passed to the department that
-- handles it (its staff team in Corali Staff and / or its e-mail); the guest gets a confirmation that it was received
-- and forwarded. Orders from the app reach their own department automatically when the department has recipients.
ALTER TABLE hotel_departments ADD COLUMN IF NOT EXISTS staff_specialty_id BIGINT;
ALTER TABLE hotel_departments ADD COLUMN IF NOT EXISTS notify_email TEXT NOT NULL DEFAULT '';
ALTER TABLE hotel_departments ADD COLUMN IF NOT EXISTS auto_forward SMALLINT NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS department_forwards (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  department_id BIGINT NOT NULL,
  source_kind TEXT NOT NULL,
  source_id BIGINT NOT NULL,
  booking_id BIGINT,
  summary TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'sent',
  automatic SMALLINT NOT NULL DEFAULT 0,
  guest_notified SMALLINT NOT NULL DEFAULT 0,
  forwarded_by BIGINT,
  created_at BIGINT NOT NULL,
  seen_by BIGINT,
  seen_at BIGINT,
  done_by BIGINT,
  done_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_department_forwards_open ON department_forwards(owner_id, department_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_department_forwards_source ON department_forwards(owner_id, source_kind, source_id);
ALTER TABLE sales_advisor_runs ADD COLUMN IF NOT EXISTS tips_json TEXT NOT NULL DEFAULT '[]';

-- v185: who approves a cleaned room. The housekeeper assigned to the room does the cleaning and its checklist (the
-- first check); the approval is by the second person set for the room here, or — when none is set — by anyone with
-- the «housekeeping.inspect» permission (owner and admin by default), even for a room they cleaned themselves.
CREATE TABLE IF NOT EXISTS housekeeping_room_inspectors (
  owner_id TEXT NOT NULL,
  room_id BIGINT NOT NULL,
  staff_user_id BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (owner_id, room_id)
);

-- v186: a room that is not ready (housekeeping: to clean, cleaning, waiting for approval, defect) is not sold for
-- arrival today (booking site and OTAs) and nobody is checked into it. Both on unless switched off here.
CREATE TABLE IF NOT EXISTS room_readiness_settings (
  owner_id TEXT PRIMARY KEY,
  block_same_day SMALLINT NOT NULL DEFAULT 1,
  block_checkin SMALLINT NOT NULL DEFAULT 1,
  updated_at BIGINT NOT NULL DEFAULT 0
);

-- v187: expected ready time of a housekeeping task (set by staff, or estimated when cleaning starts / ends). A room
-- that is not ready yet is sold for an arrival today when every open task will be ready before the check-in time.
ALTER TABLE housekeeping_tasks ADD COLUMN IF NOT EXISTS expected_ready_at BIGINT;

-- v187: Guest Journey Orchestrator. For every stay the services work from the real state of the stay; each step
-- (housekeeping readiness, climate comfort, arrival instructions, TV welcome) has one row with its result —
-- succeeded, failed, unconfirmed, pending or skipped — attempts and the next check, and every change is kept in the
-- history with what was done (a recovery action, a retry, a manual confirmation).
CREATE TABLE IF NOT EXISTS journey_actions (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  booking_id BIGINT NOT NULL,
  step TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  detail TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_check_at BIGINT NOT NULL DEFAULT 0,
  alerted_at BIGINT,
  confirmed_at BIGINT,
  confirmed_by BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (owner_id, booking_id, step)
);
CREATE INDEX IF NOT EXISTS idx_journey_actions_due ON journey_actions(owner_id, status, next_check_at);
CREATE TABLE IF NOT EXISTS journey_events (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  action_id BIGINT NOT NULL,
  booking_id BIGINT NOT NULL,
  step TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'system',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_journey_events_booking ON journey_events(owner_id, booking_id, created_at);
-- v187: every cron step's last result (history of failures kept 30 days), so a silent automation is seen.
CREATE TABLE IF NOT EXISTS automation_status (
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  last_run_at BIGINT NOT NULL,
  last_ok_at BIGINT,
  last_status TEXT NOT NULL DEFAULT 'ok',
  last_error TEXT NOT NULL DEFAULT '',
  last_ms INTEGER NOT NULL DEFAULT 0,
  runs BIGINT NOT NULL DEFAULT 0,
  failures BIGINT NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  alerted_at BIGINT,
  PRIMARY KEY (owner_id, name)
);
CREATE TABLE IF NOT EXISTS automation_failures (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_failures ON automation_failures(owner_id, created_at DESC);

-- v187 FIX: «INSERT … ON CONFLICT (provider, provider_reference)» (Stripe booking fulfilment, balance payments, PMS
-- Stripe charges, balance collection) needs a unique index PostgreSQL can infer; the partial one above is not inferred
-- without its WHERE and every such insert failed (42P10). A full unique index on the same columns is equivalent
-- (NULL references stay allowed, NULLs are distinct) and makes the inference work.
CREATE UNIQUE INDEX IF NOT EXISTS "idx_payment_provider_reference_all" ON "payment_transactions" ("provider", "provider_reference");

-- v188 Operational Reliability Center: the problems already told (so each is notified once) and the last result.
CREATE TABLE IF NOT EXISTS reliability_state (
  owner_id TEXT PRIMARY KEY,
  alerted_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'ok',
  checked_at BIGINT NOT NULL DEFAULT 0
);

-- v189 Reliability hardening.
-- Cron heartbeat (dead-man switch): every run of a cron job writes its start and its end. A job whose last start is
-- old has stopped; a run that started and never ended was killed or hung. The PMS and the TV polls read it, so a
-- stopped cron is noticed even though the cron itself can no longer report.
CREATE TABLE IF NOT EXISTS cron_heartbeat (
  owner_id TEXT NOT NULL,
  job TEXT NOT NULL,
  last_start_at BIGINT,
  last_finish_at BIGINT,
  running_since BIGINT,
  last_status TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  last_duration_ms INTEGER NOT NULL DEFAULT 0,
  runs BIGINT NOT NULL DEFAULT 0,
  failures BIGINT NOT NULL DEFAULT 0,
  killed BIGINT NOT NULL DEFAULT 0,
  overlap_count BIGINT NOT NULL DEFAULT 0,
  host TEXT NOT NULL DEFAULT '',
  pid INTEGER NOT NULL DEFAULT 0,
  watchdog_alerted_at BIGINT,
  PRIMARY KEY (owner_id, job)
);
CREATE TABLE IF NOT EXISTS cron_runs (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  job TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  finished_at BIGINT,
  status TEXT NOT NULL DEFAULT 'running',
  steps_ok INTEGER NOT NULL DEFAULT 0,
  steps_failed INTEGER NOT NULL DEFAULT 0,
  steps_skipped INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  pid INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cron_runs_job ON cron_runs(owner_id, job, started_at DESC);
-- Leases: one holder at a time per task (a cron step, a recovery button), released at the end and expiring by
-- themselves if the holder died, so a crash never blocks the task for good and two runs never do it in parallel.
CREATE TABLE IF NOT EXISTS job_leases (
  owner_id TEXT NOT NULL,
  lease_key TEXT NOT NULL,
  holder TEXT NOT NULL,
  acquired_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (owner_id, lease_key)
);
-- Alerts with delivery confirmation: one row per problem (re-opened when it returns), one outbox row per channel and
-- recipient with retries and the delivery result; unacknowledged critical alerts are escalated.
CREATE TABLE IF NOT EXISTS alerts (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  alert_key TEXT NOT NULL,
  area TEXT NOT NULL DEFAULT '',
  severity TEXT NOT NULL DEFAULT 'fail',
  title TEXT NOT NULL,
  link TEXT NOT NULL DEFAULT '/pms/reliability',
  occurrence INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  acknowledged_at BIGINT,
  acknowledged_by TEXT,
  escalated_at BIGINT,
  resolved_at BIGINT,
  UNIQUE (owner_id, alert_key)
);
CREATE TABLE IF NOT EXISTS alert_outbox (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  alert_id BIGINT NOT NULL,
  occurrence INTEGER NOT NULL DEFAULT 1,
  channel TEXT NOT NULL,
  recipient TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'alert',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at BIGINT NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  sent_at BIGINT,
  UNIQUE (owner_id, alert_id, occurrence, channel, recipient, purpose)
);
CREATE INDEX IF NOT EXISTS idx_alert_outbox_due ON alert_outbox(owner_id, status, next_attempt_at);
-- OTA reconciliation: what was last sent to the channel manager per room type and date, compared with what the PMS
-- would sell now.
CREATE TABLE IF NOT EXISTS channel_availability_state (
  owner_id TEXT NOT NULL,
  room_type TEXT NOT NULL,
  date TEXT NOT NULL,
  available INTEGER NOT NULL,
  pushed_at BIGINT NOT NULL,
  PRIMARY KEY (owner_id, room_type, date)
);
-- Reconciliation runs (payments with Stripe, folio, OTA) and their findings.
CREATE TABLE IF NOT EXISTS reconciliation_runs (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ran_at BIGINT NOT NULL,
  from_ms BIGINT NOT NULL DEFAULT 0,
  to_ms BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  issues_json TEXT NOT NULL DEFAULT '[]',
  totals_json TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_reconciliation_runs ON reconciliation_runs(owner_id, kind, ran_at DESC);
-- Release evidence: the result of the post-install check of each installed version (files identical to the package
-- that passed QA, unique indexes for every ON CONFLICT, schema), with the QA summary of that package.
CREATE TABLE IF NOT EXISTS release_checks (
  id BIGSERIAL PRIMARY KEY,
  version TEXT NOT NULL,
  ran_at BIGINT NOT NULL,
  status TEXT NOT NULL,
  checks_json TEXT NOT NULL DEFAULT '[]',
  qa_json TEXT NOT NULL DEFAULT '{}'
);
-- Backups and restore rehearsals (the newest backup decrypted and restored into a separate database, then counted).
CREATE TABLE IF NOT EXISTS backup_runs (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  finished_at BIGINT,
  status TEXT NOT NULL,
  file TEXT NOT NULL DEFAULT '',
  size_bytes BIGINT NOT NULL DEFAULT 0,
  details_json TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_backup_runs ON backup_runs(owner_id, kind, started_at DESC);

-- v190 fixes. Leases carry a fencing token (grows with every new holder).
ALTER TABLE job_leases ADD COLUMN IF NOT EXISTS fence BIGINT NOT NULL DEFAULT 1;
-- The release check is installation-wide on purpose (one code version and schema for every owner of the
-- installation; it holds no tenant data): explicit scope, every read filters on it.
ALTER TABLE release_checks ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'installation';
-- OTA read-back: what the channel manager itself reports, per room type and date.
ALTER TABLE channel_availability_state ADD COLUMN IF NOT EXISTS remote_available INTEGER;
ALTER TABLE channel_availability_state ADD COLUMN IF NOT EXISTS remote_read_at BIGINT;
-- Restore rehearsal guard: a random value written to the live database and looked for in the rehearsal target; found
-- there means the target IS the live database (another name / address) and the rehearsal refuses to touch it.
CREATE TABLE IF NOT EXISTS rehearsal_guard (
  nonce TEXT PRIMARY KEY,
  created_at BIGINT NOT NULL
);

-- v193 Verified Room Turnover: the documented final confirmation per check-out (steps with their evidence).
CREATE TABLE IF NOT EXISTS room_turnovers (
  owner_id TEXT NOT NULL,
  booking_id BIGINT NOT NULL,
  room_id BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  steps_json TEXT NOT NULL DEFAULT '{}',
  equipment_at BIGINT,
  equipment_by TEXT,
  equipment_note TEXT NOT NULL DEFAULT '',
  verified_at BIGINT,
  verified_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (owner_id, booking_id)
);
-- v193 Root cause analytics: what was done about a finding (maintenance task created, or dismissed with a reason).
CREATE TABLE IF NOT EXISTS root_cause_actions (
  owner_id TEXT NOT NULL,
  finding_key TEXT NOT NULL,
  status TEXT NOT NULL,
  maintenance_id BIGINT,
  note TEXT NOT NULL DEFAULT '',
  created_by BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (owner_id, finding_key)
);

-- v194 Turnover evidence bound to its stay: the departure clean carries the booking it follows, and one cleaning can
-- prove one turnover only (never reused for another check-out).
ALTER TABLE housekeeping_tasks ADD COLUMN IF NOT EXISTS booking_id BIGINT;
ALTER TABLE room_turnovers ADD COLUMN IF NOT EXISTS hk_task_id BIGINT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_room_turnovers_hk_task ON room_turnovers(owner_id, hk_task_id) WHERE hk_task_id IS NOT NULL;
-- v194 Adaptive comfort policies (cooling / heating season ranges, per-room limits, freshness of readings).
CREATE TABLE IF NOT EXISTS comfort_policies (
  owner_id TEXT PRIMARY KEY,
  settings_json TEXT NOT NULL DEFAULT '{}',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL
);

-- v195 Resolution cases: a lasting record per repair created from a root-cause finding, followed on its own (it does
-- not disappear when the finding drops out of the 90-day window); «effective» only with a technician's confirmation.
CREATE TABLE IF NOT EXISTS resolution_cases (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  finding_key TEXT NOT NULL,
  room_id BIGINT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  maintenance_id BIGINT NOT NULL,
  opened_at BIGINT NOT NULL,
  technician_confirmed_at BIGINT,
  technician_confirmed_by TEXT,
  technician_note TEXT NOT NULL DEFAULT '',
  closed_at BIGINT,
  UNIQUE (owner_id, maintenance_id)
);
CREATE INDEX IF NOT EXISTS idx_resolution_cases_owner ON resolution_cases(owner_id, opened_at DESC);

-- v196: when a housekeeping task was opened. A task opened after an approved clean reopens the room (needs its own
-- approval). Existing rows stay NULL (unknown) — the default applies only to new rows.
ALTER TABLE housekeeping_tasks ADD COLUMN IF NOT EXISTS created_at BIGINT;
ALTER TABLE housekeeping_tasks ALTER COLUMN created_at SET DEFAULT ((EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::bigint);

-- v196 Guest Experience Outcome Verification: the room's measured temperature over time (append-only, from the
-- climate worker) so a repair can be judged by measurement, not only by the absence of complaints.
CREATE TABLE IF NOT EXISTS climate_readings (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 temp NUMERIC(5,1),
 humidity BIGINT,
 occupied BIGINT NOT NULL DEFAULT 0,
 ac_on BIGINT,
 read_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_climate_readings_room ON climate_readings(owner_id,room_id,read_at);

-- v198: what the origin lock does when Cloudflare's key stops arriving (see scripts/security-core.mjs).
ALTER TABLE security_settings ADD COLUMN IF NOT EXISTS edge_stale_policy TEXT NOT NULL DEFAULT 'open_all';
ALTER TABLE security_settings ADD COLUMN IF NOT EXISTS edge_open_alerted_at BIGINT;

-- v198 Device Compatibility Registry: what is PROVEN per A/C model + Wi-Fi module + app + firmware (never assumed from
-- the brand), per installed unit, and the evidence of every test (append-only). Levels: DISCOVERED → AUTHENTICATED →
-- STATUS_READ → COMMAND_CONFIRMED, each proven by its own test. Unit network identifiers (IP / MAC / device id) are
-- protected diagnostics: shown only to users who manage rooms.
CREATE TABLE IF NOT EXISTS device_compat_models (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 ac_brand TEXT NOT NULL DEFAULT '',
 ac_model TEXT NOT NULL DEFAULT '',
 wifi_module TEXT NOT NULL DEFAULT '',
 app TEXT NOT NULL DEFAULT '',
 firmware TEXT NOT NULL DEFAULT '',
 protocol TEXT NOT NULL DEFAULT '',
 notes TEXT NOT NULL DEFAULT '',
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_compat_model ON device_compat_models(owner_id,ac_brand,ac_model,wifi_module,app,firmware);
CREATE TABLE IF NOT EXISTS device_compat_units (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 unit_key TEXT NOT NULL,
 model_id BIGINT,
 room_id BIGINT,
 label TEXT NOT NULL DEFAULT '',
 refs_json TEXT NOT NULL DEFAULT '{}',
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_compat_unit ON device_compat_units(owner_id,unit_key);
CREATE TABLE IF NOT EXISTS device_compat_evidence (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 unit_id BIGINT NOT NULL,
 level TEXT NOT NULL,
 result TEXT NOT NULL,
 method TEXT NOT NULL,
 detail TEXT NOT NULL DEFAULT '',
 functions_json TEXT NOT NULL DEFAULT '{}',
 recorded_by TEXT NOT NULL,
 at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_compat_evidence_unit ON device_compat_evidence(owner_id,unit_id,at);

-- v199 Device Compatibility Registry: evidence per FUNCTION (power / setpoint / mode / fan / room_temperature) with how
-- it was verified (PROBE · MANUALLY_ATTESTED · AUTOMATIC_READBACK_VERIFIED); evidence expires; a firmware / hardware
-- change forces revalidation (older evidence stays in the history); the hotel's test plan per module.
ALTER TABLE device_compat_evidence ADD COLUMN IF NOT EXISTS function TEXT NOT NULL DEFAULT '';
ALTER TABLE device_compat_evidence ADD COLUMN IF NOT EXISTS verification TEXT NOT NULL DEFAULT '';
ALTER TABLE device_compat_units ADD COLUMN IF NOT EXISTS revalidate_after BIGINT;
ALTER TABLE device_compat_units ADD COLUMN IF NOT EXISTS revalidate_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE device_compat_models ADD COLUMN IF NOT EXISTS target_level TEXT NOT NULL DEFAULT '';
ALTER TABLE device_compat_models ADD COLUMN IF NOT EXISTS installed BIGINT NOT NULL DEFAULT 1;
ALTER TABLE device_compat_models ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT '';

-- v200 registry: an evidence fingerprint (an imported record is stored once even when two imports run at the same
-- time), the clock skew a record was accepted with, and the signed, adapter-produced records (command id, adapter).
ALTER TABLE device_compat_evidence ADD COLUMN IF NOT EXISTS fingerprint TEXT;
ALTER TABLE device_compat_evidence ADD COLUMN IF NOT EXISTS clock_skew_ms BIGINT NOT NULL DEFAULT 0;
ALTER TABLE device_compat_evidence ADD COLUMN IF NOT EXISTS command_id TEXT NOT NULL DEFAULT '';
ALTER TABLE device_compat_evidence ADD COLUMN IF NOT EXISTS adapter TEXT NOT NULL DEFAULT '';
ALTER TABLE device_compat_evidence ADD COLUMN IF NOT EXISTS signature TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS uq_device_compat_evidence_fp ON device_compat_evidence(owner_id,fingerprint);

-- v201 social publisher: an exclusive lease per post while it is being published (status 'processing'), so two
-- overlapping cron runs never publish the same post twice; platforms with no reliable answer become 'uncertain'.
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS lease_owner TEXT;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS lease_until BIGINT;

-- v201 Corali Sentinel Foundation: read-only monitoring of production data; it writes ONLY its own tables.
CREATE TABLE IF NOT EXISTS sentinel_incidents (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 incident_key TEXT NOT NULL,
 area TEXT NOT NULL,
 severity TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'open',
 title TEXT NOT NULL,
 first_seen_at BIGINT NOT NULL,
 last_seen_at BIGINT NOT NULL,
 occurrences BIGINT NOT NULL DEFAULT 1,
 clean_checks BIGINT NOT NULL DEFAULT 0,
 evidence_json TEXT NOT NULL DEFAULT '[]',
 report_json TEXT NOT NULL DEFAULT '{}',
 correlation_id TEXT NOT NULL DEFAULT '',
 resolved_at BIGINT,
 recovery_verified_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sentinel_incident_active ON sentinel_incidents(owner_id,incident_key) WHERE status IN ('open','recovering');
CREATE INDEX IF NOT EXISTS idx_sentinel_incidents_owner ON sentinel_incidents(owner_id,status,last_seen_at DESC);
CREATE TABLE IF NOT EXISTS sentinel_runs (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 correlation_id TEXT NOT NULL,
 started_at BIGINT NOT NULL,
 finished_at BIGINT,
 status TEXT NOT NULL,
 checks BIGINT NOT NULL DEFAULT 0,
 open_incidents BIGINT NOT NULL DEFAULT 0,
 error TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sentinel_runs_owner ON sentinel_runs(owner_id,started_at DESC);

-- v202 Integration lifecycle + Alert Intelligence.
CREATE TABLE IF NOT EXISTS integration_checks (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  provider_key TEXT NOT NULL,
  check_key TEXT NOT NULL,
  ok INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '',
  checked_by TEXT NOT NULL DEFAULT 'system',
  checked_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS integration_checks_lookup ON integration_checks(owner_id,provider_key,check_key,checked_at);
CREATE TABLE IF NOT EXISTS integration_activation (
  owner_id TEXT NOT NULL,
  provider_key TEXT NOT NULL,
  activated_at BIGINT,
  activated_by TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  deactivated_at BIGINT,
  PRIMARY KEY (owner_id, provider_key)
);
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'high';
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS details_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS reminded_at BIGINT;
-- v202 one-time flood stop (idempotent, nothing deleted): pending e-mail / push deliveries of the pre-v202 alerts
-- that were raised once per queued availability row are cancelled; the alerts and their history stay.
-- v206 (RT-02): one-time — never again on a database where it ran (an owner's later edit stays).
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM schema_data_migrations WHERE key='schema:v202-outbox-flood-stop') THEN
UPDATE alert_outbox SET status='cancelled',last_error='v202: ομαδοποιήθηκε σε ένα συμβάν (Alert Intelligence)',updated_at=(extract(epoch from now())*1000)::bigint
 WHERE status='pending' AND alert_id IN (SELECT id FROM alerts WHERE alert_key ~ '^rel:outbox:[0-9]+$');
INSERT INTO schema_data_migrations(key,applied_at,how) VALUES ('schema:v202-outbox-flood-stop',(extract(epoch from now())*1000)::bigint,'applied');
END IF; END $$;
ALTER TABLE channel_sync_state ADD COLUMN IF NOT EXISTS failing_since BIGINT;
-- v205 (Phase 0): check-in while the room TV's clearing of the previous guest is not proven — 'warn' (default: the
-- check-in goes ahead, reception is warned and a high-priority alert is raised), 'block' (409 TV_PRIVACY_PENDING) or
-- 'off' (as before v205). Room Turnover never shows such a TV as ready, whatever the rule.
ALTER TABLE room_readiness_settings ADD COLUMN IF NOT EXISTS tv_privacy_checkin TEXT NOT NULL DEFAULT 'warn';
ALTER TABLE room_readiness_settings DROP CONSTRAINT IF EXISTS room_readiness_settings_tv_privacy_checkin_check;
ALTER TABLE room_readiness_settings ADD CONSTRAINT room_readiness_settings_tv_privacy_checkin_check CHECK (tv_privacy_checkin IN ('off','warn','block'));
-- v205: a departure whose TV had no clearing job (clearing switched on later) or whose clearing is stuck can be
-- settled by a member of staff who checked the TV by hand: such a departure gets a record with executor 'staff' and
-- status 'STAFF_CHECK' (never handed to a TV or the gateway — their claims select executor 'tv_agent' / 'gateway').
-- The room's last departure is looked up per room for the check-in rule and the privacy alert.
CREATE INDEX IF NOT EXISTS bookings_room_departure_idx ON bookings(owner_id, room_id, status, checked_out_at);
-- v206 (Phase 1): Corali TV installation identity. Additive only (rollback: the new columns / table are ignored by
-- v205; nothing existing is changed or deleted). One row per app installation (a random UUID created by Corali TV
-- ≥ 1.21 in its private storage — not a hardware id, not a secret; the screen token stays the authentication).
-- tv_screens.install_id = the room's VERIFIED installation, binding_version = changed on every enrollment /
-- approval / reassignment (a baseline or clearing made for an older binding is never accepted as proof).
-- Enrollment is staff-authorised (the room's 6-digit setup code, or «Έγκριση» in PMS → Corali TV); a second
-- installation for an enrolled room waits for staff (PENDING); nothing is revoked or deleted automatically.
CREATE TABLE IF NOT EXISTS tv_installations (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 install_id TEXT NOT NULL CHECK (install_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
 tv_screen_id BIGINT NOT NULL,
 room_id BIGINT NOT NULL,
 status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('APPROVED','PENDING','SUPERSEDED','REJECTED','UNBOUND')),
 status_code TEXT NOT NULL DEFAULT '',
 binding_version BIGINT NOT NULL DEFAULT 0,
 app_version BIGINT,
 enrolled_via TEXT NOT NULL DEFAULT '' CHECK (enrolled_via IN ('','setup_code','staff_approval','heartbeat')),
 first_seen_at BIGINT NOT NULL,
 last_seen_at BIGINT NOT NULL,
 decided_at BIGINT,
 decided_by TEXT,
 UNIQUE(owner_id, install_id)
);
CREATE INDEX IF NOT EXISTS tv_installations_screen_idx ON tv_installations(owner_id, tv_screen_id, status);
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS install_id TEXT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS binding_version BIGINT NOT NULL DEFAULT 0;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS bound_at BIGINT;
-- One room per verified installation (an installation bound to two rooms would be two «verified» TVs).
CREATE UNIQUE INDEX IF NOT EXISTS tv_screens_install_uniq ON tv_screens(owner_id, install_id) WHERE install_id IS NOT NULL;
-- The last identity mismatch seen with this screen's token (another installation, an old client on an enrolled TV,
-- an installation of another room): a staff-visible DEVICE_IDENTITY_MISMATCH alert until staff acknowledge it.
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS identity_mismatch_at BIGINT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS identity_mismatch_code TEXT NOT NULL DEFAULT '';
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS identity_mismatch_count BIGINT NOT NULL DEFAULT 0;
-- The binding the TV's saved baseline was made for (reported with bl=…; null = none / made before v206).
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS privacy_baseline_binding BIGINT;
-- The installation / binding a clearing run was handed to: its evidence is accepted only from the same ones.
ALTER TABLE tv_privacy_jobs ADD COLUMN IF NOT EXISTS install_id TEXT;
ALTER TABLE tv_privacy_jobs ADD COLUMN IF NOT EXISTS binding_version BIGINT;
-- v206 review: a verified installation that asks (with another room's staff code) to move to an occupied room keeps
-- its record and binding; the request is kept here until staff approve / reject it.
ALTER TABLE tv_installations ADD COLUMN IF NOT EXISTS requested_screen_id BIGINT;
-- v206 review: when the TV asked «authorize» for the current lease (a READY needs it).
ALTER TABLE tv_privacy_jobs ADD COLUMN IF NOT EXISTS authorized_at_ms BIGINT;
-- v206 (security decision): TV-device credentials. The installation's device key (created by Corali TV ≥ 1.21 in
-- its private storage, sent only in a request header) is kept as a SHA-256, fixed at first sight. Device sessions
-- (24 h, HttpOnly cookie in the TV's own WebView) bind the welcome page and its actions to the room's verified
-- installation and binding; a new binding invalidates them. Additive; v205 ignores both.
ALTER TABLE tv_installations ADD COLUMN IF NOT EXISTS device_key_hash TEXT;
CREATE TABLE IF NOT EXISTS tv_device_sessions (
 id_hash TEXT PRIMARY KEY,
 owner_id TEXT NOT NULL,
 tv_screen_id BIGINT NOT NULL,
 install_id TEXT NOT NULL,
 binding_version BIGINT NOT NULL,
 created_at BIGINT NOT NULL,
 expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS tv_device_sessions_screen_idx ON tv_device_sessions(owner_id, tv_screen_id, expires_at);
-- Which verified installation made a guest request / assistant proposal (null: a TV without a verified installation).
ALTER TABLE tv_requests ADD COLUMN IF NOT EXISTS install_id TEXT;
ALTER TABLE tv_assistant_actions ADD COLUMN IF NOT EXISTS install_id TEXT;
-- v206 (red team P1): a room's TV WITHOUT a verified installation (Corali TV ≤ 1.20) no longer gets the welcome page
-- (guest name, Wi-Fi, messages, requests) from the link alone. Its WebView gets a random HttpOnly cookie; the screen
-- shows a 6-digit pairing code; staff type that code in PMS → Corali TV (the code is read on the TV in the room). Only
-- the approved cookie gets the room's data. One approved pairing per room; a new approval replaces it, «Αποσύνδεση»
-- removes it; a verified installation (1.21) takes over without it. Only the cookie's SHA-256 is stored. Additive:
-- v204 / v205 ignore the table.
CREATE TABLE IF NOT EXISTS tv_legacy_pairings (
 id_hash TEXT PRIMARY KEY,
 owner_id TEXT NOT NULL,
 tv_screen_id BIGINT NOT NULL,
 status TEXT NOT NULL CHECK (status IN ('PENDING','APPROVED')),
 code TEXT,
 user_agent TEXT NOT NULL DEFAULT '',
 client_ip TEXT NOT NULL DEFAULT '',
 created_at BIGINT NOT NULL,
 last_seen_at BIGINT NOT NULL,
 approved_at BIGINT,
 approved_by TEXT
);
CREATE INDEX IF NOT EXISTS tv_legacy_pairings_screen_idx ON tv_legacy_pairings(owner_id, tv_screen_id, status, last_seen_at);
-- v207 (Corali TV 1.22, zero-touch): devices with an Android Keystore P-256 key (the private key never leaves the TV),
-- registered only inside a staff-opened install window, approved to a room only after a server-verified visual
-- correlation with the physical TV. Capabilities are active only with PASS evidence for the exact model + firmware +
-- mechanism, approved by a second admin. Additive only; v206 ignores every table here.
CREATE TABLE IF NOT EXISTS tv_install_windows (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 opened_at BIGINT NOT NULL,
 expires_at BIGINT NOT NULL,
 closed_at BIGINT,
 max_devices INTEGER NOT NULL,
 registered INTEGER NOT NULL DEFAULT 0,
 opened_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tv_devices (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 device_id TEXT NOT NULL,
 public_key_spki TEXT NOT NULL,
 status TEXT NOT NULL CHECK (status IN ('PENDING','ACTIVE','REPLACED','REVOKED','REJECTED','EXPIRED')),
 tv_screen_id BIGINT,
 binding_version BIGINT NOT NULL DEFAULT 0,
 manufacturer TEXT NOT NULL DEFAULT '',
 model TEXT NOT NULL DEFAULT '',
 device_name TEXT NOT NULL DEFAULT '',
 android_release TEXT NOT NULL DEFAULT '',
 sdk_int INTEGER,
 build_fingerprint TEXT NOT NULL DEFAULT '',
 app_version INTEGER,
 caps_json TEXT NOT NULL DEFAULT '{}',
 attestation TEXT NOT NULL DEFAULT 'NONE' CHECK (attestation IN ('NONE','SOFTWARE','HARDWARE_VERIFIED','INVALID')),
 attested_model TEXT,
 attested_fingerprint TEXT,
 key_security TEXT NOT NULL DEFAULT '',
 install_window_id BIGINT,
 identify_requested_at BIGINT,
 identify_requested_by TEXT,
 identify_nonce TEXT,
 identify_ack_at BIGINT,
 correlation TEXT,
 correlated_by TEXT,
 correlated_at BIGINT,
 first_ip TEXT NOT NULL DEFAULT '',
 last_ip TEXT NOT NULL DEFAULT '',
 created_at BIGINT NOT NULL,
 last_seen_at BIGINT NOT NULL,
 expires_at BIGINT,
 decided_at BIGINT,
 decided_by TEXT,
 replaced_by BIGINT,
 legacy_install_id TEXT,
 UNIQUE(owner_id, device_id)
);
ALTER TABLE tv_devices ADD COLUMN IF NOT EXISTS identify_nonce TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS tv_devices_one_active ON tv_devices(owner_id, tv_screen_id) WHERE status='ACTIVE';
CREATE INDEX IF NOT EXISTS tv_devices_status_idx ON tv_devices(owner_id, status, created_at);
CREATE TABLE IF NOT EXISTS tv_device_challenges (
 nonce_hash TEXT PRIMARY KEY,
 owner_id TEXT NOT NULL,
 device_id TEXT NOT NULL,
 purpose TEXT NOT NULL,
 expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS tv_device_challenges_dev_idx ON tv_device_challenges(owner_id, device_id, expires_at);
CREATE TABLE IF NOT EXISTS tv_device_sessions2 (
 id_hash TEXT PRIMARY KEY,
 owner_id TEXT NOT NULL,
 device_id TEXT NOT NULL,
 tv_screen_id BIGINT NOT NULL,
 binding_version BIGINT NOT NULL,
 created_at BIGINT NOT NULL,
 expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS tv_device_sessions2_dev_idx ON tv_device_sessions2(owner_id, device_id, expires_at);
CREATE TABLE IF NOT EXISTS tv_profiles (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 match_manufacturer TEXT NOT NULL,
 match_model TEXT NOT NULL,
 label TEXT NOT NULL,
 limits_json TEXT NOT NULL DEFAULT '{}',
 created_at BIGINT NOT NULL,
 created_by TEXT NOT NULL,
 UNIQUE(owner_id, match_manufacturer, match_model)
);
CREATE TABLE IF NOT EXISTS tv_capability_evidence (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 profile_id BIGINT NOT NULL,
 capability TEXT NOT NULL,
 mechanism TEXT NOT NULL,
 build_fingerprint TEXT NOT NULL,
 result TEXT NOT NULL CHECK (result IN ('PASS','FAIL','REVOKED')),
 method TEXT NOT NULL,
 evidence_json TEXT NOT NULL DEFAULT '{}',
 device_id TEXT,
 at BIGINT NOT NULL,
 by_user TEXT NOT NULL,
 approved_at BIGINT,
 approved_by TEXT
);
CREATE INDEX IF NOT EXISTS tv_capability_evidence_idx ON tv_capability_evidence(owner_id, profile_id, capability, build_fingerprint);
-- v207 / Corali TV 1.26: the TV's own lock watch (every Android user), per room: seconds since its last confirmed run,
-- its last error, when the PMS last heard it, and the protection state (SECURITY_DEGRADED is notified once per change).
CREATE TABLE IF NOT EXISTS tv_lock_watch (
 owner_id TEXT NOT NULL,
 room_id BIGINT NOT NULL,
 age INTEGER,
 error TEXT,
 seen_at BIGINT NOT NULL,
 security_state TEXT,
 degraded_since BIGINT,
 degraded_reason TEXT,
 notified_at BIGINT,
 PRIMARY KEY (owner_id, room_id)
);
-- (a test database created before these three columns existed gets them here; idempotent)
ALTER TABLE tv_lock_watch ADD COLUMN IF NOT EXISTS degraded_since BIGINT;
ALTER TABLE tv_lock_watch ADD COLUMN IF NOT EXISTS degraded_reason TEXT;
ALTER TABLE tv_lock_watch ADD COLUMN IF NOT EXISTS notified_at BIGINT;
CREATE TABLE IF NOT EXISTS tv_device_events (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 device_id TEXT NOT NULL,
 kind TEXT NOT NULL,
 detail_json TEXT NOT NULL DEFAULT '{}',
 at BIGINT NOT NULL,
 by_user TEXT
);
CREATE INDEX IF NOT EXISTS tv_device_events_dev_idx ON tv_device_events(owner_id, device_id, at);

-- v206: PostgreSQL 10 (production) re-adds the inline CHECK of «ADD COLUMN IF NOT EXISTS … CHECK» on EVERY run even
-- when the column exists (fixed in later PostgreSQL), so each install left one more copy: rate_plans_deposit_percent_check1…N,
-- tv_screens_privacy_executor_check1…N and tv_screens_power_off_mode_check1…N — the last ones with the OLD list,
-- which refused 'black_screen'. The columns above no longer carry inline checks; here the numbered copies are dropped,
-- the one named check is ensured, and any other CHECK repeated with the identical definition on a table is dropped.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT conrelid::regclass::text AS tbl, conname FROM pg_constraint
           WHERE contype='c' AND connamespace='public'::regnamespace
             AND conname ~ '^(rate_plans_deposit_percent|tv_screens_privacy_executor|tv_screens_power_off_mode)_check[0-9]+$'
  LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname); END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='rate_plans'::regclass AND conname='rate_plans_deposit_percent_check') THEN
    ALTER TABLE rate_plans ADD CONSTRAINT rate_plans_deposit_percent_check CHECK (deposit_percent IS NULL OR deposit_percent BETWEEN 0 AND 100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='tv_screens'::regclass AND conname='tv_screens_privacy_executor_check') THEN
    ALTER TABLE tv_screens ADD CONSTRAINT tv_screens_privacy_executor_check CHECK (privacy_executor IN ('gateway','tv_agent'));
  END IF;
  FOR r IN SELECT tbl, conname FROM (
             SELECT conrelid::regclass::text AS tbl, conname,
                    row_number() OVER (PARTITION BY conrelid, pg_get_constraintdef(oid) ORDER BY (conname ~ '_check[0-9]+$'), length(conname), conname) AS n
             FROM pg_constraint WHERE contype='c' AND connamespace='public'::regnamespace) d
           WHERE n > 1
  LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname); END LOOP;
END $$;
-- v207: reconciliation on every install / migration (idempotent). After a v207 → v206 → v207 rollback and roll-forward,
-- v206 staff actions (release, approval of a 1.21 TV) may have left a 1.22 device ACTIVE on a screen that no longer
-- names it. Such a device already has no access (sessions require the screen to name it); it is retired here so the
-- invariant «an ACTIVE device is the one its screen names» holds and the room can get a new 1.22 TV.
UPDATE tv_devices d SET status='REPLACED',decided_at=(extract(epoch from now())*1000)::bigint,decided_by='reconcile'
 WHERE d.status='ACTIVE' AND NOT EXISTS (SELECT 1 FROM tv_screens s WHERE s.owner_id=d.owner_id AND s.id=d.tv_screen_id AND s.install_id='tv2:'||d.device_id);
DELETE FROM tv_device_sessions2 x WHERE NOT EXISTS (SELECT 1 FROM tv_devices d WHERE d.owner_id=x.owner_id AND d.device_id=x.device_id AND d.status='ACTIVE');

-- v207 (owner decision 2/12/2026): how a capability PASS was approved — «two_person» (a second admin) or
-- «owner_verified» (the central administrator alone, after a fresh password / 2FA verification, audit-logged).
ALTER TABLE tv_capability_evidence ADD COLUMN IF NOT EXISTS approval_mode TEXT NOT NULL DEFAULT 'two_person';
-- the review record of an approval (who, how, when, what was confirmed, which proof commands) — owner review 2/12/2026
ALTER TABLE tv_capability_evidence ADD COLUMN IF NOT EXISTS review_json TEXT;
-- v207 / Corali TV 1.28 (owner directive 3/12/2026): per room, the check-out clearing may REMOVE the guest's Android
-- profiles (classified on the TV: created after the guest-free baseline, no protected flag). OFF by default; turned on
-- only for a separately approved pilot.
-- 1.28: per paired device (a re-paired TV starts with it off again); v207-only table, so no v206 row changes
ALTER TABLE tv_devices ADD COLUMN IF NOT EXISTS privacy_remove_profiles SMALLINT NOT NULL DEFAULT 0;
-- v207 account cleanup (owner directive «Account UI Cleanup: Next Engineering Phase»): per paired device, the check-out
-- clearing may REMOVE guest Google accounts in Android user 0 through the signed cleanup component (one account at a
-- time, PMS authorization before each destructive confirmation, fresh-read verification). OFF by default; reset to
-- off on re-pairing, revocation and any firmware / capability change. Development / emulator only until approved.
ALTER TABLE tv_devices ADD COLUMN IF NOT EXISTS privacy_remove_accounts SMALLINT NOT NULL DEFAULT 0;
-- per clearing job: the claim time (run 'claim', state L — caps how long the account step may keep the lease alive) and
-- every account run the PMS said «first» to (a hash of the TV's run nonce): F = first given, C = its single confirmation
-- given, X = abandoned for a newer run. «account-confirm» only for the current F run, once; a C run is never reused.
-- Cleared on every new claim and when the job ends. v207-only table (no v206 table changes).
CREATE TABLE IF NOT EXISTS tv_privacy_account_runs (
  owner_id TEXT NOT NULL,
  job_id BIGINT NOT NULL,
  run TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  PRIMARY KEY (owner_id, job_id, run)
);
-- v207 (final engineering): the hotel-account registry per TV installation (scripts/tv-account-registry.mjs). Tags are
-- salted on the TV (no names / e-mail addresses / plain hashes here). class: HOTEL | GUEST | UNKNOWN. v207-only tables.
CREATE TABLE IF NOT EXISTS tv_account_registry (
  owner_id TEXT NOT NULL,
  install_id TEXT NOT NULL,
  acct TEXT NOT NULL,
  class TEXT NOT NULL DEFAULT 'UNKNOWN',
  first_seen_ms BIGINT NOT NULL,
  absent_at_ms BIGINT,
  last_seen_ms BIGINT NOT NULL,
  gone_at_ms BIGINT,
  classified_by TEXT,
  classified_at_ms BIGINT,
  PRIMARY KEY (owner_id, install_id, acct)
);
CREATE TABLE IF NOT EXISTS tv_account_sight (
  owner_id TEXT NOT NULL,
  install_id TEXT NOT NULL,
  last_report_ms BIGINT NOT NULL,
  PRIMARY KEY (owner_id, install_id)
);
-- review: was Settings confirmed LOCKED (lock watch L, fresh, no error) at the last report / when each account appeared;
-- an account's appearance proves «the guest's» only between two locked reports. run target: bound at «account-first».
ALTER TABLE tv_account_sight ADD COLUMN IF NOT EXISTS last_locked SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE tv_account_registry ADD COLUMN IF NOT EXISTS appear_locked SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE tv_privacy_account_runs ADD COLUMN IF NOT EXISTS target TEXT;
-- v207 certification gates: EXPLICIT PROTECTED IDENTITIES (scripts/tv-account-registry.mjs). A hotel-wide secret
-- (pepper) per hotel; an identity = sha256("corali-ident|" + pepper + "|" + lower(account name) + "|" + type). Staff
-- enter a hotel account's address (never stored: only its identity), or the TVs report the identities of their
-- guest-free baseline's accounts. A TV never removes an account whose identity is protected, whatever its class.
CREATE TABLE IF NOT EXISTS tv_identity_pepper (
  owner_id TEXT PRIMARY KEY,
  pepper TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS tv_protected_identities (
  owner_id TEXT NOT NULL,
  ident TEXT NOT NULL,
  source TEXT NOT NULL,
  label TEXT,
  created_by TEXT,
  created_at_ms BIGINT NOT NULL,
  PRIMARY KEY (owner_id, ident)
);

-- C0 (commercial 2027): payment hold lifecycle. The Stripe Checkout id lets a cancelled payment be expired at Stripe
-- before the rooms are released; the booking link lets the return page show the confirmation; an async payment keeps
-- its hold while it settles; a payment that arrives when no room can be given is kept here for staff to refund.
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS provider_session_id TEXT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS fulfilled_booking_id BIGINT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS async_pending_at BIGINT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS unbooked_payment_provider TEXT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS unbooked_payment_reference TEXT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS unbooked_payment_cents BIGINT;
CREATE INDEX IF NOT EXISTS idx_booking_sessions_paid_no_room ON booking_sessions (owner_id, status) WHERE status = 'paid_no_room';

-- C0 (commercial 2027, D-11): a partner's catalogue change (new or edited service/price) waits for the hotel's approval
-- before guests see it. The live partner_items row is only written on approval.
CREATE TABLE IF NOT EXISTS partner_change_requests (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  partner_id BIGINT NOT NULL,
  item_id BIGINT,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_by BIGINT,
  created_at BIGINT NOT NULL,
  decided_by TEXT,
  decided_at BIGINT,
  reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_partner_change_requests_pending ON partner_change_requests (owner_id, status, created_at);
-- C0.4 (commercial 2027, D-16): every price written by the system (AI apply, automatic pricing) is kept as history:
-- who/what changed which nights, from which price to which price. Nothing here is ever rewritten.
CREATE TABLE IF NOT EXISTS price_change_log (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 source TEXT NOT NULL,
 actor TEXT NOT NULL DEFAULT '',
 room_type TEXT NOT NULL DEFAULT '',
 starts_on TEXT NOT NULL DEFAULT '',
 ends_on TEXT NOT NULL DEFAULT '',
 old_cents BIGINT,
 new_cents BIGINT,
 rule_id BIGINT,
 note TEXT NOT NULL DEFAULT '',
 created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_price_change_log ON price_change_log(owner_id,created_at);
-- C0.6 (commercial 2027, social R1): bulk messages are sent only with the owner's approval of the exact content.
-- approved_hash covers channels, audience, texts, image, WhatsApp template and rate; any change voids it.
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS approved_by BIGINT;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS approved_at BIGINT;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS approved_hash TEXT;

-- Commercial 2027 §7 — Unified AI Gateway and cost control (additive). Every Claude call made by the PMS goes through
-- lib/ai-gateway.ts: one row per API attempt (feature, model, tokens, estimated cost in micro-USD from the published
-- list price), and an optional monthly cap set by the owner. No cap row = no limit (calls are still recorded).
CREATE TABLE IF NOT EXISTS ai_usage (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 feature TEXT NOT NULL,
 model TEXT NOT NULL DEFAULT '',
 input_tokens BIGINT NOT NULL DEFAULT 0,
 output_tokens BIGINT NOT NULL DEFAULT 0,
 cache_write_tokens BIGINT NOT NULL DEFAULT 0,
 cache_read_tokens BIGINT NOT NULL DEFAULT 0,
 cost_micros BIGINT,
 status TEXT NOT NULL CHECK (status IN ('ok','error','blocked','unmetered')),
 http_status INT,
 created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_usage_owner_time ON ai_usage(owner_id,created_at);
CREATE TABLE IF NOT EXISTS ai_budget (
 owner_id TEXT PRIMARY KEY,
 monthly_cap_cents BIGINT CHECK (monthly_cap_cents IS NULL OR monthly_cap_cents BETWEEN 0 AND 10000000),
 warn_percent INT NOT NULL DEFAULT 80 CHECK (warn_percent BETWEEN 1 AND 100),
 updated_by BIGINT,
 updated_at BIGINT NOT NULL
);
-- Directive 2027 §5 — AI Gateway v2 (additive, new tables only + 2 columns on the v207 ai_budget). Each attempt reserves
-- its worst-case cost before it is sent (ai_reservations, under a per-owner advisory lock) and is settled after; a
-- reservation with no known cost (stream, error, interrupted worker) keeps counting. Per-feature caps; 50/80/100 %
-- alerts once per month; € shown with the owner's own rate; Anthropic's invoice per month for the estimate check.
ALTER TABLE ai_budget ADD COLUMN IF NOT EXISTS eur_per_usd NUMERIC(8,4);
ALTER TABLE ai_budget ADD COLUMN IF NOT EXISTS eur_rate_set_at BIGINT;
CREATE TABLE IF NOT EXISTS ai_reservations (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 feature TEXT NOT NULL,
 model TEXT NOT NULL DEFAULT '',
 reserved_micros BIGINT NOT NULL,
 counted_micros BIGINT,
 created_at BIGINT NOT NULL,
 settled_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_ai_reservations_owner_time ON ai_reservations(owner_id,created_at);
CREATE TABLE IF NOT EXISTS ai_feature_budget (
 owner_id TEXT NOT NULL,
 feature TEXT NOT NULL,
 monthly_cap_cents BIGINT NOT NULL CHECK (monthly_cap_cents BETWEEN 0 AND 10000000),
 updated_by BIGINT,
 updated_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id,feature)
);
CREATE TABLE IF NOT EXISTS ai_budget_alerts (
 owner_id TEXT NOT NULL,
 month_start BIGINT NOT NULL,
 threshold INT NOT NULL,
 spent_micros BIGINT NOT NULL,
 created_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id,month_start,threshold)
);
CREATE TABLE IF NOT EXISTS ai_invoices (
 owner_id TEXT NOT NULL,
 month_start BIGINT NOT NULL,
 invoiced_cents BIGINT NOT NULL CHECK (invoiced_cents BETWEEN 0 AND 100000000),
 entered_by BIGINT,
 entered_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id,month_start)
);
-- Directive 2027 §4 — Unified Approval Center decisions (additive, new table only). One row per attempt (approved,
-- rejected, refused, failed, already decided); at most one live decision per item (partial unique index, PostgreSQL
-- 9.5+/10 compatible) and one result per idempotency key.
CREATE TABLE IF NOT EXISTS approval_decisions (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 source TEXT NOT NULL,
 item_id BIGINT NOT NULL,
 decision TEXT NOT NULL,
 content_hash TEXT NOT NULL,
 actor_id BIGINT,
 idempotency_key TEXT NOT NULL,
 outcome TEXT NOT NULL,
 code TEXT NOT NULL DEFAULT '',
 reason TEXT NOT NULL DEFAULT '',
 created_at BIGINT NOT NULL,
 finished_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_approval_decisions_key ON approval_decisions(owner_id,idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_approval_decisions_live ON approval_decisions(owner_id,source,item_id) WHERE outcome IN ('executing','approved','rejected');
CREATE INDEX IF NOT EXISTS idx_approval_decisions_owner ON approval_decisions(owner_id,id);
-- Directive 2027 §3 — Booking Economics: commission and direct-cost parameters as dated versions (a booking uses the
-- version valid on its check-in / check-out date; a version never reaches into a locked month), the OTA's own monthly
-- commission invoice (entered by the owner), and immutable monthly snapshots (insert-only; a re-lock is a new row).
CREATE TABLE IF NOT EXISTS channel_commission_versions (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 channel TEXT NOT NULL,
 commission_percent NUMERIC(5,2) NOT NULL CHECK (commission_percent BETWEEN 0 AND 60),
 payment_fee_percent NUMERIC(5,2) NOT NULL CHECK (payment_fee_percent BETWEEN 0 AND 20),
 valid_from TEXT NOT NULL,
 reason TEXT NOT NULL DEFAULT '',
 set_by BIGINT,
 set_at BIGINT NOT NULL,
 UNIQUE (owner_id, channel, valid_from)
);
CREATE TABLE IF NOT EXISTS economics_cost_versions (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('per_stay','per_night')),
 amount_cents BIGINT NOT NULL CHECK (amount_cents >= 0),
 valid_from TEXT NOT NULL,
 reason TEXT NOT NULL DEFAULT '',
 set_by BIGINT,
 set_at BIGINT NOT NULL,
 UNIQUE (owner_id, kind, valid_from)
);
CREATE TABLE IF NOT EXISTS ota_invoices (
 owner_id TEXT NOT NULL,
 channel TEXT NOT NULL,
 month TEXT NOT NULL,
 invoiced_cents BIGINT NOT NULL CHECK (invoiced_cents >= 0),
 reference TEXT NOT NULL DEFAULT '',
 set_by BIGINT,
 set_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id, channel, month)
);
CREATE TABLE IF NOT EXISTS economics_snapshots (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 period TEXT NOT NULL,
 engine_version TEXT NOT NULL,
 params_json TEXT NOT NULL,
 params_hash TEXT NOT NULL,
 rows_json TEXT NOT NULL,
 rows_hash TEXT NOT NULL,
 totals_json TEXT NOT NULL,
 created_by BIGINT,
 created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_economics_snapshots_owner_period ON economics_snapshots(owner_id,period);
-- Directive 2027 §7 Γ+ (1) — Guest Identity: staff decisions «same guest» / «different guests» for a pair of identity keys
-- (e:<real e-mail> or b:<booking id>). Identities are computed from bookings + these decisions; nothing else is stored.
CREATE TABLE IF NOT EXISTS guest_identity_decisions (
 owner_id TEXT NOT NULL,
 key_a TEXT NOT NULL,
 key_b TEXT NOT NULL,
 same BOOLEAN NOT NULL,
 decided_by BIGINT,
 decided_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id, key_a, key_b),
 CHECK (key_a < key_b)
);
-- S2 marketing assets (Social Manager · Media Asset & Rights Management, owner decision 9).
-- Every photo / video used publicly carries who made it, where it came from, the licence and its end, whether people
-- are pictured and the consent record. Status PENDING_RIGHTS → APPROVED (a person, never the AI) → EXPIRED / WITHDRAWN.
-- The CHECKs make the database itself refuse an APPROVED row without a person's confirmation and the required facts.
-- asset_versions keeps every change (who, when, the full rights snapshot). Only new tables; nothing existing changes.
CREATE TABLE IF NOT EXISTS marketing_assets (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 title TEXT NOT NULL DEFAULT '',
 kind TEXT NOT NULL DEFAULT 'image' CHECK (kind IN ('image','video','audio')),
 origin TEXT NOT NULL CHECK (origin IN ('room_photo','upload')),
 origin_ref TEXT NOT NULL,
 mime TEXT NOT NULL DEFAULT '',
 byte_size BIGINT NOT NULL DEFAULT 0,
 sha256 TEXT NOT NULL DEFAULT '',
 data_base64 TEXT,
 public_data_base64 TEXT,
 metadata_json TEXT NOT NULL DEFAULT '{}',
 has_location BOOLEAN NOT NULL DEFAULT false,
 needs_location_strip BOOLEAN NOT NULL DEFAULT true,
 creator TEXT NOT NULL DEFAULT '',
 source TEXT NOT NULL DEFAULT '',
 licence TEXT NOT NULL DEFAULT '',
 licence_expires_at BIGINT,
 people_pictured TEXT NOT NULL DEFAULT 'unknown' CHECK (people_pictured IN ('yes','no','unknown')),
 consent_ref TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'PENDING_RIGHTS' CHECK (status IN ('PENDING_RIGHTS','APPROVED','EXPIRED','WITHDRAWN')),
 confirmed_by BIGINT,
 confirmed_at BIGINT,
 withdrawn_by BIGINT,
 withdrawn_at BIGINT,
 withdrawn_reason TEXT NOT NULL DEFAULT '',
 expired_at BIGINT,
 version BIGINT NOT NULL DEFAULT 1,
 created_by BIGINT,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL,
 UNIQUE (owner_id, origin, origin_ref),
 CONSTRAINT marketing_assets_approved_by_person CHECK (status <> 'APPROVED' OR (confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL AND creator <> '' AND source <> '' AND licence <> '' AND people_pictured <> 'unknown' AND NOT needs_location_strip)),
 CONSTRAINT marketing_assets_consent CHECK (people_pictured <> 'yes' OR status NOT IN ('APPROVED','EXPIRED') OR consent_ref <> '')
);
CREATE INDEX IF NOT EXISTS idx_marketing_assets_status ON marketing_assets(owner_id,status,licence_expires_at);
CREATE TABLE IF NOT EXISTS asset_versions (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 asset_id BIGINT NOT NULL REFERENCES marketing_assets(id) ON DELETE CASCADE,
 version BIGINT NOT NULL,
 change TEXT NOT NULL CHECK (change IN ('registered','rights_confirmed','withdrawn','expired')),
 status TEXT NOT NULL,
 actor_kind TEXT NOT NULL CHECK (actor_kind IN ('staff','system')),
 actor_id BIGINT,
 snapshot_json TEXT NOT NULL,
 created_at BIGINT NOT NULL,
 UNIQUE (asset_id, version),
 CHECK (actor_kind = 'system' OR actor_id IS NOT NULL),
 CHECK (change <> 'rights_confirmed' OR actor_kind = 'staff')
);
CREATE INDEX IF NOT EXISTS idx_asset_versions_asset ON asset_versions(owner_id,asset_id,version);
-- S3 attribution (Social Manager S3 · Revenue Intelligence & Direct Booking Booster). Only new nullable columns and new
-- tables; nothing existing changes. Attribution is recorded by the booking engine's own checkout (sanitised, length-
-- limited, never used as money input) and copied to the bookings it creates. PostgreSQL 10 compatible.
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS utm_source TEXT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS utm_medium TEXT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS utm_campaign TEXT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS utm_content TEXT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS utm_term TEXT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS cid TEXT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS lead_id TEXT;
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS landing_at BIGINT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS utm_source TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS utm_medium TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS utm_campaign TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS utm_content TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS utm_term TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cid TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS lead_id TEXT;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS landing_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_bookings_owner_cid ON bookings(owner_id,cid);
-- Owner-set targets for the opportunity engine and the guard rails of marketing offers (one row per owner).
CREATE TABLE IF NOT EXISTS marketing_settings (
 owner_id TEXT PRIMARY KEY,
 occupancy_target_percent BIGINT NOT NULL DEFAULT 75 CHECK (occupancy_target_percent BETWEEN 1 AND 100),
 settings_json TEXT NOT NULL DEFAULT '{}',
 updated_by BIGINT,
 updated_at BIGINT NOT NULL
);
-- Marketing offers: a proposal with its guard-rail result; the promo code itself lives in coupons (purpose 'marketing')
-- and stays INACTIVE until the owner approves the exact proposal (content_hash). Never an automatic discount.
CREATE TABLE IF NOT EXISTS marketing_offers (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 coupon_id BIGINT NOT NULL,
 code TEXT NOT NULL,
 proposal_json TEXT NOT NULL,
 content_hash TEXT NOT NULL,
 guard_json TEXT NOT NULL DEFAULT '{}',
 status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','withdrawn')),
 created_by BIGINT,
 created_at BIGINT NOT NULL,
 decided_by BIGINT,
 decided_at BIGINT,
 decision_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_marketing_offers_owner_status ON marketing_offers(owner_id,status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_marketing_offers_owner_code ON marketing_offers(owner_id,code);
-- S4 ads (Social Manager S4 · Meta Ads, owner decision 8). Only new tables; nothing existing changes.
-- ads_settings: the ad account (sandbox by default), the encrypted token, the app daily limit (the monthly limit is
-- marketing_settings.maxMonthlyAdsCents, default 0 = no ads) and the Ads kill switch. ad_campaigns: proposal (exact
-- approved content + hash), lifecycle draft → pending_approval → approved → creating/uncertain → created (PAUSED on
-- Meta) → active → paused / ended, Meta ids saved step by step (idempotent creation), spend totals and reconciliation.
-- The CHECKs make the database refuse an approved / created / active / paused row without a matching owner approval,
-- and an active row without the person who activated it. No Pixel / CAPI / custom audience column exists.
CREATE TABLE IF NOT EXISTS ads_settings (
 owner_id TEXT PRIMARY KEY,
 ad_account_id TEXT NOT NULL DEFAULT '',
 page_id TEXT NOT NULL DEFAULT '',
 sandbox BOOLEAN NOT NULL DEFAULT true,
 token_encrypted TEXT,
 token_expires_at BIGINT,
 daily_limit_cents BIGINT NOT NULL DEFAULT 0 CHECK (daily_limit_cents >= 0),
 near_limit_percent BIGINT NOT NULL DEFAULT 90 CHECK (near_limit_percent BETWEEN 50 AND 100),
 kill_switch BOOLEAN NOT NULL DEFAULT false,
 kill_switch_at BIGINT,
 kill_switch_by BIGINT,
 kill_switch_reason TEXT NOT NULL DEFAULT '',
 updated_by BIGINT,
 updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS ad_campaigns (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 name TEXT NOT NULL,
 cid TEXT NOT NULL,
 objective TEXT NOT NULL CHECK (objective IN ('OUTCOME_TRAFFIC','OUTCOME_AWARENESS','OUTCOME_ENGAGEMENT')),
 stay_from TEXT NOT NULL,
 stay_to TEXT NOT NULL,
 run_from TEXT NOT NULL,
 run_until TEXT NOT NULL,
 daily_budget_cents BIGINT NOT NULL CHECK (daily_budget_cents > 0),
 lifetime_budget_cents BIGINT NOT NULL CHECK (lifetime_budget_cents >= daily_budget_cents),
 expected_cost_cents BIGINT NOT NULL CHECK (expected_cost_cents >= 0 AND expected_cost_cents <= lifetime_budget_cents),
 measurement TEXT NOT NULL CHECK (measurement IN ('cid_clicks_bookings')),
 asset_id BIGINT,
 proposal_json TEXT NOT NULL,
 content_hash TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','approved','rejected','creating','uncertain','created','active','paused','ended')),
 submitted_at BIGINT,
 approval_request_id BIGINT,
 approved_hash TEXT,
 approved_by BIGINT,
 approved_at BIGINT,
 decision_reason TEXT NOT NULL DEFAULT '',
 idempotency_key TEXT,
 meta_mode TEXT CHECK (meta_mode IN ('fake','sandbox','live')),
 meta_campaign_id TEXT,
 meta_adset_id TEXT,
 meta_creative_id TEXT,
 meta_ad_id TEXT,
 meta_image_hash TEXT,
 meta_creative_version BIGINT,
 needs_meta_update BOOLEAN NOT NULL DEFAULT false,
 create_step TEXT,
 uncertain_step TEXT,
 create_started_at BIGINT,
 create_attempts BIGINT NOT NULL DEFAULT 0,
 activated_by BIGINT,
 activated_at BIGINT,
 paused_reason TEXT NOT NULL DEFAULT '',
 paused_by BIGINT,
 paused_at BIGINT,
 pause_requested_at BIGINT,
 ended_at BIGINT,
 spend_cents BIGINT NOT NULL DEFAULT 0,
 impressions BIGINT NOT NULL DEFAULT 0,
 clicks BIGINT NOT NULL DEFAULT 0,
 last_sync_at BIGINT,
 last_sync_error TEXT NOT NULL DEFAULT '',
 sync_failures BIGINT NOT NULL DEFAULT 0,
 reconcile_diff_cents BIGINT NOT NULL DEFAULT 0,
 last_error TEXT NOT NULL DEFAULT '',
 version BIGINT NOT NULL DEFAULT 1,
 created_by BIGINT,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL,
 UNIQUE (owner_id, cid),
 CONSTRAINT ad_campaigns_owner_approval CHECK (status NOT IN ('approved','creating','uncertain','created','active','paused') OR (approved_by IS NOT NULL AND approved_hash = content_hash)),
 CONSTRAINT ad_campaigns_activated_by_person CHECK (status <> 'active' OR activated_by IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_ad_campaigns_owner_status ON ad_campaigns(owner_id,status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ad_campaigns_idempotency ON ad_campaigns(owner_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ad_campaigns_meta_campaign ON ad_campaigns(owner_id,meta_campaign_id) WHERE meta_campaign_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS ad_campaign_events (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 campaign_id BIGINT NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
 event TEXT NOT NULL,
 from_status TEXT,
 to_status TEXT,
 actor_kind TEXT NOT NULL CHECK (actor_kind IN ('staff','system')),
 actor_id BIGINT,
 detail_json TEXT,
 created_at BIGINT NOT NULL,
 CHECK (actor_kind = 'system' OR actor_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_ad_campaign_events_campaign ON ad_campaign_events(owner_id,campaign_id,id);
-- One row per submission for approval: the Approval Center decides a submission (item = this id), so a changed
-- campaign is a NEW item that needs a new decision; earlier submissions of the same campaign become «superseded».
CREATE TABLE IF NOT EXISTS ad_approval_requests (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 campaign_id BIGINT NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
 content_hash TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','superseded')),
 created_by BIGINT,
 created_at BIGINT NOT NULL,
 decided_by BIGINT,
 decided_at BIGINT
);
CREATE INDEX IF NOT EXISTS idx_ad_approval_requests_pending ON ad_approval_requests(owner_id,status,campaign_id);
CREATE TABLE IF NOT EXISTS ad_spend_daily (
 owner_id TEXT NOT NULL,
 campaign_id BIGINT NOT NULL REFERENCES ad_campaigns(id) ON DELETE CASCADE,
 day TEXT NOT NULL,
 spend_cents BIGINT NOT NULL DEFAULT 0 CHECK (spend_cents >= 0),
 impressions BIGINT NOT NULL DEFAULT 0,
 clicks BIGINT NOT NULL DEFAULT 0,
 synced_at BIGINT NOT NULL,
 PRIMARY KEY (owner_id, campaign_id, day)
);
CREATE INDEX IF NOT EXISTS idx_ad_spend_daily_day ON ad_spend_daily(owner_id,day);
-- S6 inbox (Social Manager S6 · Social Inbox & controlled automatic service, owner decision 4). Only new nullable
-- columns on social_messages and new tables; nothing existing changes. Comments / mentions are stored in social_messages
-- (kind 'comment' / 'mention'; NULL = direct message, as before) with the same (owner_id, external_id) dedupe. A lead is
-- one open conversation per sender, assigned to reception, with priority, SLA and full history. Automatic replies are
-- governed by inbox_settings.activation_step: 1 = suggestions only (default), 2 = auto-send in pms-test only,
-- 3 = production — the CHECK makes the database refuse step 3 without the owner's explicit, recorded approval.
ALTER TABLE social_messages ADD COLUMN IF NOT EXISTS kind TEXT;
ALTER TABLE social_messages ADD COLUMN IF NOT EXISTS lead_id BIGINT;
ALTER TABLE social_messages ADD COLUMN IF NOT EXISTS thread_ref TEXT;
CREATE INDEX IF NOT EXISTS idx_social_messages_lead ON social_messages(owner_id,lead_id);
CREATE TABLE IF NOT EXISTS marketing_leads (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 platform TEXT NOT NULL,
 sender_id TEXT NOT NULL,
 sender_name TEXT NOT NULL DEFAULT '',
 source_kind TEXT NOT NULL DEFAULT 'dm' CHECK (source_kind IN ('dm','comment','mention')),
 status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','assigned','waiting_guest','won','lost','closed')),
 priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
 assigned_role TEXT NOT NULL DEFAULT 'reception' CHECK (assigned_role IN ('reception','owner')),
 assigned_to BIGINT,
 intents_json TEXT NOT NULL DEFAULT '[]',
 language TEXT,
 needs_human BOOLEAN NOT NULL DEFAULT true,
 human_reasons_json TEXT NOT NULL DEFAULT '[]',
 sla_due_at BIGINT NOT NULL,
 first_response_at BIGINT,
 last_inbound_at BIGINT NOT NULL,
 booking_id BIGINT,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_marketing_leads_open ON marketing_leads(owner_id,platform,sender_id) WHERE status IN ('new','assigned','waiting_guest');
CREATE INDEX IF NOT EXISTS idx_marketing_leads_queue ON marketing_leads(owner_id,status,sla_due_at);
CREATE TABLE IF NOT EXISTS marketing_lead_events (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 lead_id BIGINT NOT NULL REFERENCES marketing_leads(id) ON DELETE CASCADE,
 kind TEXT NOT NULL,
 actor_kind TEXT NOT NULL CHECK (actor_kind IN ('staff','system','guest')),
 actor_id BIGINT,
 detail_json TEXT NOT NULL DEFAULT '{}',
 created_at BIGINT NOT NULL,
 CHECK (actor_kind <> 'staff' OR actor_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_marketing_lead_events_lead ON marketing_lead_events(owner_id,lead_id,created_at);
-- One reply suggestion per incoming message: classification, the decision (auto-allowed / human), the pre-send checks
-- and what happened to it (sent unchanged / edited / discarded / auto-sent / blocked) — the step-1 measurement.
CREATE TABLE IF NOT EXISTS inbox_suggestions (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 message_id BIGINT NOT NULL,
 lead_id BIGINT NOT NULL,
 intents_json TEXT NOT NULL DEFAULT '[]',
 confidence NUMERIC(4,3) NOT NULL DEFAULT 0,
 language TEXT,
 classifier TEXT NOT NULL CHECK (classifier IN ('ai','fallback')),
 decision TEXT NOT NULL CHECK (decision IN ('auto_allowed','human')),
 human_reasons_json TEXT NOT NULL DEFAULT '[]',
 draft_text TEXT,
 draft_hash TEXT,
 facts_json TEXT NOT NULL DEFAULT '{}',
 checks_json TEXT NOT NULL DEFAULT '{}',
 status TEXT NOT NULL DEFAULT 'suggested' CHECK (status IN ('suggested','sent_unchanged','sent_edited','discarded','auto_sent','blocked')),
 sent_text TEXT,
 sent_by BIGINT,
 sent_at BIGINT,
 created_at BIGINT NOT NULL,
 UNIQUE (owner_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_inbox_suggestions_lead ON inbox_suggestions(owner_id,lead_id,created_at);
-- Every outgoing inbox reply, written before the platform is called (one send = one time): sending → sent / failed /
-- uncertain (never retried automatically; a person resolves an uncertain one).
CREATE TABLE IF NOT EXISTS inbox_outbox (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 lead_id BIGINT NOT NULL,
 suggestion_id BIGINT,
 idempotency_key TEXT NOT NULL,
 platform TEXT NOT NULL,
 recipient TEXT NOT NULL,
 reply_to TEXT,
 body TEXT NOT NULL,
 mode TEXT NOT NULL CHECK (mode IN ('auto','staff')),
 status TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending','sent','failed','uncertain')),
 external_id TEXT,
 error TEXT,
 sent_by BIGINT,
 created_at BIGINT NOT NULL,
 finished_at BIGINT,
 UNIQUE (owner_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS inbox_settings (
 owner_id TEXT PRIMARY KEY,
 activation_step BIGINT NOT NULL DEFAULT 1 CHECK (activation_step IN (1,2,3)),
 production_approved_by BIGINT,
 production_approved_at BIGINT,
 production_approval_text TEXT,
 updated_by BIGINT,
 updated_at BIGINT NOT NULL,
 CONSTRAINT inbox_settings_production_owner_flag CHECK (activation_step <> 3 OR (production_approved_by IS NOT NULL AND production_approved_at IS NOT NULL AND production_approval_text = 'ΕΓΚΡΙΝΩ ΑΥΤΟΜΑΤΕΣ ΑΠΑΝΤΗΣΕΙΣ ΣΤΗΝ ΠΑΡΑΓΩΓΗ'))
);
-- Reviews: detected topics and a draft reply without personal data; critical ones go to reception and the owner.
CREATE TABLE IF NOT EXISTS marketing_review_drafts (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 source TEXT NOT NULL CHECK (source IN ('feedback','manual')),
 source_ref TEXT NOT NULL,
 rating BIGINT CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
 language TEXT NOT NULL DEFAULT 'en',
 topics_json TEXT NOT NULL DEFAULT '[]',
 critical BOOLEAN NOT NULL DEFAULT false,
 draft_reply TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','discarded')),
 decided_by BIGINT,
 decided_at BIGINT,
 created_by BIGINT,
 created_at BIGINT NOT NULL,
 UNIQUE (owner_id, source, source_ref)
);
-- UGC: tags / mentions of the hotel, the reuse-permission request and its answer; a granted file becomes an S2 asset
-- (PENDING_RIGHTS — a person still confirms the rights there).
CREATE TABLE IF NOT EXISTS ugc_mentions (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 platform TEXT NOT NULL,
 external_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('tag','mention','story_mention')),
 author_id TEXT,
 author_handle TEXT NOT NULL DEFAULT '',
 media_ref TEXT,
 permalink TEXT,
 caption TEXT NOT NULL DEFAULT '',
 permission_status TEXT NOT NULL DEFAULT 'none' CHECK (permission_status IN ('none','requested','granted','declined')),
 requested_by BIGINT,
 requested_at BIGINT,
 answered_by BIGINT,
 answered_at BIGINT,
 permission_evidence TEXT NOT NULL DEFAULT '',
 asset_id BIGINT,
 created_at BIGINT NOT NULL,
 UNIQUE (owner_id, platform, external_id),
 CHECK (permission_status <> 'granted' OR (answered_by IS NOT NULL AND permission_evidence <> ''))
);
-- S5 content studio (Social Manager S5 · AI Content Studio & Content Calendar, owner decisions 5-7). New tables and
-- new nullable columns on social_posts only; nothing existing changes. brand_profiles = the one source of the hotel's
-- official facts (guest assistant, studio, truth check). content_items = one platform / format / language variant;
-- the owner approves the SHA-256 of canonical_content (Approval Center, also in a weekly / monthly batch: a changed
-- item loses only its own approval). An approved Graph item becomes a social_posts row in status 'scheduled'
-- (account, asset, format per post); TikTok stays a manual package (URL stored when posted). Kill switches per
-- channel / campaign stop the publisher and cancel what waits; only the owner releases them. social_publish_log
-- feeds the publisher's rate limit. PostgreSQL 10 compatible.
CREATE TABLE IF NOT EXISTS brand_profiles (
 owner_id TEXT PRIMARY KEY,
 profile_json TEXT NOT NULL DEFAULT '{}',
 version BIGINT NOT NULL DEFAULT 1,
 updated_by BIGINT,
 updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS content_items (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 format TEXT NOT NULL CHECK (format IN ('facebook_feed','facebook_story','facebook_reel','instagram_feed','instagram_reel','instagram_story','tiktok_video')),
 platform TEXT NOT NULL CHECK (platform IN ('facebook','instagram','tiktok')),
 language TEXT NOT NULL CHECK (language IN ('el','en','fr','de','it','es')),
 market TEXT NOT NULL DEFAULT 'INTL',
 topic TEXT NOT NULL DEFAULT 'general',
 caption TEXT NOT NULL DEFAULT '',
 hashtags_json TEXT NOT NULL DEFAULT '[]',
 cta TEXT NOT NULL DEFAULT '',
 brief TEXT NOT NULL DEFAULT '',
 video_script TEXT NOT NULL DEFAULT '',
 staff_brief TEXT NOT NULL DEFAULT '',
 link_url TEXT NOT NULL DEFAULT '',
 link_check_json TEXT,
 asset_id BIGINT,
 account_key TEXT NOT NULL DEFAULT '',
 campaign_key TEXT NOT NULL DEFAULT '',
 opportunity_id TEXT,
 suggestion_key TEXT,
 scheduled_at BIGINT,
 status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','approved','scheduled','rejected','cancelled','published','failed','uncertain')),
 written_by TEXT NOT NULL DEFAULT 'staff' CHECK (written_by IN ('ai','fallback','staff')),
 checks_json TEXT NOT NULL DEFAULT '{}',
 ready BOOLEAN NOT NULL DEFAULT false,
 canonical_content TEXT NOT NULL DEFAULT '',
 content_hash TEXT NOT NULL DEFAULT '',
 approved_hash TEXT,
 approved_by BIGINT,
 approved_at BIGINT,
 social_post_id BIGINT,
 expires_at BIGINT,
 manual_url TEXT,
 manual_published_by BIGINT,
 manual_published_at BIGINT,
 blocked_reason TEXT,
 decision_reason TEXT NOT NULL DEFAULT '',
 created_by BIGINT,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL,
 UNIQUE (owner_id, suggestion_key),
 CONSTRAINT content_items_approved_hash CHECK (status NOT IN ('approved','scheduled','published') OR (approved_hash IS NOT NULL AND approved_by IS NOT NULL AND approved_hash = content_hash))
);
CREATE INDEX IF NOT EXISTS idx_content_items_owner_sched ON content_items(owner_id,scheduled_at);
CREATE INDEX IF NOT EXISTS idx_content_items_owner_status ON content_items(owner_id,status);
CREATE TABLE IF NOT EXISTS marketing_kill_switches (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 scope TEXT NOT NULL CHECK (scope IN ('channel','campaign')),
 scope_key TEXT NOT NULL,
 active BOOLEAN NOT NULL DEFAULT true,
 reason TEXT NOT NULL DEFAULT '',
 engaged_by BIGINT,
 engaged_at BIGINT NOT NULL,
 released_by BIGINT,
 released_at BIGINT,
 UNIQUE (owner_id, scope, scope_key)
);
CREATE TABLE IF NOT EXISTS social_publish_log (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 account_key TEXT NOT NULL,
 channel TEXT NOT NULL,
 post_id BIGINT NOT NULL,
 at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_social_publish_log_rate ON social_publish_log(owner_id,account_key,at);
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS content_item_id BIGINT;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS asset_id BIGINT;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS account_key TEXT;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS format TEXT;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS campaign_key TEXT;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS blocked_reason TEXT;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS expires_at BIGINT;
ALTER TABLE social_posts ADD COLUMN IF NOT EXISTS cancelled_at BIGINT;
-- S7 analytics (Social Manager S7 · Analytics, Continuous Improvement, Owner Commercial Dashboard). New tables only;
-- nothing existing changes and nothing here writes bookings, prices, budgets or campaigns. marketing_analytics_settings
-- = the owner's measurement settings (attribution window, VAT % for revenue excluding VAT — NULL means not set, so the
-- net contribution is reported as unknown —, the OTA whose configured commission prices the «commission saved», the
-- minimum sample before an incremental estimate is shown). marketing_ab_tests = the A/B registry: KPI, baseline,
-- dates, audience, arms and the minimum sample per arm are fixed (definition_hash) before the test starts; a winner can
-- be recorded only when completed. marketing_proposals = the weekly continuous-improvement proposals; they wait in the
-- Approval Center and approving one only records the decision (it never raises a budget or acts by itself).
-- marketing_weekly_reports = one stored weekly report per owner and week (Greek text, data, reasoning, uncertainty).
-- PostgreSQL 10 compatible.
CREATE TABLE IF NOT EXISTS marketing_analytics_settings (
 owner_id TEXT PRIMARY KEY,
 attribution_window_days BIGINT NOT NULL DEFAULT 7 CHECK (attribution_window_days BETWEEN 1 AND 30),
 vat_percent NUMERIC(5,2) CHECK (vat_percent IS NULL OR vat_percent BETWEEN 0 AND 30),
 reference_ota TEXT NOT NULL DEFAULT 'booking.com',
 min_sample_bookings BIGINT NOT NULL DEFAULT 10 CHECK (min_sample_bookings BETWEEN 5 AND 1000),
 updated_by BIGINT,
 updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS marketing_ab_tests (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 name TEXT NOT NULL,
 hypothesis TEXT NOT NULL DEFAULT '',
 kpi TEXT NOT NULL CHECK (kpi IN ('bookings','revenue','booking_rate_per_click','ctr','cpa')),
 baseline_value NUMERIC(14,4) NOT NULL CHECK (baseline_value >= 0),
 min_sample_per_arm BIGINT NOT NULL CHECK (min_sample_per_arm BETWEEN 1 AND 1000000),
 start_date TEXT NOT NULL,
 end_date TEXT NOT NULL,
 audience TEXT NOT NULL,
 arms_json TEXT NOT NULL,
 definition_hash TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','running','completed','stopped')),
 result_json TEXT,
 winner TEXT,
 created_by BIGINT,
 created_at BIGINT NOT NULL,
 started_by BIGINT,
 started_at BIGINT,
 decided_by BIGINT,
 decided_at BIGINT,
 updated_at BIGINT NOT NULL,
 CHECK (end_date > start_date),
 CHECK (status <> 'completed' OR (result_json IS NOT NULL AND decided_by IS NOT NULL)),
 CHECK (winner IS NULL OR status = 'completed')
);
CREATE TABLE IF NOT EXISTS marketing_proposals (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 week_start TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('strategy','content','audience','budget','pause','test')),
 dedupe_key TEXT NOT NULL,
 title_el TEXT NOT NULL,
 title_en TEXT NOT NULL,
 reasoning_el TEXT NOT NULL,
 uncertainty_el TEXT NOT NULL,
 evidence_json TEXT NOT NULL DEFAULT '{}',
 content TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
 created_at BIGINT NOT NULL,
 decided_by BIGINT,
 decided_at BIGINT,
 decision_reason TEXT NOT NULL DEFAULT '',
 UNIQUE (owner_id, week_start, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_marketing_proposals_owner_status ON marketing_proposals(owner_id,status);
CREATE TABLE IF NOT EXISTS marketing_weekly_reports (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 week_start TEXT NOT NULL,
 week_end TEXT NOT NULL,
 report_json TEXT NOT NULL,
 text_el TEXT NOT NULL,
 created_by BIGINT,
 created_at BIGINT NOT NULL,
 UNIQUE (owner_id, week_start)
);
-- Social Manager · Video & Reels (server-side editor). New tables only; marketing_assets gains kind 'audio' in its
-- CREATE TABLE (new databases; older ones: docs/social-manager/VIDEO-REELS-EL.md). Video / audio bytes live on disk
-- (MARKETING_MEDIA_DIR, outside the application folder); marketing_media_files holds the relative path, the ffprobe
-- facts, the poster and — for music — the licence URL / attribution. marketing_asset_sources lists the sources of a
-- rendered video: the render is usable only while every source is (withdraw / expiry of a source stops the render).
-- video_recipes = the edit recipe (versioned, hashed); video_render_jobs = the render queue (idempotent per recipe hash
-- and kind, lease, progress); video_upload_sessions = chunked uploads from phones. PostgreSQL 10 compatible.
CREATE TABLE IF NOT EXISTS marketing_media_files (
 asset_id BIGINT PRIMARY KEY REFERENCES marketing_assets(id) ON DELETE CASCADE,
 owner_id TEXT NOT NULL,
 storage_path TEXT NOT NULL,
 poster_base64 TEXT,
 probe_json TEXT NOT NULL DEFAULT '{}',
 duration_ms BIGINT,
 width BIGINT,
 height BIGINT,
 licence_url TEXT NOT NULL DEFAULT '',
 attribution_required BOOLEAN NOT NULL DEFAULT false,
 attribution_text TEXT NOT NULL DEFAULT '',
 render_job_id BIGINT,
 recipe_hash TEXT,
 created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS marketing_asset_sources (
 owner_id TEXT NOT NULL,
 asset_id BIGINT NOT NULL REFERENCES marketing_assets(id) ON DELETE CASCADE,
 source_asset_id BIGINT NOT NULL,
 PRIMARY KEY (asset_id, source_asset_id)
);
CREATE TABLE IF NOT EXISTS video_upload_sessions (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 token TEXT NOT NULL UNIQUE,
 kind TEXT NOT NULL CHECK (kind IN ('video','audio')),
 title TEXT NOT NULL DEFAULT '',
 expected_bytes BIGINT NOT NULL,
 received_bytes BIGINT NOT NULL DEFAULT 0,
 temp_name TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','failed')),
 asset_id BIGINT,
 error TEXT,
 created_by BIGINT NOT NULL,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL,
 expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS video_recipes (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 title TEXT NOT NULL DEFAULT '',
 content_item_id BIGINT,
 recipe_json TEXT NOT NULL,
 recipe_hash TEXT NOT NULL,
 version BIGINT NOT NULL DEFAULT 1,
 created_by BIGINT NOT NULL,
 updated_by BIGINT NOT NULL,
 created_at BIGINT NOT NULL,
 updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_video_recipes_owner ON video_recipes(owner_id,updated_at);
CREATE TABLE IF NOT EXISTS video_render_jobs (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 recipe_id BIGINT NOT NULL,
 recipe_hash TEXT NOT NULL,
 recipe_json TEXT NOT NULL,
 sources_json TEXT NOT NULL DEFAULT '[]',
 kind TEXT NOT NULL CHECK (kind IN ('preview','final')),
 status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed','cancelled')),
 progress INTEGER NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0,
 lease_owner TEXT,
 lease_until BIGINT,
 output_path TEXT,
 output_asset_id BIGINT,
 duration_ms BIGINT,
 error TEXT,
 requested_by BIGINT NOT NULL,
 created_at BIGINT NOT NULL,
 started_at BIGINT,
 finished_at BIGINT,
 updated_at BIGINT NOT NULL,
 UNIQUE (owner_id, recipe_hash, kind)
);
CREATE INDEX IF NOT EXISTS idx_video_render_jobs_status ON video_render_jobs(owner_id,status);

-- Social Manager · automatic subtitles (speech-to-text). New tables only; nothing existing changes. OFF by default:
-- enabled=false, no key, and the AI gateway feature 'marketing_transcribe' has no cap row (= 0 = disabled). The API key
-- is stored only encrypted (AES-256-GCM with PMS_DOCUMENT_KEY) and is never returned to the browser.
CREATE TABLE IF NOT EXISTS marketing_transcribe_settings (
 owner_id TEXT PRIMARY KEY,
 enabled BOOLEAN NOT NULL DEFAULT false,
 provider TEXT NOT NULL DEFAULT 'fake' CHECK (provider IN ('fake','openai')),
 model TEXT NOT NULL DEFAULT '',
 endpoint_host TEXT NOT NULL DEFAULT 'api.openai.com',
 key_encrypted TEXT,
 price_micros_per_min BIGINT NOT NULL DEFAULT 6000 CHECK (price_micros_per_min BETWEEN 0 AND 1000000),
 updated_by BIGINT,
 updated_at BIGINT NOT NULL
);
-- One transcript per asset version + file + requested language: a re-run returns it and pays nothing.
CREATE TABLE IF NOT EXISTS marketing_transcripts (
 id BIGSERIAL PRIMARY KEY,
 owner_id TEXT NOT NULL,
 asset_id BIGINT NOT NULL REFERENCES marketing_assets(id) ON DELETE CASCADE,
 asset_version BIGINT NOT NULL,
 media_sha256 TEXT NOT NULL,
 language_requested TEXT NOT NULL CHECK (language_requested IN ('el','en','auto')),
 language TEXT NOT NULL DEFAULT '',
 provider TEXT NOT NULL,
 model TEXT NOT NULL DEFAULT '',
 duration_sec NUMERIC(10,3) NOT NULL DEFAULT 0,
 chunks INTEGER NOT NULL DEFAULT 1,
 cost_micros BIGINT NOT NULL DEFAULT 0,
 segments_json TEXT NOT NULL,
 created_at BIGINT NOT NULL,
 UNIQUE (owner_id, asset_id, asset_version, media_sha256, language_requested)
);
CREATE INDEX IF NOT EXISTS idx_marketing_transcripts_asset ON marketing_transcripts(owner_id,asset_id);

-- Owner 13/12/2026 («ελάχιστη και μέγιστη ένταση»): a minimum volume per room. One nullable column (no default) on the
-- existing tv_sound_policies; nothing else changes. The range 0–100 and min ≤ default ≤ max are kept by the code
-- (normalizeSoundPolicy) — no inline CHECK in ADD COLUMN IF NOT EXISTS (PG10 rule).
ALTER TABLE tv_sound_policies ADD COLUMN IF NOT EXISTS min_volume INTEGER;

-- Review finding 7 (TOTP replay): the last 30-second TOTP step accepted per user. A code is accepted only for a strictly
-- newer step (UPDATE … WHERE totp_last_step IS NULL OR totp_last_step < $step), so the same code cannot be used twice
-- (login and step-up). One nullable column (no default, no CHECK) on the existing pms_staff_users; reset to NULL
-- whenever the secret changes. Nothing else changes.
ALTER TABLE pms_staff_users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT;

-- Multi-room booking money split: what each room of the checkout costs on its own (one-room quote for that room, in
-- room_allocations order, JSON [{"roomId":..,"cents":..}]), so each room's reservation and folio carry its own price and
-- a later guest date change of one room compares like with like. One nullable column (no default) on the existing
-- booking_sessions; sessions without it (created before) are split as before. Nothing else changes.
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS room_prices_json TEXT;

-- Multi-room online booking: the checkout session each room's reservation came from, so a later guest date change of
-- one room knows it holds only its share of the booking's per-booking / per-night charges. One nullable column (no
-- default) on the existing bookings; NULL for every other booking (and those created before). Nothing else changes.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_session_id BIGINT;

-- The reservations of one online checkout (bookings.booking_session_id) are looked up on every money path of a stay
-- (scripts/payment-progress-core sameStaySql: holds, authorizations, per-room splits). One partial index on the existing
-- bookings, only for rows that have a session; nothing else changes.
CREATE INDEX IF NOT EXISTS idx_bookings_session ON bookings(owner_id, booking_session_id) WHERE booking_session_id IS NOT NULL;

-- Review 14 (card hold capture): when a staff capture of a card hold was sent to Stripe, so the hourly re-read waits from
-- it while the row keeps its created_at (the hold's own time, which the Stripe reconciliation windows on). One nullable
-- column (no default) on the existing payment_transactions; NULL on every other row. Nothing else changes.
ALTER TABLE payment_transactions ADD COLUMN IF NOT EXISTS capture_sent_at BIGINT;

-- Owner 15/12/2026 («να υπάρχει ένδειξη στο PMS σε ποια γλώσσα είναι η τηλεόραση κάθε στιγμή»): the Android language the
-- room's TV reports in its regular check (Corali TV ≥ 1.31, BCP-47 such as «es-ES») and when it last reported it. Two
-- nullable columns on the existing tv_screens; NULL until the TV reports. Nothing else changes.
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS system_locale TEXT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS system_locale_at BIGINT;
-- TV language reviews 15/12/2026: when a booking got its current room (a guest moved between rooms keeps the check-in
-- time of the first room). One nullable column on the existing bookings, written by the PMS wherever it changes a
-- booking's room; NULL for a booking never moved (its check-in time is used). Nothing else changes.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS room_assigned_at BIGINT;
-- 11th review 16/12/2026: a reception notice sent to ALL rooms is the hotel's (kept when a guest leaves a room); a
-- message sent to chosen rooms (even several: a family's rooms) is for the guests in them and expires when they leave.
-- (nullable, no default: older rows = NULL = treated as not «all», i.e. the guests')
ALTER TABLE tv_messages ADD COLUMN IF NOT EXISTS to_all BIGINT;
ALTER TABLE tv_messages ADD COLUMN IF NOT EXISTS booking_id BIGINT;
-- 3rd review 17/12/2026: whose «Do not disturb» it is (the booking that switched it on, from the TV or the guest's phone):
-- a departure or a check-in clears only the DND that is not another in-house guest's. One nullable column on the
-- existing tv_screens; NULL for a DND set before it existed (cleared as before). Nothing else changes.
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS dnd_booking_id BIGINT;
-- v207.5 (owner 19/12/2026): the last time the presence sensor SAW someone (the TV turns on at the check-in on the first motion)
ALTER TABLE room_ac_devices ADD COLUMN IF NOT EXISTS presence_motion_at BIGINT;
-- v207.5 review (19/12/2026): the last time the presence sensor saw the room EMPTY — after a room approved during a stay,
-- the TV counts motion only once the staff have left (scripts/tv-command-core.mjs agentStayWant).
ALTER TABLE room_ac_devices ADD COLUMN IF NOT EXISTS presence_empty_at BIGINT;
-- v207.7 (owner 19/12/2026): surcharge on one-night stays — percentage, arrival period (none = all year) and room
-- categories (room_types JSON array, [] = all); switched on / off in the PMS (Τιμές → Μία νύχτα). New table only.
CREATE TABLE IF NOT EXISTS one_night_surcharges (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  percent BIGINT NOT NULL DEFAULT 20,
  starts_on TEXT,
  ends_on TEXT,
  room_types TEXT NOT NULL DEFAULT '[]',
  active BIGINT NOT NULL DEFAULT 1,
  updated_at BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS one_night_surcharges_owner_idx ON one_night_surcharges (owner_id);
-- v207.7: hotel messages scheduled for later reach the room TVs and the guests' phones when they start (cron).
-- Nullable, no default: messages saved before this version have deliver_pending NULL, so nothing old is ever sent.
ALTER TABLE guest_announcements ADD COLUMN IF NOT EXISTS on_tv BIGINT;
ALTER TABLE guest_announcements ADD COLUMN IF NOT EXISTS deliver_pending BIGINT;
ALTER TABLE guest_announcements ADD COLUMN IF NOT EXISTS delivered_at BIGINT;
-- sent / tv_none / tv_failed / failed / ended / late / no_audience / booking_gone (shown in the PMS list)
ALTER TABLE guest_announcements ADD COLUMN IF NOT EXISTS deliver_result TEXT;
CREATE INDEX IF NOT EXISTS guest_announcements_pending_idx ON guest_announcements (owner_id, starts_at) WHERE deliver_pending=1;
-- Booking history (owner 26/12/2026): the reservation page reads the staff audit trail of one booking
-- (link sent, card action, receipt, ID view) by entity. Index only; no table or column changes.
CREATE INDEX IF NOT EXISTS idx_audit_logs_owner_entity_id ON audit_logs (owner_id, entity_name, entity_id);
-- Next package 26/12/2026 (Π2, Stripe refunds): one row per Stripe refund and reservation it is booked to — written once
-- by whichever path sees the refund first (the «Επιστροφή μέσω Stripe» button or the charge.refunded / refund.* webhook),
-- so a refund is never put on the folio twice. `folio_entry_id`: its «Επιστροφή» line; `reversal_entry_id`: the line
-- that cancels it when Stripe later reports the refund failed. New table only; nothing else changes.
CREATE TABLE IF NOT EXISTS stripe_refunds (
  owner_id TEXT NOT NULL,
  refund_id TEXT NOT NULL,
  booking_id BIGINT NOT NULL,
  payment_intent_id TEXT NOT NULL,
  amount_cents BIGINT NOT NULL,
  status TEXT NOT NULL,
  source TEXT NOT NULL,
  folio_entry_id BIGINT,
  reversal_entry_id BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (owner_id, refund_id, booking_id)
);
CREATE INDEX IF NOT EXISTS stripe_refunds_intent_idx ON stripe_refunds (owner_id, payment_intent_id);
CREATE INDEX IF NOT EXISTS stripe_refunds_booking_idx ON stripe_refunds (owner_id, booking_id);
-- Next package 26/12/2026 (Stripe payment list): the booking number given to an online checkout before it is paid, so
-- the Stripe payment carries it (description, metadata, statement descriptor); fulfilment gives it to the first room.
-- One nullable column (no default) on the existing booking_sessions; NULL on every older row (a new number as before).
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS booking_reference TEXT;
-- Guest messages & hotel notifications (owner 26/12/2026): settings of the hotel's own notifications (e-mails and
-- WhatsApp numbers entered in the PMS, per-event switches; WhatsApp off by default — each message costs money with
-- Meta) and of the unpaid-booking reminder (on, after 10 minutes); the hotel-notification outbox (one row per event and
-- change, written in the transaction that made the change, sent by the message cron); one row per booking session that
-- got the unpaid-booking reminder (its unique key is the claim: at most one reminder per session). New tables only.
CREATE TABLE IF NOT EXISTS booking_notice_settings (
  owner_id TEXT PRIMARY KEY,
  emails_json TEXT NOT NULL DEFAULT '[]',
  whatsapp_json TEXT NOT NULL DEFAULT '[]',
  events_json TEXT NOT NULL DEFAULT '{}',
  email_enabled BIGINT NOT NULL DEFAULT 1,
  whatsapp_enabled BIGINT NOT NULL DEFAULT 0,
  abandoned_enabled BIGINT NOT NULL DEFAULT 1,
  abandoned_minutes BIGINT NOT NULL DEFAULT 10,
  updated_by TEXT,
  updated_at BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS hotel_alerts (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  event TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  booking_id BIGINT,
  session_id BIGINT,
  source TEXT NOT NULL DEFAULT '',
  actor_label TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts BIGINT NOT NULL DEFAULT 0,
  delivered_json TEXT NOT NULL DEFAULT '[]',
  last_error TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  sent_at BIGINT,
  UNIQUE (owner_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS hotel_alerts_due_idx ON hotel_alerts (owner_id, status, created_at);
CREATE TABLE IF NOT EXISTS abandoned_reminders (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  session_id BIGINT NOT NULL,
  guest_email TEXT NOT NULL,
  check_in TEXT NOT NULL,
  check_out TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing',
  reason TEXT,
  provider_reference TEXT,
  last_error TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  UNIQUE (owner_id, session_id)
);
CREATE INDEX IF NOT EXISTS abandoned_reminders_stay_idx ON abandoned_reminders (owner_id, guest_email, check_in, check_out);
-- v208 (owner 26/12/2026): «Κλείσιμο κρατήσεων για περίοδο». A closed period is a booking restriction row with stop_sell=1
-- (so the booking engine, guest date changes and the Channex restriction push close it like any stop sell) marked
-- kind='closed_period', with an optional message to the guest. Nullable, no default: existing restrictions keep kind NULL.
ALTER TABLE booking_restrictions ADD COLUMN IF NOT EXISTS kind TEXT;
ALTER TABLE booking_restrictions ADD COLUMN IF NOT EXISTS guest_message TEXT;
-- v208: each selected extra of an online checkout (id, names, quantity, amount) so the folio gets one line per extra with
-- its name and reception gets a «prepare before arrival» order. NULL for sessions created before (one generic line, as before).
ALTER TABLE booking_sessions ADD COLUMN IF NOT EXISTS extras_breakdown TEXT;
-- Owner request 26/12/2026: Tuya smart locks (PMS → Έξυπνες κλειδαριές) and a door code per booking. New tables only.
-- smart_locks: the Tuya lock of a room (switched off by default); dp_codes = the data point names the lock reports.
CREATE TABLE IF NOT EXISTS smart_locks (
  owner_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  room_id BIGINT,
  name TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  enabled BIGINT NOT NULL DEFAULT 0,
  online BIGINT NOT NULL DEFAULT 0,
  battery BIGINT,
  battery_state TEXT,
  dp_codes TEXT NOT NULL DEFAULT '[]',
  state_json TEXT,
  synced_at BIGINT,
  logs_synced_at BIGINT,
  error TEXT NOT NULL DEFAULT '',
  updated_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_id, device_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS smart_locks_room_idx ON smart_locks (owner_id, room_id) WHERE room_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS smart_lock_settings (
  owner_id TEXT PRIMARY KEY,
  settings_json TEXT NOT NULL DEFAULT '{}',
  updated_by BIGINT,
  updated_at BIGINT NOT NULL DEFAULT 0
);
-- door_codes: per booking (purpose 'booking') or the owner's test codes ('test'). The code itself only encrypted;
-- mode offline (no gateway, cannot be cancelled early) / online (through a gateway, deleted at Tuya on revoke).
CREATE TABLE IF NOT EXISTS door_codes (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  booking_id BIGINT,
  room_id BIGINT,
  device_id TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT 'booking',
  mode TEXT NOT NULL DEFAULT 'offline',
  status TEXT NOT NULL DEFAULT 'active',
  code_encrypted TEXT NOT NULL DEFAULT '',
  clear_code_encrypted TEXT NOT NULL DEFAULT '',
  tuya_password_id TEXT NOT NULL DEFAULT '',
  stay_key TEXT NOT NULL DEFAULT '',
  valid_from BIGINT,
  valid_to BIGINT,
  error TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  attempts BIGINT NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'automation',
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  revoked_at BIGINT,
  sent_at BIGINT
);
CREATE INDEX IF NOT EXISTS door_codes_booking_idx ON door_codes (owner_id, booking_id);
CREATE UNIQUE INDEX IF NOT EXISTS door_codes_one_active_idx ON door_codes (owner_id, booking_id) WHERE purpose='booking' AND status='active';
-- lock_identities: who an unlock id the lock reports is (a cleaner's fingerprint, the owner's card …).
CREATE TABLE IF NOT EXISTS lock_identities (
  owner_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  unlock_family TEXT NOT NULL,
  unlock_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  staff_user_id BIGINT,
  updated_at BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_id, device_id, unlock_family, unlock_id)
);
-- lock_events: entries (unlocks from outside) imported from the open logs, and lock / door state changes; the exit
-- is only an estimate from the room's presence sensor (exit_estimated_at). event_key makes imports idempotent.
CREATE TABLE IF NOT EXISTS lock_events (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  room_id BIGINT,
  event_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'entry',
  happened_at BIGINT NOT NULL,
  approx BIGINT NOT NULL DEFAULT 0,
  method TEXT NOT NULL DEFAULT '',
  unlock_id TEXT NOT NULL DEFAULT '',
  who TEXT NOT NULL DEFAULT '',
  booking_id BIGINT,
  staff_user_id BIGINT,
  door_code_id BIGINT,
  exit_estimated_at BIGINT,
  imported_at BIGINT NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS lock_events_key_idx ON lock_events (owner_id, device_id, event_key);
CREATE INDEX IF NOT EXISTS lock_events_room_idx ON lock_events (owner_id, room_id, happened_at);
-- Review 26/12/2026 (door codes): a staff «Νέος κωδικός» (manual = 1: kept when automatic codes are off), an old code
-- that still opens the door marked cleared on the lock by staff (who / when), and the new code of a replaced one sent
-- to the guest again (resend_state: pending / sending / sent / no_email / skipped / failed). Nullable, no default.
ALTER TABLE door_codes ADD COLUMN IF NOT EXISTS manual BIGINT;
ALTER TABLE door_codes ADD COLUMN IF NOT EXISTS cleared_at BIGINT;
ALTER TABLE door_codes ADD COLUMN IF NOT EXISTS cleared_by BIGINT;
ALTER TABLE door_codes ADD COLUMN IF NOT EXISTS resend_state TEXT;

-- T6 (27/12/2026): «Πληρωμή χωρίς κράτηση» — how staff resolved an online payment that ended `paid_no_room` (refund in
-- Stripe, or resolved outside the PMS with a note). No row = open. A new table only (PG10-safe, nothing rewritten).
CREATE TABLE IF NOT EXISTS unbooked_payment_resolutions (
  owner_id TEXT NOT NULL,
  session_id BIGINT NOT NULL,
  payment_reference TEXT NOT NULL,
  state TEXT NOT NULL,
  attempt BIGINT NOT NULL,
  refund_id TEXT,
  refund_cents BIGINT,
  last_error TEXT,
  note TEXT,
  actor TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (owner_id, session_id)
);
CREATE INDEX IF NOT EXISTS unbooked_payment_resolutions_ref_idx ON unbooked_payment_resolutions (owner_id, payment_reference);

-- Owner 30/12/2026: the online check-in «Your preferences (optional)» fields, managed in the PMS (built-ins on/off and
-- relabelled, the owner's own fields added / removed). No row = today's form. A new table only (PG10-safe).
CREATE TABLE IF NOT EXISTS checkin_form_settings (
  owner_id TEXT PRIMARY KEY,
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_by BIGINT,
  updated_at BIGINT NOT NULL
);

-- Owner 30/12/2026: the booking form «Important access information» box, managed in the PMS (shown or not, guest
-- confirmation required or not, the owner's own title / text / checkbox wording). No row = today's box. A new table only
-- (PG10-safe).
CREATE TABLE IF NOT EXISTS booking_access_settings (
  owner_id TEXT PRIMARY KEY,
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_by BIGINT,
  updated_at BIGINT NOT NULL
);

-- Owner 02/01/2027: sales per room type (PMS → Δωμάτια → Τύποι δωματίων). One price per night for every room of a type
-- (NULL = the rooms' own prices, today's rule) and how many rooms of the type are sold online (NULL = all); periods
-- with another online number. Keyed by rooms.room_type. No row = today's behaviour. New tables only (PG10-safe).
CREATE TABLE IF NOT EXISTS room_type_settings (
  owner_id TEXT NOT NULL,
  room_type TEXT NOT NULL,
  base_rate_cents BIGINT,
  online_limit BIGINT,
  updated_by BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (owner_id, room_type)
);
CREATE TABLE IF NOT EXISTS room_type_limits (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  room_type TEXT NOT NULL,
  starts_on TEXT NOT NULL,
  ends_on TEXT NOT NULL,
  online_limit BIGINT NOT NULL,
  created_by BIGINT,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS room_type_limits_owner_idx ON room_type_limits (owner_id, room_type, starts_on);
