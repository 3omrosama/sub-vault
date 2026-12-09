CREATE TYPE "public"."asset_lifecycle_event_type" AS ENUM('created', 'renewed', 'transferred', 'ssl_reissued', 'ip_assigned', 'ip_released', 'specs_updated', 'expired', 'decommissioned', 'subscription_linked', 'subscription_unlinked');--> statement-breakpoint
CREATE TYPE "public"."asset_status" AS ENUM('active', 'expiring_soon', 'expired', 'decommissioned');--> statement-breakpoint
CREATE TYPE "public"."asset_type" AS ENUM('domain', 'server', 'ssl_certificate', 'other');--> statement-breakpoint
CREATE TYPE "public"."billing_cycle" AS ENUM('Monthly', 'Quarterly', 'Semi-Annual', 'Annually', 'Biennially', 'Custom');--> statement-breakpoint
CREATE TYPE "public"."currency_code" AS ENUM('USD', 'EUR', 'EGP', 'SAR', 'GBP');--> statement-breakpoint
CREATE TYPE "public"."ip_assignment_type" AS ENUM('public_static', 'private', 'floating', 'elastic', 'failover', 'vpn');--> statement-breakpoint
CREATE TYPE "public"."notification_channel_type" AS ENUM('in_app', 'email', 'telegram');--> statement-breakpoint
CREATE TYPE "public"."notification_delivery_status" AS ENUM('pending', 'sending', 'delivered', 'failed', 'dead_letter');--> statement-breakpoint
CREATE TYPE "public"."notification_severity" AS ENUM('overdue', 'urgent', 'upcoming');--> statement-breakpoint
CREATE TYPE "public"."notification_source" AS ENUM('subscription', 'asset', 'obligation');--> statement-breakpoint
CREATE TYPE "public"."obligation_status" AS ENUM('open', 'partially_paid', 'overdue', 'settled', 'waived', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."obligation_type" AS ENUM('renewal_due', 'overdue_renewal', 'unpaid_invoice', 'contract_commitment');--> statement-breakpoint
CREATE TYPE "public"."payment_method_type" AS ENUM('Credit Card', 'Debit Card', 'PayPal', 'Bank Transfer', 'Other');--> statement-breakpoint
CREATE TYPE "public"."payment_record_status" AS ENUM('Paid', 'Refunded', 'Failed', 'Voided');--> statement-breakpoint
CREATE TYPE "public"."renewal_event_type" AS ENUM('Renewed', 'Manual Adjustment', 'Cancelled', 'Expired', 'Created', 'Reactivated');--> statement-breakpoint
CREATE TYPE "public"."secret_access_action" AS ENUM('created', 'revealed', 'rotated', 'metadata_updated', 'deleted', 'shredded');--> statement-breakpoint
CREATE TYPE "public"."secret_type" AS ENUM('provider_login', 'api_key', 'ssh_key', 'database_credential', 'license_key', 'other');--> statement-breakpoint
CREATE TYPE "public"."subscription_owner_scope" AS ENUM('Personal', 'Company');--> statement-breakpoint
CREATE TYPE "public"."subscription_status" AS ENUM('Active', 'Pending', 'Expired', 'Cancelled');--> statement-breakpoint
CREATE TYPE "public"."workspace_role" AS ENUM('owner', 'admin', 'finance', 'member', 'viewer');--> statement-breakpoint
CREATE TYPE "public"."workspace_type" AS ENUM('personal', 'company');--> statement-breakpoint
CREATE TABLE "organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(160) NOT NULL,
	"slug" varchar(80) NOT NULL,
	"billing_email" "citext",
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"refresh_token_hash" char(64) NOT NULL,
	"token_family_id" uuid NOT NULL,
	"active_workspace_id" uuid,
	"ip_address" "inet",
	"user_agent" text,
	"last_reauth_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_refresh_token_hash_unique" UNIQUE("refresh_token_hash")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" "citext" NOT NULL,
	"password_hash" text NOT NULL,
	"full_name" varchar(120) NOT NULL,
	"avatar_url" text,
	"preferred_language" varchar(5) DEFAULT 'en' NOT NULL,
	"preferred_theme" varchar(10) DEFAULT 'dark' NOT NULL,
	"sidebar_collapsed" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"email_verified_at" timestamp with time zone,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "chk_users_preferred_language" CHECK ("users"."preferred_language" IN ('en', 'ar')),
	CONSTRAINT "chk_users_preferred_theme" CHECK ("users"."preferred_theme" IN ('dark', 'light'))
);
--> statement-breakpoint
CREATE TABLE "workspace_invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"email" "citext" NOT NULL,
	"role" "workspace_role" NOT NULL,
	"token_hash" char(64) NOT NULL,
	"invited_by" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_invitations_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "chk_workspace_invitations_non_owner" CHECK ("workspace_invitations"."role" <> 'owner')
);
--> statement-breakpoint
CREATE TABLE "workspace_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"role" "workspace_role" NOT NULL,
	"invited_by" uuid,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid,
	"name" varchar(120) NOT NULL,
	"slug" varchar(80) NOT NULL,
	"type" "workspace_type" NOT NULL,
	"created_by" uuid NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "categories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"slug" varchar(64),
	"name" varchar(100) NOT NULL,
	"name_ar" varchar(100) DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"color" varchar(16) NOT NULL,
	"icon" varchar(40) NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_categories_id_ws" UNIQUE("id","workspace_id")
);
--> statement-breakpoint
CREATE TABLE "payment_methods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" varchar(120) NOT NULL,
	"type" "payment_method_type" NOT NULL,
	"reference" varchar(120) NOT NULL,
	"last4" char(4),
	"card_brand" varchar(32),
	"currency" "currency_code" NOT NULL,
	"expiry_hint" varchar(16),
	"notes" text DEFAULT '' NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_payment_methods_id_ws" UNIQUE("id","workspace_id"),
	CONSTRAINT "chk_pm_last4_digits" CHECK ("payment_methods"."last4" IS NULL OR "payment_methods"."last4" ~ '^[0-9]{4}$'),
	CONSTRAINT "chk_pm_reference_no_pan" CHECK (regexp_replace("payment_methods"."reference", '[\s\-]+', '', 'g') !~ '[0-9]{13,19}'),
	CONSTRAINT "chk_pm_name_no_pan" CHECK (regexp_replace("payment_methods"."name", '[\s\-]+', '', 'g') !~ '[0-9]{13,19}'),
	CONSTRAINT "chk_pm_notes_no_pan" CHECK (regexp_replace("payment_methods"."notes", '[\s\-]+', '', 'g') !~ '[0-9]{13,19}'),
	CONSTRAINT "chk_pm_reference_no_cvv" CHECK ("payment_methods"."reference" !~* '\y(cvv|cvc|cid|cvv2|security\s*code|card\s*pin)\y\s*[:=#-]?\s*[0-9]{3,4}\y'),
	CONSTRAINT "chk_pm_notes_no_cvv" CHECK ("payment_methods"."notes" !~* '\y(cvv|cvc|cid|cvv2|security\s*code|card\s*pin)\y\s*[:=#-]?\s*[0-9]{3,4}\y')
);
--> statement-breakpoint
CREATE TABLE "providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" varchar(140) NOT NULL,
	"logo_text" varchar(16) NOT NULL,
	"logo_color" varchar(16) NOT NULL,
	"logo_url" text,
	"website" text DEFAULT '' NOT NULL,
	"support_contact" varchar(160) DEFAULT '' NOT NULL,
	"default_category_id" uuid,
	"notes" text DEFAULT '' NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_providers_id_ws" UNIQUE("id","workspace_id")
);
--> statement-breakpoint
CREATE TABLE "workspace_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"default_currency" "currency_code" DEFAULT 'USD' NOT NULL,
	"default_reminder_days" smallint[] DEFAULT ARRAY[30, 14, 7, 3, 1]::smallint[] NOT NULL,
	"exchange_rates_enabled" boolean DEFAULT false NOT NULL,
	"exchange_base_currency" "currency_code" DEFAULT 'USD' NOT NULL,
	"exchange_rates_updated_at" timestamp with time zone,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "renewal_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"subscription_name_snapshot" varchar(180) NOT NULL,
	"payment_record_id" uuid,
	"event_date" date NOT NULL,
	"type" "renewal_event_type" NOT NULL,
	"previous_renewal_date" date,
	"new_renewal_date" date,
	"amount" numeric(14, 2),
	"currency" "currency_code",
	"notes" text DEFAULT '' NOT NULL,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_renewal_events_amount_nonneg" CHECK ("renewal_events"."amount" IS NULL OR "renewal_events"."amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"owner_user_id" uuid,
	"owner_scope" "subscription_owner_scope" DEFAULT 'Company' NOT NULL,
	"name" varchar(180) NOT NULL,
	"category_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL,
	"payment_method_id" uuid,
	"provider_website" text DEFAULT '' NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" "subscription_status" DEFAULT 'Active' NOT NULL,
	"account_email" varchar(255) DEFAULT '' NOT NULL,
	"account_username" varchar(160),
	"price" numeric(14, 2) NOT NULL,
	"tax_and_fees" numeric(14, 2) DEFAULT '0.00' NOT NULL,
	"currency" "currency_code" NOT NULL,
	"billing_cycle" "billing_cycle" NOT NULL,
	"custom_cycle_days" integer,
	"purchase_date" date NOT NULL,
	"start_date" date NOT NULL,
	"last_payment_date" date,
	"next_renewal_date" date NOT NULL,
	"expiration_date" date NOT NULL,
	"auto_renewal" boolean DEFAULT true NOT NULL,
	"invoice_number" varchar(100) DEFAULT '' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"related_asset" varchar(255) DEFAULT '' NOT NULL,
	"internal_reference" varchar(120) DEFAULT '' NOT NULL,
	"reminder_days" smallint[] DEFAULT ARRAY[30, 14, 7, 3, 1]::smallint[] NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_subscriptions_id_ws" UNIQUE("id","workspace_id"),
	CONSTRAINT "chk_subscriptions_price_nonneg" CHECK ("subscriptions"."price" >= 0),
	CONSTRAINT "chk_subscriptions_tax_nonneg" CHECK ("subscriptions"."tax_and_fees" >= 0),
	CONSTRAINT "chk_subscriptions_custom_cycle" CHECK (("subscriptions"."billing_cycle" <> 'Custom' AND "subscriptions"."custom_cycle_days" IS NULL) OR ("subscriptions"."billing_cycle" = 'Custom' AND "subscriptions"."custom_cycle_days" BETWEEN 1 AND 3650))
);
--> statement-breakpoint
CREATE TABLE "asset_domains" (
	"asset_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"domain_name" "citext" NOT NULL,
	"registrar" varchar(140) NOT NULL,
	"registration_date" date,
	"expiration_date" date NOT NULL,
	"dns_provider" varchar(140) DEFAULT '' NOT NULL,
	"nameservers" text[] DEFAULT '{}'::text[] NOT NULL,
	"auto_renewal" boolean DEFAULT true NOT NULL,
	"whois_privacy" boolean DEFAULT true NOT NULL,
	"epp_transfer_lock" boolean DEFAULT true NOT NULL,
	CONSTRAINT "chk_asset_domains_dates" CHECK ("asset_domains"."registration_date" IS NULL OR "asset_domains"."expiration_date" >= "asset_domains"."registration_date")
);
--> statement-breakpoint
CREATE TABLE "asset_ip_addresses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"asset_id" uuid,
	"provider_id" uuid,
	"ip_address" "inet" NOT NULL,
	"ip_version" smallint DEFAULT 4 NOT NULL,
	"cidr_prefix" smallint,
	"assignment_type" "ip_assignment_type" DEFAULT 'public_static' NOT NULL,
	"ptr_record" varchar(255) DEFAULT '' NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"status" "asset_status" DEFAULT 'active' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_asset_ips_version" CHECK ("asset_ip_addresses"."ip_version" IN (4, 6)),
	CONSTRAINT "chk_asset_ips_cidr" CHECK ("asset_ip_addresses"."cidr_prefix" IS NULL OR ("asset_ip_addresses"."ip_version" = 4 AND "asset_ip_addresses"."cidr_prefix" BETWEEN 0 AND 32) OR ("asset_ip_addresses"."ip_version" = 6 AND "asset_ip_addresses"."cidr_prefix" BETWEEN 0 AND 128))
);
--> statement-breakpoint
CREATE TABLE "asset_lifecycle_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"event_type" "asset_lifecycle_event_type" NOT NULL,
	"event_date" date NOT NULL,
	"previous_state" jsonb,
	"new_state" jsonb,
	"notes" text DEFAULT '' NOT NULL,
	"actor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "asset_other_items" (
	"asset_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"item_category" varchar(100) NOT NULL,
	"identifier" varchar(255) DEFAULT '' NOT NULL,
	"location_or_endpoint" varchar(255) DEFAULT '' NOT NULL,
	"expiration_date" date,
	"custom_attributes" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "asset_servers" (
	"asset_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"provider_name" varchar(140) DEFAULT '' NOT NULL,
	"hostname" varchar(255) NOT NULL,
	"public_ip" "inet",
	"private_ip" "inet",
	"cpu_cores" smallint,
	"ram_gb" numeric(8, 2),
	"storage_gb" integer,
	"specifications" text DEFAULT '' NOT NULL,
	"operating_system" varchar(140) DEFAULT '' NOT NULL,
	"location" varchar(140) DEFAULT '' NOT NULL,
	"service_expiration" date,
	CONSTRAINT "chk_asset_servers_cpu" CHECK ("asset_servers"."cpu_cores" IS NULL OR "asset_servers"."cpu_cores" > 0),
	CONSTRAINT "chk_asset_servers_ram" CHECK ("asset_servers"."ram_gb" IS NULL OR "asset_servers"."ram_gb" > 0),
	CONSTRAINT "chk_asset_servers_storage" CHECK ("asset_servers"."storage_gb" IS NULL OR "asset_servers"."storage_gb" > 0)
);
--> statement-breakpoint
CREATE TABLE "asset_ssl_certificates" (
	"asset_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"domain_asset_id" uuid,
	"domain_name" "citext" NOT NULL,
	"san_domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"issuer" varchar(160) NOT NULL,
	"issue_date" date NOT NULL,
	"expiration_date" date NOT NULL,
	"auto_renewal" boolean DEFAULT false NOT NULL,
	"fingerprint_sha256" varchar(96),
	CONSTRAINT "chk_asset_ssl_dates" CHECK ("asset_ssl_certificates"."expiration_date" >= "asset_ssl_certificates"."issue_date")
);
--> statement-breakpoint
CREATE TABLE "assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"asset_type" "asset_type" NOT NULL,
	"name" varchar(180) NOT NULL,
	"canonical_identifier" "citext",
	"status" "asset_status" DEFAULT 'active' NOT NULL,
	"provider_id" uuid,
	"owner_user_id" uuid,
	"environment" varchar(40) DEFAULT 'production' NOT NULL,
	"expiration_date" date,
	"auto_renewal" boolean DEFAULT false NOT NULL,
	"reminder_days" smallint[] DEFAULT ARRAY[30, 14, 7, 3, 1]::smallint[] NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_assets_id_ws" UNIQUE("id","workspace_id")
);
--> statement-breakpoint
CREATE TABLE "subscription_assets" (
	"workspace_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	"relationship_role" varchar(60) DEFAULT 'primary' NOT NULL,
	"linked_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pk_subscription_assets" PRIMARY KEY("subscription_id","asset_id")
);
--> statement-breakpoint
CREATE TABLE "expected_expense_schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"scheduled_due_date" date NOT NULL,
	"expected_amount" numeric(14, 2) NOT NULL,
	"expected_tax" numeric(14, 2) DEFAULT '0.00' NOT NULL,
	"expected_total" numeric(14, 2) GENERATED ALWAYS AS (expected_amount + expected_tax) STORED,
	"currency" "currency_code" NOT NULL,
	"status" varchar(32) DEFAULT 'projected' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_expected_amount_nonneg" CHECK ("expected_expense_schedules"."expected_amount" >= 0),
	CONSTRAINT "chk_expected_tax_nonneg" CHECK ("expected_expense_schedules"."expected_tax" >= 0),
	CONSTRAINT "chk_expected_status" CHECK ("expected_expense_schedules"."status" IN ('projected', 'converted_to_obligation', 'paid', 'skipped', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "financial_obligations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"subscription_id" uuid,
	"asset_id" uuid,
	"provider_id" uuid,
	"provider_name_snapshot" varchar(140) DEFAULT '' NOT NULL,
	"title" varchar(200) NOT NULL,
	"obligation_type" "obligation_type" NOT NULL,
	"due_date" date NOT NULL,
	"amount_due" numeric(14, 2) NOT NULL,
	"tax_and_fees" numeric(14, 2) DEFAULT '0.00' NOT NULL,
	"total_due" numeric(14, 2) GENERATED ALWAYS AS (amount_due + tax_and_fees) STORED,
	"amount_paid" numeric(14, 2) DEFAULT '0.00' NOT NULL,
	"amount_remaining" numeric(14, 2) GENERATED ALWAYS AS ((amount_due + tax_and_fees) - amount_paid) STORED,
	"currency" "currency_code" NOT NULL,
	"status" "obligation_status" DEFAULT 'open' NOT NULL,
	"invoice_number" varchar(100) DEFAULT '' NOT NULL,
	"dedupe_key" varchar(180),
	"notes" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_financial_obligations_id_ws" UNIQUE("id","workspace_id"),
	CONSTRAINT "chk_obligations_amount_due_nonneg" CHECK ("financial_obligations"."amount_due" >= 0),
	CONSTRAINT "chk_obligations_tax_nonneg" CHECK ("financial_obligations"."tax_and_fees" >= 0),
	CONSTRAINT "chk_obligations_amount_paid_bounds" CHECK ("financial_obligations"."amount_paid" >= 0 AND "financial_obligations"."amount_paid" <= ("financial_obligations"."amount_due" + "financial_obligations"."tax_and_fees"))
);
--> statement-breakpoint
CREATE TABLE "invoice_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"subscription_id" uuid,
	"payment_record_id" uuid,
	"file_name" varchar(255) NOT NULL,
	"mime_type" varchar(100) NOT NULL,
	"size_bytes" integer NOT NULL,
	"storage_key" text NOT NULL,
	"sha256_checksum" char(64) NOT NULL,
	"uploaded_by" uuid,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoice_attachments_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "chk_attachments_size" CHECK ("invoice_attachments"."size_bytes" BETWEEN 1 AND 10485760),
	CONSTRAINT "chk_attachments_mime" CHECK ("invoice_attachments"."mime_type" IN ('application/pdf', 'image/png', 'image/jpeg', 'image/webp'))
);
--> statement-breakpoint
CREATE TABLE "payment_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"subscription_id" uuid,
	"subscription_name_snapshot" varchar(180) NOT NULL,
	"obligation_id" uuid,
	"provider_id" uuid,
	"provider_name_snapshot" varchar(140) DEFAULT '' NOT NULL,
	"category_id" uuid,
	"category_name_snapshot" varchar(100) DEFAULT '' NOT NULL,
	"payment_method_id" uuid,
	"payment_method_snapshot" varchar(120) DEFAULT '' NOT NULL,
	"amount" numeric(14, 2) NOT NULL,
	"tax_and_fees" numeric(14, 2) DEFAULT '0.00' NOT NULL,
	"total_amount" numeric(14, 2) GENERATED ALWAYS AS (amount + tax_and_fees) STORED,
	"refund_amount" numeric(14, 2) DEFAULT '0.00' NOT NULL,
	"currency" "currency_code" NOT NULL,
	"fx_base_currency_snapshot" "currency_code",
	"fx_rate_to_base_snapshot" numeric(18, 8),
	"fx_rate_effective_date" date,
	"base_amount_snapshot" numeric(14, 2),
	"paid_date" date NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"invoice_number" varchar(100) DEFAULT '' NOT NULL,
	"status" "payment_record_status" DEFAULT 'Paid' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"recorded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_payment_records_id_ws" UNIQUE("id","workspace_id"),
	CONSTRAINT "chk_payment_amount_nonneg" CHECK ("payment_records"."amount" >= 0),
	CONSTRAINT "chk_payment_tax_nonneg" CHECK ("payment_records"."tax_and_fees" >= 0),
	CONSTRAINT "chk_payment_refund_bounds" CHECK ("payment_records"."refund_amount" >= 0 AND "payment_records"."refund_amount" <= ("payment_records"."amount" + "payment_records"."tax_and_fees")),
	CONSTRAINT "chk_payment_period_order" CHECK ("payment_records"."period_end" >= "payment_records"."period_start"),
	CONSTRAINT "chk_payment_fx_positive" CHECK ("payment_records"."fx_rate_to_base_snapshot" IS NULL OR "payment_records"."fx_rate_to_base_snapshot" > 0)
);
--> statement-breakpoint
CREATE TABLE "workspace_exchange_rate_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"currency" "currency_code" NOT NULL,
	"rate_per_usd" numeric(18, 8) NOT NULL,
	"effective_from" date NOT NULL,
	"effective_to" date,
	"source" varchar(32) DEFAULT 'manual' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_fx_rate_positive" CHECK ("workspace_exchange_rate_history"."rate_per_usd" > 0),
	CONSTRAINT "chk_fx_date_range" CHECK ("workspace_exchange_rate_history"."effective_to" IS NULL OR "workspace_exchange_rate_history"."effective_to" > "workspace_exchange_rate_history"."effective_from")
);
--> statement-breakpoint
CREATE TABLE "secret_access_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"secret_id" uuid NOT NULL,
	"secret_name_snapshot" varchar(160) NOT NULL,
	"secret_version" integer NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"action" "secret_access_action" NOT NULL,
	"reason" varchar(240),
	"ip_address" "inet",
	"user_agent" text,
	"request_id" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "secret_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" varchar(160) NOT NULL,
	"secret_type" "secret_type" NOT NULL,
	"provider_id" uuid,
	"subscription_id" uuid,
	"asset_id" uuid,
	"username_hint" varchar(120),
	"key_prefix_hint" varchar(24),
	"current_version" integer DEFAULT 1 NOT NULL,
	"expires_at" date,
	"last_rotated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_secret_entries_id_ws" UNIQUE("id","workspace_id"),
	CONSTRAINT "chk_secret_entries_version_pos" CHECK ("secret_entries"."current_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "secret_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"secret_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"kek_version" varchar(32) NOT NULL,
	"wrapped_dek" "bytea" NOT NULL,
	"dek_iv" "bytea" NOT NULL,
	"dek_auth_tag" "bytea" NOT NULL,
	"encrypted_payload" "bytea" NOT NULL,
	"payload_iv" "bytea" NOT NULL,
	"payload_auth_tag" "bytea" NOT NULL,
	"created_by" uuid,
	"shredded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_secret_versions_ver_pos" CHECK ("secret_versions"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid,
	"actor_user_id" uuid,
	"action" varchar(80) NOT NULL,
	"entity_type" varchar(50) NOT NULL,
	"entity_id" uuid,
	"before_state" jsonb,
	"after_state" jsonb,
	"ip_address" "inet",
	"user_agent" text,
	"request_id" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "migration_imports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"initiated_by" uuid NOT NULL,
	"payload_sha256" char(64) NOT NULL,
	"source_schema_version" integer NOT NULL,
	"status" varchar(24) NOT NULL,
	"summary_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"id_map_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"committed_at" timestamp with time zone,
	CONSTRAINT "chk_migration_imports_status" CHECK ("migration_imports"."status" IN ('dry_run', 'committed', 'rolled_back', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "notification_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"notification_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"channel_type" "notification_channel_type" NOT NULL,
	"recipient_target" varchar(255) NOT NULL,
	"idempotency_key" varchar(160) NOT NULL,
	"status" "notification_delivery_status" DEFAULT 'pending' NOT NULL,
	"attempt_count" smallint DEFAULT 0 NOT NULL,
	"max_attempts" smallint DEFAULT 5 NOT NULL,
	"next_retry_at" timestamp with time zone,
	"last_error" text,
	"provider_message_id" varchar(160),
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_deliveries_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "chk_notif_deliveries_attempts" CHECK ("notification_deliveries"."attempt_count" >= 0 AND "notification_deliveries"."max_attempts" >= 1)
);
--> statement-breakpoint
CREATE TABLE "notification_user_states" (
	"notification_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"read_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	CONSTRAINT "pk_notification_user_states" PRIMARY KEY("notification_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"source" "notification_source" NOT NULL,
	"subscription_id" uuid,
	"asset_id" uuid,
	"obligation_id" uuid,
	"provider_id" uuid,
	"dedupe_key" varchar(220) NOT NULL,
	"title" varchar(200) NOT NULL,
	"due_date" date NOT NULL,
	"reminder_threshold" smallint,
	"severity" "notification_severity" NOT NULL,
	"amount" numeric(14, 2),
	"currency" "currency_code",
	"auto_renewal" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_notifications_id_ws" UNIQUE("id","workspace_id")
);
--> statement-breakpoint
CREATE TABLE "workspace_notification_channels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"channel_type" "notification_channel_type" NOT NULL,
	"display_name" varchar(120) NOT NULL,
	"is_enabled" boolean DEFAULT false NOT NULL,
	"config_secret_id" uuid,
	"routing_config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_ws_notif_channels_id_ws" UNIQUE("id","workspace_id")
);
--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_active_workspace_id_workspaces_id_fk" FOREIGN KEY ("active_workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_invitations" ADD CONSTRAINT "workspace_invitations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_invitations" ADD CONSTRAINT "workspace_invitations_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_methods" ADD CONSTRAINT "payment_methods_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "providers" ADD CONSTRAINT "providers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "providers" ADD CONSTRAINT "fk_providers_default_category_ws" FOREIGN KEY ("default_category_id","workspace_id") REFERENCES "public"."categories"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_events" ADD CONSTRAINT "renewal_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_events" ADD CONSTRAINT "renewal_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "renewal_events" ADD CONSTRAINT "fk_renewal_events_sub_ws" FOREIGN KEY ("subscription_id","workspace_id") REFERENCES "public"."subscriptions"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "fk_subscriptions_category_ws" FOREIGN KEY ("category_id","workspace_id") REFERENCES "public"."categories"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "fk_subscriptions_provider_ws" FOREIGN KEY ("provider_id","workspace_id") REFERENCES "public"."providers"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "fk_subscriptions_pm_ws" FOREIGN KEY ("payment_method_id","workspace_id") REFERENCES "public"."payment_methods"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_domains" ADD CONSTRAINT "asset_domains_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_domains" ADD CONSTRAINT "fk_asset_domains_asset_ws" FOREIGN KEY ("asset_id","workspace_id") REFERENCES "public"."assets"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_ip_addresses" ADD CONSTRAINT "asset_ip_addresses_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_ip_addresses" ADD CONSTRAINT "fk_asset_ips_asset_ws" FOREIGN KEY ("asset_id","workspace_id") REFERENCES "public"."assets"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_ip_addresses" ADD CONSTRAINT "fk_asset_ips_provider_ws" FOREIGN KEY ("provider_id","workspace_id") REFERENCES "public"."providers"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_lifecycle_events" ADD CONSTRAINT "asset_lifecycle_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_lifecycle_events" ADD CONSTRAINT "asset_lifecycle_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_lifecycle_events" ADD CONSTRAINT "fk_asset_lifecycle_asset_ws" FOREIGN KEY ("asset_id","workspace_id") REFERENCES "public"."assets"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_other_items" ADD CONSTRAINT "asset_other_items_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_other_items" ADD CONSTRAINT "fk_asset_other_asset_ws" FOREIGN KEY ("asset_id","workspace_id") REFERENCES "public"."assets"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_servers" ADD CONSTRAINT "asset_servers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_servers" ADD CONSTRAINT "fk_asset_servers_asset_ws" FOREIGN KEY ("asset_id","workspace_id") REFERENCES "public"."assets"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_ssl_certificates" ADD CONSTRAINT "asset_ssl_certificates_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_ssl_certificates" ADD CONSTRAINT "fk_asset_ssl_asset_ws" FOREIGN KEY ("asset_id","workspace_id") REFERENCES "public"."assets"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_ssl_certificates" ADD CONSTRAINT "fk_asset_ssl_domain_asset_ws" FOREIGN KEY ("domain_asset_id","workspace_id") REFERENCES "public"."assets"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "fk_assets_provider_ws" FOREIGN KEY ("provider_id","workspace_id") REFERENCES "public"."providers"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_assets" ADD CONSTRAINT "subscription_assets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_assets" ADD CONSTRAINT "subscription_assets_linked_by_users_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_assets" ADD CONSTRAINT "fk_sub_assets_sub_ws" FOREIGN KEY ("subscription_id","workspace_id") REFERENCES "public"."subscriptions"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_assets" ADD CONSTRAINT "fk_sub_assets_asset_ws" FOREIGN KEY ("asset_id","workspace_id") REFERENCES "public"."assets"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expected_expense_schedules" ADD CONSTRAINT "expected_expense_schedules_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "expected_expense_schedules" ADD CONSTRAINT "fk_expected_expenses_sub_ws" FOREIGN KEY ("subscription_id","workspace_id") REFERENCES "public"."subscriptions"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financial_obligations" ADD CONSTRAINT "financial_obligations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financial_obligations" ADD CONSTRAINT "financial_obligations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financial_obligations" ADD CONSTRAINT "fk_obligations_sub_ws" FOREIGN KEY ("subscription_id","workspace_id") REFERENCES "public"."subscriptions"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financial_obligations" ADD CONSTRAINT "fk_obligations_asset_ws" FOREIGN KEY ("asset_id","workspace_id") REFERENCES "public"."assets"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financial_obligations" ADD CONSTRAINT "fk_obligations_provider_ws" FOREIGN KEY ("provider_id","workspace_id") REFERENCES "public"."providers"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_attachments" ADD CONSTRAINT "invoice_attachments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_attachments" ADD CONSTRAINT "invoice_attachments_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_attachments" ADD CONSTRAINT "fk_attachments_sub_ws" FOREIGN KEY ("subscription_id","workspace_id") REFERENCES "public"."subscriptions"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_attachments" ADD CONSTRAINT "fk_attachments_payment_ws" FOREIGN KEY ("payment_record_id","workspace_id") REFERENCES "public"."payment_records"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_records" ADD CONSTRAINT "payment_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_records" ADD CONSTRAINT "payment_records_recorded_by_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_records" ADD CONSTRAINT "fk_payment_records_sub_ws" FOREIGN KEY ("subscription_id","workspace_id") REFERENCES "public"."subscriptions"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_records" ADD CONSTRAINT "fk_payment_records_obligation_ws" FOREIGN KEY ("obligation_id","workspace_id") REFERENCES "public"."financial_obligations"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_records" ADD CONSTRAINT "fk_payment_records_provider_ws" FOREIGN KEY ("provider_id","workspace_id") REFERENCES "public"."providers"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_records" ADD CONSTRAINT "fk_payment_records_category_ws" FOREIGN KEY ("category_id","workspace_id") REFERENCES "public"."categories"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_records" ADD CONSTRAINT "fk_payment_records_pm_ws" FOREIGN KEY ("payment_method_id","workspace_id") REFERENCES "public"."payment_methods"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_exchange_rate_history" ADD CONSTRAINT "workspace_exchange_rate_history_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_exchange_rate_history" ADD CONSTRAINT "workspace_exchange_rate_history_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_access_logs" ADD CONSTRAINT "secret_access_logs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_access_logs" ADD CONSTRAINT "secret_access_logs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_access_logs" ADD CONSTRAINT "fk_secret_access_secret_ws" FOREIGN KEY ("secret_id","workspace_id") REFERENCES "public"."secret_entries"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_entries" ADD CONSTRAINT "secret_entries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_entries" ADD CONSTRAINT "secret_entries_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_entries" ADD CONSTRAINT "secret_entries_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_entries" ADD CONSTRAINT "fk_secrets_provider_ws" FOREIGN KEY ("provider_id","workspace_id") REFERENCES "public"."providers"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_entries" ADD CONSTRAINT "fk_secrets_sub_ws" FOREIGN KEY ("subscription_id","workspace_id") REFERENCES "public"."subscriptions"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_entries" ADD CONSTRAINT "fk_secrets_asset_ws" FOREIGN KEY ("asset_id","workspace_id") REFERENCES "public"."assets"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_versions" ADD CONSTRAINT "secret_versions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_versions" ADD CONSTRAINT "secret_versions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "secret_versions" ADD CONSTRAINT "fk_secret_versions_entry_ws" FOREIGN KEY ("secret_id","workspace_id") REFERENCES "public"."secret_entries"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_imports" ADD CONSTRAINT "migration_imports_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_imports" ADD CONSTRAINT "migration_imports_initiated_by_users_id_fk" FOREIGN KEY ("initiated_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "fk_notif_deliveries_notif_ws" FOREIGN KEY ("notification_id","workspace_id") REFERENCES "public"."notifications"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "fk_notif_deliveries_channel_ws" FOREIGN KEY ("channel_id","workspace_id") REFERENCES "public"."workspace_notification_channels"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_user_states" ADD CONSTRAINT "notification_user_states_notification_id_notifications_id_fk" FOREIGN KEY ("notification_id") REFERENCES "public"."notifications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_user_states" ADD CONSTRAINT "notification_user_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "fk_notifications_sub_ws" FOREIGN KEY ("subscription_id","workspace_id") REFERENCES "public"."subscriptions"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "fk_notifications_asset_ws" FOREIGN KEY ("asset_id","workspace_id") REFERENCES "public"."assets"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "fk_notifications_obligation_ws" FOREIGN KEY ("obligation_id","workspace_id") REFERENCES "public"."financial_obligations"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "fk_notifications_provider_ws" FOREIGN KEY ("provider_id","workspace_id") REFERENCES "public"."providers"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_notification_channels" ADD CONSTRAINT "workspace_notification_channels_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_notification_channels" ADD CONSTRAINT "fk_notif_channels_secret_ws" FOREIGN KEY ("config_secret_id","workspace_id") REFERENCES "public"."secret_entries"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_sessions_user_active" ON "sessions" USING btree ("user_id","expires_at");--> statement-breakpoint
CREATE INDEX "idx_sessions_family" ON "sessions" USING btree ("token_family_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_workspace_invitations_pending" ON "workspace_invitations" USING btree ("workspace_id","email") WHERE "workspace_invitations"."accepted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_workspace_members_ws_user" ON "workspace_members" USING btree ("workspace_id","user_id");--> statement-breakpoint
CREATE INDEX "idx_workspace_members_user" ON "workspace_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_workspaces_org" ON "workspaces" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "idx_workspaces_type" ON "workspaces" USING btree ("type");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_categories_ws_slug" ON "categories" USING btree ("workspace_id","slug") WHERE "categories"."slug" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_categories_ws_lower_name" ON "categories" USING btree ("workspace_id",LOWER("name"));--> statement-breakpoint
CREATE INDEX "idx_categories_ws" ON "categories" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_payment_methods_ws_single_default" ON "payment_methods" USING btree ("workspace_id") WHERE "payment_methods"."is_default" = true AND "payment_methods"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_payment_methods_ws_active" ON "payment_methods" USING btree ("workspace_id","deleted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_providers_ws_active_name" ON "providers" USING btree ("workspace_id",LOWER("name")) WHERE "providers"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_providers_ws_active" ON "providers" USING btree ("workspace_id","deleted_at");--> statement-breakpoint
CREATE INDEX "idx_renewal_events_ws_date" ON "renewal_events" USING btree ("workspace_id","event_date");--> statement-breakpoint
CREATE INDEX "idx_renewal_events_sub" ON "renewal_events" USING btree ("subscription_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_subscriptions_ws_status_active" ON "subscriptions" USING btree ("workspace_id","archived","status") WHERE "subscriptions"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_subscriptions_ws_renewal" ON "subscriptions" USING btree ("workspace_id","next_renewal_date") WHERE "subscriptions"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_subscriptions_ws_provider_name" ON "subscriptions" USING btree ("workspace_id","provider_id",LOWER("name")) WHERE "subscriptions"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_subscriptions_ws_category" ON "subscriptions" USING btree ("workspace_id","category_id");--> statement-breakpoint
CREATE INDEX "idx_asset_domains_ws_name" ON "asset_domains" USING btree ("workspace_id","domain_name");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_asset_ips_ws_active" ON "asset_ip_addresses" USING btree ("workspace_id","ip_address") WHERE "asset_ip_addresses"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_asset_ips_ws_asset" ON "asset_ip_addresses" USING btree ("workspace_id","asset_id");--> statement-breakpoint
CREATE INDEX "idx_asset_ips_ws_provider" ON "asset_ip_addresses" USING btree ("workspace_id","provider_id");--> statement-breakpoint
CREATE INDEX "idx_asset_lifecycle_ws_asset" ON "asset_lifecycle_events" USING btree ("workspace_id","asset_id","event_date");--> statement-breakpoint
CREATE INDEX "idx_asset_servers_ws_hostname" ON "asset_servers" USING btree ("workspace_id","hostname");--> statement-breakpoint
CREATE INDEX "idx_asset_ssl_ws_domain" ON "asset_ssl_certificates" USING btree ("workspace_id","domain_name");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_assets_ws_type_canonical_active" ON "assets" USING btree ("workspace_id","asset_type","canonical_identifier") WHERE "assets"."deleted_at" IS NULL AND "assets"."canonical_identifier" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_assets_ws_type_status" ON "assets" USING btree ("workspace_id","asset_type","status") WHERE "assets"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_assets_ws_expiration" ON "assets" USING btree ("workspace_id","expiration_date") WHERE "assets"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_assets_ws_provider" ON "assets" USING btree ("workspace_id","provider_id");--> statement-breakpoint
CREATE INDEX "idx_sub_assets_ws_asset" ON "subscription_assets" USING btree ("workspace_id","asset_id");--> statement-breakpoint
CREATE INDEX "idx_sub_assets_ws_sub" ON "subscription_assets" USING btree ("workspace_id","subscription_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_expected_expenses_sub_due" ON "expected_expense_schedules" USING btree ("subscription_id","scheduled_due_date");--> statement-breakpoint
CREATE INDEX "idx_expected_expenses_ws_due" ON "expected_expense_schedules" USING btree ("workspace_id","scheduled_due_date");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_obligations_ws_dedupe" ON "financial_obligations" USING btree ("workspace_id","dedupe_key") WHERE "financial_obligations"."dedupe_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_obligations_ws_status_due" ON "financial_obligations" USING btree ("workspace_id","status","due_date");--> statement-breakpoint
CREATE INDEX "idx_attachments_ws_sub" ON "invoice_attachments" USING btree ("workspace_id","subscription_id");--> statement-breakpoint
CREATE INDEX "idx_attachments_ws_payment" ON "invoice_attachments" USING btree ("workspace_id","payment_record_id");--> statement-breakpoint
CREATE INDEX "idx_payment_records_ws_paid_date" ON "payment_records" USING btree ("workspace_id","paid_date");--> statement-breakpoint
CREATE INDEX "idx_payment_records_ws_status_currency_date" ON "payment_records" USING btree ("workspace_id","status","currency","paid_date");--> statement-breakpoint
CREATE INDEX "idx_payment_records_sub" ON "payment_records" USING btree ("subscription_id","paid_date");--> statement-breakpoint
CREATE INDEX "idx_fx_history_ws_currency_dates" ON "workspace_exchange_rate_history" USING btree ("workspace_id","currency","effective_from");--> statement-breakpoint
CREATE INDEX "idx_secret_access_ws_created" ON "secret_access_logs" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_secret_access_secret" ON "secret_access_logs" USING btree ("secret_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_secret_entries_ws_active_name" ON "secret_entries" USING btree ("workspace_id",LOWER("name")) WHERE "secret_entries"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_secret_entries_ws_type" ON "secret_entries" USING btree ("workspace_id","secret_type");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_secret_versions_secret_ver" ON "secret_versions" USING btree ("secret_id","version");--> statement-breakpoint
CREATE INDEX "idx_secret_versions_ws_kek" ON "secret_versions" USING btree ("workspace_id","kek_version");--> statement-breakpoint
CREATE INDEX "idx_audit_logs_ws_created" ON "audit_logs" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_audit_logs_entity" ON "audit_logs" USING btree ("entity_type","entity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_migration_imports_committed_hash" ON "migration_imports" USING btree ("workspace_id","payload_sha256") WHERE "migration_imports"."status" = 'committed';--> statement-breakpoint
CREATE INDEX "idx_migration_imports_ws" ON "migration_imports" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_notif_deliveries_dedupe" ON "notification_deliveries" USING btree ("notification_id","channel_id","recipient_target");--> statement-breakpoint
CREATE INDEX "idx_notif_deliveries_queue" ON "notification_deliveries" USING btree ("status","next_retry_at") WHERE "notification_deliveries"."status" IN ('pending', 'failed');--> statement-breakpoint
CREATE INDEX "idx_notification_user_states_user" ON "notification_user_states" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_notifications_ws_dedupe" ON "notifications" USING btree ("workspace_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "idx_notifications_ws_due" ON "notifications" USING btree ("workspace_id","due_date");--> statement-breakpoint
CREATE INDEX "idx_ws_notif_channels_ws_type" ON "workspace_notification_channels" USING btree ("workspace_id","channel_type");