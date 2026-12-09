CREATE TABLE IF NOT EXISTS "password_reset_tokens" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE CASCADE,
  "token_hash" char(64) NOT NULL UNIQUE,
  "requested_ip" inet,
  "user_agent" text,
  "expires_at" timestamptz NOT NULL,
  "used_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_password_reset_tokens_user_exp" ON "password_reset_tokens" USING btree ("user_id", "expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "email_change_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE CASCADE,
  "new_email" citext NOT NULL,
  "code_hash" char(64) NOT NULL,
  "attempt_count" smallint DEFAULT 0 NOT NULL,
  "requested_ip" inet,
  "user_agent" text,
  "expires_at" timestamptz NOT NULL,
  "verified_at" timestamptz,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "chk_email_change_attempts" CHECK ("attempt_count" >= 0 AND "attempt_count" <= 10)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_email_change_requests_user_created" ON "email_change_requests" USING btree ("user_id", "created_at");
