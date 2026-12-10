-- Migration 0004: Multi-Company Architecture, Hardened Platform-Role DB Protection & 3-State Reminder Model
-- Strictly additive & backward-compatible: preserves all existing tables, rows, passwords, sessions, and reminder_days.

-- 1. Add 'editor' workspace role (used by Workspace-Level Access Control in Phase 3+)
ALTER TYPE "public"."workspace_role" ADD VALUE IF NOT EXISTS 'editor';
--> statement-breakpoint

-- 2. Extend organizations (Companies) with status, suspension timestamp, and notes
ALTER TABLE "public"."organizations"
  ADD COLUMN IF NOT EXISTS "status" varchar(24) NOT NULL DEFAULT 'active';
--> statement-breakpoint
ALTER TABLE "public"."organizations"
  ADD COLUMN IF NOT EXISTS "suspended_at" timestamptz;
--> statement-breakpoint
ALTER TABLE "public"."organizations"
  ADD COLUMN IF NOT EXISTS "notes" text NOT NULL DEFAULT '';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_organizations_status' AND conrelid = 'public.organizations'::regclass
  ) THEN
    ALTER TABLE "public"."organizations"
      ADD CONSTRAINT "chk_organizations_status" CHECK ("status" IN ('active', 'suspended'));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_organizations_status"
  ON "public"."organizations" USING btree ("status");
--> statement-breakpoint

-- 3. Extend users with platform_role, organization_id, company_role, and suspended_at
ALTER TABLE "public"."users"
  ADD COLUMN IF NOT EXISTS "platform_role" varchar(24) NOT NULL DEFAULT 'user';
--> statement-breakpoint
ALTER TABLE "public"."users"
  ADD COLUMN IF NOT EXISTS "organization_id" uuid REFERENCES "public"."organizations"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "public"."users"
  ADD COLUMN IF NOT EXISTS "company_role" varchar(24) NOT NULL DEFAULT 'member';
--> statement-breakpoint
ALTER TABLE "public"."users"
  ADD COLUMN IF NOT EXISTS "suspended_at" timestamptz;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_users_platform_role' AND conrelid = 'public.users'::regclass
  ) THEN
    ALTER TABLE "public"."users"
      ADD CONSTRAINT "chk_users_platform_role" CHECK ("platform_role" IN ('super_admin', 'user'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_users_company_role' AND conrelid = 'public.users'::regclass
  ) THEN
    ALTER TABLE "public"."users"
      ADD CONSTRAINT "chk_users_company_role" CHECK ("company_role" IN ('company_admin', 'member'));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_users_organization"
  ON "public"."users" USING btree ("organization_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_users_platform_role"
  ON "public"."users" USING btree ("platform_role")
  WHERE ("platform_role" = 'super_admin');
--> statement-breakpoint

-- 4. Extend audit_logs with nullable organization_id and update RLS policy
ALTER TABLE "public"."audit_logs"
  ADD COLUMN IF NOT EXISTS "organization_id" uuid REFERENCES "public"."organizations"("id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_audit_logs_org_created"
  ON "public"."audit_logs" USING btree ("organization_id", "created_at");
--> statement-breakpoint
DROP POLICY IF EXISTS "audit_logs_workspace_isolation" ON "public"."audit_logs";
--> statement-breakpoint
CREATE POLICY "audit_logs_workspace_isolation" ON "public"."audit_logs"
  USING (
    workspace_id = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    OR organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid
    OR (
      workspace_id IS NULL
      AND current_setting('app.allow_global_audit', true) = 'true'
    )
  )
  WITH CHECK (
    workspace_id = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    OR organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid
    OR (
      workspace_id IS NULL
      AND current_setting('app.allow_global_audit', true) = 'true'
    )
  );
--> statement-breakpoint

-- 5. Zero-guesswork 3-state reminder model for subscriptions & assets:
--    Pre-existing rows receive reminder_mode = 'legacy_snapshot' (preserving exact existing reminder_days untouched).
--    Immediately afterward, the default is altered to 'inherit' so all newly created rows inherit workspace defaults.
ALTER TABLE "public"."subscriptions"
  ADD COLUMN IF NOT EXISTS "reminder_mode" varchar(24) NOT NULL DEFAULT 'legacy_snapshot';
--> statement-breakpoint
ALTER TABLE "public"."subscriptions"
  ADD COLUMN IF NOT EXISTS "reminder_overrides" jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE "public"."subscriptions"
  ALTER COLUMN "reminder_mode" SET DEFAULT 'inherit';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_subscriptions_reminder_mode' AND conrelid = 'public.subscriptions'::regclass
  ) THEN
    ALTER TABLE "public"."subscriptions"
      ADD CONSTRAINT "chk_subscriptions_reminder_mode"
      CHECK ("reminder_mode" IN ('inherit', 'legacy_snapshot'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_subscriptions_reminder_overrides_obj' AND conrelid = 'public.subscriptions'::regclass
  ) THEN
    ALTER TABLE "public"."subscriptions"
      ADD CONSTRAINT "chk_subscriptions_reminder_overrides_obj"
      CHECK (jsonb_typeof("reminder_overrides") = 'object');
  END IF;
END $$;
--> statement-breakpoint

ALTER TABLE "public"."assets"
  ADD COLUMN IF NOT EXISTS "reminder_mode" varchar(24) NOT NULL DEFAULT 'legacy_snapshot';
--> statement-breakpoint
ALTER TABLE "public"."assets"
  ADD COLUMN IF NOT EXISTS "reminder_overrides" jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE "public"."assets"
  ALTER COLUMN "reminder_mode" SET DEFAULT 'inherit';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_assets_reminder_mode' AND conrelid = 'public.assets'::regclass
  ) THEN
    ALTER TABLE "public"."assets"
      ADD CONSTRAINT "chk_assets_reminder_mode"
      CHECK ("reminder_mode" IN ('inherit', 'legacy_snapshot'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_assets_reminder_overrides_obj' AND conrelid = 'public.assets'::regclass
  ) THEN
    ALTER TABLE "public"."assets"
      ADD CONSTRAINT "chk_assets_reminder_overrides_obj"
      CHECK (jsonb_typeof("reminder_overrides") = 'object');
  END IF;
END $$;
--> statement-breakpoint

-- 6. Validate reminder_overrides JSON object shape (day keys 1..365 -> 'enabled' | 'disabled')
CREATE OR REPLACE FUNCTION public.subvault_validate_reminder_overrides()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_key TEXT;
  v_val JSONB;
  v_days INTEGER;
BEGIN
  IF NEW.reminder_overrides IS NULL OR pg_catalog.jsonb_typeof(NEW.reminder_overrides) <> 'object' THEN
    RAISE EXCEPTION 'reminder_overrides must be a JSON object.'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.reminder_overrides = '{}'::jsonb THEN
    RETURN NEW;
  END IF;

  FOR v_key, v_val IN SELECT key, value FROM pg_catalog.jsonb_each(NEW.reminder_overrides)
  LOOP
    IF v_key !~ '^[1-9][0-9]{0,2}$' THEN
      RAISE EXCEPTION 'Invalid reminder_overrides day key "%": must be an integer between 1 and 365.', v_key
        USING ERRCODE = 'check_violation';
    END IF;

    v_days := v_key::integer;
    IF v_days < 1 OR v_days > 365 THEN
      RAISE EXCEPTION 'Invalid reminder_overrides day key "%": must be between 1 and 365.', v_key
        USING ERRCODE = 'check_violation';
    END IF;

    IF pg_catalog.jsonb_typeof(v_val) <> 'string' OR (v_val #>> '{}') NOT IN ('enabled', 'disabled') THEN
      RAISE EXCEPTION 'Invalid reminder_overrides value for day "%": must be "enabled" or "disabled".', v_key
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_subscriptions_validate_reminder_overrides" ON "public"."subscriptions";
--> statement-breakpoint
CREATE TRIGGER "trg_subscriptions_validate_reminder_overrides"
  BEFORE INSERT OR UPDATE OF "reminder_overrides" ON "public"."subscriptions"
  FOR EACH ROW
  EXECUTE FUNCTION public.subvault_validate_reminder_overrides();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_assets_validate_reminder_overrides" ON "public"."assets";
--> statement-breakpoint
CREATE TRIGGER "trg_assets_validate_reminder_overrides"
  BEFORE INSERT OR UPDATE OF "reminder_overrides" ON "public"."assets"
  FOR EACH ROW
  EXECUTE FUNCTION public.subvault_validate_reminder_overrides();
--> statement-breakpoint

-- 7. Enforce same-company boundary on workspace_members and workspace organization changes
CREATE OR REPLACE FUNCTION public.subvault_enforce_workspace_member_org_boundary()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_ws_org uuid;
  v_user_org uuid;
BEGIN
  SELECT organization_id INTO v_ws_org FROM public.workspaces WHERE id = NEW.workspace_id;
  SELECT organization_id INTO v_user_org FROM public.users WHERE id = NEW.user_id;

  IF v_ws_org IS NOT NULL AND v_user_org IS NOT NULL AND v_ws_org <> v_user_org THEN
    RAISE EXCEPTION 'Cross-company workspace membership is prohibited: user and workspace belong to different organizations.'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_workspace_members_org_boundary" ON "public"."workspace_members";
--> statement-breakpoint
CREATE TRIGGER "trg_workspace_members_org_boundary"
  BEFORE INSERT OR UPDATE OF "workspace_id", "user_id" ON "public"."workspace_members"
  FOR EACH ROW
  EXECUTE FUNCTION public.subvault_enforce_workspace_member_org_boundary();
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.subvault_enforce_workspace_org_reassignment()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_conflict_count INTEGER;
BEGIN
  IF NEW.organization_id IS NOT NULL AND NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
    SELECT count(*) INTO v_conflict_count
    FROM public.workspace_members wm
    JOIN public.users u ON u.id = wm.user_id
    WHERE wm.workspace_id = NEW.id
      AND u.organization_id IS NOT NULL
      AND u.organization_id <> NEW.organization_id;

    IF v_conflict_count > 0 THEN
      RAISE EXCEPTION 'Cannot assign workspace to organization %: % existing member(s) belong to another organization.', NEW.organization_id, v_conflict_count
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_workspaces_org_reassignment" ON "public"."workspaces";
--> statement-breakpoint
CREATE TRIGGER "trg_workspaces_org_reassignment"
  BEFORE UPDATE OF "organization_id" ON "public"."workspaces"
  FOR EACH ROW
  EXECUTE FUNCTION public.subvault_enforce_workspace_org_reassignment();
--> statement-breakpoint

-- 8. Defense-in-depth database trigger protecting users.platform_role (does NOT rely on spoofable session GUCs)
CREATE OR REPLACE FUNCTION public.subvault_protect_users_platform_role()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_table_owner TEXT;
  v_is_super BOOLEAN;
  v_is_privileged BOOLEAN;
  v_other_super_admins BIGINT;
BEGIN
  SELECT r.rolname INTO v_table_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
  WHERE c.oid = 'public.users'::regclass;

  SELECT COALESCE(rolsuper, false) INTO v_is_super
  FROM pg_catalog.pg_roles
  WHERE rolname = current_user;

  v_is_privileged := (current_user = v_table_owner OR v_is_super);

  IF TG_OP = 'INSERT' THEN
    IF NEW.platform_role <> 'user' THEN
      IF NOT v_is_privileged THEN
        RAISE EXCEPTION 'Direct assignment of users.platform_role is prohibited for role %.', current_user
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      IF NEW.is_active IS DISTINCT FROM true OR NEW.email_verified_at IS NULL THEN
        RAISE EXCEPTION 'Super Administrator accounts must be active and have a verified email address.'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD.platform_role = 'super_admin' AND OLD.is_active = true AND OLD.email_verified_at IS NOT NULL THEN
      SELECT count(*) INTO v_other_super_admins
      FROM public.users
      WHERE id <> OLD.id
        AND platform_role = 'super_admin'
        AND is_active = true
        AND email_verified_at IS NOT NULL;

      IF v_other_super_admins = 0 THEN
        RAISE EXCEPTION 'Cannot delete the last active verified Super Administrator.'
          USING ERRCODE = 'restrict_violation';
      END IF;
    END IF;
    RETURN OLD;
  END IF;

  -- TG_OP = 'UPDATE'
  IF NEW.platform_role IS DISTINCT FROM OLD.platform_role THEN
    IF NOT v_is_privileged THEN
      RAISE EXCEPTION 'Direct modification of users.platform_role is prohibited for role %.', current_user
        USING ERRCODE = 'insufficient_privilege';
    END IF;

    IF NEW.platform_role = 'super_admin' THEN
      IF NEW.is_active IS DISTINCT FROM true OR NEW.email_verified_at IS NULL THEN
        RAISE EXCEPTION 'Super Administrator accounts must be active and have a verified email address.'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    IF OLD.platform_role = 'super_admin' AND NEW.platform_role <> 'super_admin' THEN
      SELECT count(*) INTO v_other_super_admins
      FROM public.users
      WHERE id <> OLD.id
        AND platform_role = 'super_admin'
        AND is_active = true
        AND email_verified_at IS NOT NULL;

      IF v_other_super_admins = 0 THEN
        RAISE EXCEPTION 'Cannot demote the last active verified Super Administrator.'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  IF NEW.platform_role = 'super_admin' THEN
    IF NEW.is_active IS DISTINCT FROM true OR NEW.suspended_at IS NOT NULL THEN
      RAISE EXCEPTION 'Super Administrator accounts must be demoted before suspension or deactivation.'
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.email_verified_at IS NULL THEN
      RAISE EXCEPTION 'Super Administrator accounts must maintain a verified email address.'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_users_protect_platform_role" ON "public"."users";
--> statement-breakpoint
CREATE TRIGGER "trg_users_protect_platform_role"
  BEFORE INSERT OR UPDATE OF "platform_role", "is_active", "email_verified_at", "suspended_at" OR DELETE
  ON "public"."users"
  FOR EACH ROW
  EXECUTE FUNCTION public.subvault_protect_users_platform_role();
--> statement-breakpoint

-- 9. Host-operator-only function: initial Super Administrator bootstrap (REVOKE ALL FROM PUBLIC; never granted to subvault_app)
CREATE OR REPLACE FUNCTION public.subvault_bootstrap_super_admin(
  p_email public.citext,
  p_reason text DEFAULT 'host_operator_bootstrap'
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_target public.users%ROWTYPE;
  v_active_super_count BIGINT;
  v_prev_global_audit TEXT;
  v_request_id VARCHAR(64);
BEGIN
  IF p_email IS NULL OR btrim(p_email::text) = '' THEN
    RAISE EXCEPTION 'Target email is required for Super Administrator bootstrap.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Serialize all platform role transitions
  PERFORM pg_catalog.pg_advisory_xact_lock(7382910456129385);

  SELECT * INTO v_target
  FROM public.users
  WHERE email = p_email
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target account "%" does not exist.', p_email
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_target.is_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Target account "%" is inactive and cannot be bootstrapped as Super Administrator.', p_email
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_target.email_verified_at IS NULL THEN
    RAISE EXCEPTION 'Target account "%" does not have a verified email address and cannot be bootstrapped as Super Administrator.', p_email
      USING ERRCODE = 'check_violation';
  END IF;

  -- Idempotent no-op when target is already an active verified Super Administrator
  IF v_target.platform_role = 'super_admin' THEN
    RETURN v_target.id;
  END IF;

  SELECT count(*) INTO v_active_super_count
  FROM public.users
  WHERE platform_role = 'super_admin'
    AND is_active = true
    AND email_verified_at IS NOT NULL;

  IF v_active_super_count > 0 THEN
    RAISE EXCEPTION 'An active Super Administrator already exists; initial bootstrap is disabled. Use subvault_admin_set_platform_role for authorized recovery.'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Promote platform_role only (never alters password_hash, email_verified_at, or active sessions)
  UPDATE public.users
  SET platform_role = 'super_admin'
  WHERE id = v_target.id;

  v_prev_global_audit := COALESCE(current_setting('app.allow_global_audit', true), '');
  PERFORM set_config('app.allow_global_audit', 'true', true);
  v_request_id := 'cli_boot_' || replace(gen_random_uuid()::text, '-', '');

  INSERT INTO public.audit_logs (
    workspace_id,
    organization_id,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    before_state,
    after_state,
    request_id
  ) VALUES (
    NULL,
    v_target.organization_id,
    NULL,
    'platform.super_admin_bootstrapped',
    'user',
    v_target.id,
    jsonb_build_object('platformRole', v_target.platform_role),
    jsonb_build_object(
      'platformRole', 'super_admin',
      'method', 'host_operator_cli',
      'reason', COALESCE(NULLIF(btrim(p_reason), ''), 'host_operator_bootstrap')
    ),
    v_request_id
  );

  PERFORM set_config('app.allow_global_audit', v_prev_global_audit, true);
  RETURN v_target.id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.subvault_bootstrap_super_admin(public.citext, text) FROM PUBLIC;
--> statement-breakpoint

-- 10. Host-operator-only function: explicit Super Administrator recovery promotion/demotion (REVOKE ALL FROM PUBLIC)
CREATE OR REPLACE FUNCTION public.subvault_admin_set_platform_role(
  p_target_email public.citext,
  p_new_role varchar(24),
  p_reason text DEFAULT 'host_operator_recovery'
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_target public.users%ROWTYPE;
  v_other_super_count BIGINT;
  v_prev_global_audit TEXT;
  v_request_id VARCHAR(64);
  v_action VARCHAR(80);
BEGIN
  IF p_target_email IS NULL OR btrim(p_target_email::text) = '' THEN
    RAISE EXCEPTION 'Target email is required.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_new_role NOT IN ('super_admin', 'user') THEN
    RAISE EXCEPTION 'Invalid platform_role "%": must be "super_admin" or "user".', p_new_role
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(7382910456129385);

  SELECT * INTO v_target
  FROM public.users
  WHERE email = p_target_email
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target account "%" does not exist.', p_target_email
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_target.platform_role = p_new_role THEN
    RETURN v_target.id;
  END IF;

  IF p_new_role = 'super_admin' THEN
    IF v_target.is_active IS DISTINCT FROM true OR v_target.email_verified_at IS NULL THEN
      RAISE EXCEPTION 'Cannot promote inactive or unverified account "%" to Super Administrator.', p_target_email
        USING ERRCODE = 'check_violation';
    END IF;
    v_action := 'platform.super_admin_promoted_cli';
  ELSE
    SELECT count(*) INTO v_other_super_count
    FROM public.users
    WHERE id <> v_target.id
      AND platform_role = 'super_admin'
      AND is_active = true
      AND email_verified_at IS NOT NULL;

    IF v_other_super_count = 0 THEN
      RAISE EXCEPTION 'Cannot demote the last active verified Super Administrator.'
        USING ERRCODE = 'check_violation';
    END IF;
    v_action := 'platform.super_admin_demoted_cli';
  END IF;

  UPDATE public.users
  SET platform_role = p_new_role
  WHERE id = v_target.id;

  v_prev_global_audit := COALESCE(current_setting('app.allow_global_audit', true), '');
  PERFORM set_config('app.allow_global_audit', 'true', true);
  v_request_id := 'cli_role_' || replace(gen_random_uuid()::text, '-', '');

  INSERT INTO public.audit_logs (
    workspace_id,
    organization_id,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    before_state,
    after_state,
    request_id
  ) VALUES (
    NULL,
    v_target.organization_id,
    NULL,
    v_action,
    'user',
    v_target.id,
    jsonb_build_object('platformRole', v_target.platform_role),
    jsonb_build_object(
      'platformRole', p_new_role,
      'method', 'host_operator_cli',
      'reason', COALESCE(NULLIF(btrim(p_reason), ''), 'host_operator_recovery')
    ),
    v_request_id
  );

  PERFORM set_config('app.allow_global_audit', v_prev_global_audit, true);
  RETURN v_target.id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.subvault_admin_set_platform_role(public.citext, varchar, text) FROM PUBLIC;
--> statement-breakpoint

-- 11. Controlled SECURITY DEFINER function for authenticated Super Admin handover via application role.
--     Enforces inside PostgreSQL: actor is active verified super_admin + holds live recently-reauthenticated session
--     + target is active verified on promotion + last active super_admin protection + mandatory atomic audit log.
CREATE OR REPLACE FUNCTION public.subvault_change_platform_role(
  p_actor_user_id uuid,
  p_actor_session_id uuid,
  p_target_user_id uuid,
  p_new_role varchar(24),
  p_request_id varchar(64),
  p_reason text DEFAULT NULL
)
RETURNS TABLE(user_id uuid, previous_role varchar(24), new_role varchar(24))
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor public.users%ROWTYPE;
  v_session_valid BOOLEAN;
  v_target public.users%ROWTYPE;
  v_other_super_count BIGINT;
  v_prev_global_audit TEXT;
  v_action VARCHAR(80);
BEGIN
  IF p_actor_user_id IS NULL
     OR p_actor_session_id IS NULL
     OR p_target_user_id IS NULL
     OR btrim(COALESCE(p_request_id, '')) = '' THEN
    RAISE EXCEPTION 'actor_user_id, actor_session_id, target_user_id, and request_id are required.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF p_new_role NOT IN ('super_admin', 'user') THEN
    RAISE EXCEPTION 'Invalid platform_role "%": must be "super_admin" or "user".', p_new_role
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(7382910456129385);

  -- 1. Verify actor is an active, email-verified Super Administrator
  SELECT * INTO v_actor
  FROM public.users
  WHERE id = p_actor_user_id
    AND platform_role = 'super_admin'
    AND is_active = true
    AND email_verified_at IS NOT NULL;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only an active, verified Super Administrator may modify platform roles.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 2. Verify actor holds a live, non-revoked session re-authenticated within the last 15 minutes
  SELECT EXISTS (
    SELECT 1
    FROM public.sessions s
    WHERE s.id = p_actor_session_id
      AND s.user_id = p_actor_user_id
      AND s.revoked_at IS NULL
      AND s.expires_at > now()
      AND s.last_reauth_at IS NOT NULL
      AND s.last_reauth_at >= now() - interval '15 minutes'
  ) INTO v_session_valid;

  IF NOT v_session_valid THEN
    RAISE EXCEPTION 'A live, recently re-authenticated Super Administrator session is required to modify platform roles.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- 3. Lock target user and enforce invariants
  SELECT * INTO v_target
  FROM public.users
  WHERE id = p_target_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user does not exist.'
      USING ERRCODE = 'no_data_found';
  END IF;

  IF v_target.platform_role = p_new_role THEN
    RETURN QUERY SELECT v_target.id, v_target.platform_role::varchar(24), p_new_role::varchar(24);
    RETURN;
  END IF;

  IF p_new_role = 'super_admin' THEN
    IF v_target.is_active IS DISTINCT FROM true OR v_target.email_verified_at IS NULL THEN
      RAISE EXCEPTION 'Target account must be active and have a verified email address to become Super Administrator.'
        USING ERRCODE = 'check_violation';
    END IF;
    v_action := 'platform.super_admin_promoted';
  ELSE
    SELECT count(*) INTO v_other_super_count
    FROM public.users
    WHERE id <> v_target.id
      AND platform_role = 'super_admin'
      AND is_active = true
      AND email_verified_at IS NOT NULL;

    IF v_other_super_count = 0 THEN
      RAISE EXCEPTION 'Cannot demote the last active verified Super Administrator.'
        USING ERRCODE = 'check_violation';
    END IF;
    v_action := 'platform.super_admin_demoted';
  END IF;

  UPDATE public.users
  SET platform_role = p_new_role
  WHERE id = v_target.id;

  v_prev_global_audit := COALESCE(current_setting('app.allow_global_audit', true), '');
  PERFORM set_config('app.allow_global_audit', 'true', true);

  INSERT INTO public.audit_logs (
    workspace_id,
    organization_id,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    before_state,
    after_state,
    request_id
  ) VALUES (
    NULL,
    v_target.organization_id,
    p_actor_user_id,
    v_action,
    'user',
    v_target.id,
    jsonb_build_object('platformRole', v_target.platform_role),
    jsonb_build_object(
      'platformRole', p_new_role,
      'method', 'authenticated_handover',
      'actorSessionId', p_actor_session_id,
      'reason', NULLIF(btrim(COALESCE(p_reason, '')), '')
    ),
    p_request_id
  );

  PERFORM set_config('app.allow_global_audit', v_prev_global_audit, true);
  RETURN QUERY SELECT v_target.id, v_target.platform_role::varchar(24), p_new_role::varchar(24);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.subvault_change_platform_role(uuid, uuid, uuid, varchar, varchar, text) FROM PUBLIC;
--> statement-breakpoint

-- 12. Immediately harden existing subvault_app role (if present) with column-scoped UPDATE privileges on public.users
--     (INSERT remains permitted for ordinary registration with default 'user'; trg_users_protect_platform_role blocks non-'user' INSERTs by non-owner roles.)
DO $$
DECLARE
  v_update_cols TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'subvault_app') THEN
    SELECT string_agg(quote_ident(column_name), ', ')
    INTO v_update_cols
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'users'
      AND column_name NOT IN ('id', 'platform_role', 'created_at');

    EXECUTE 'REVOKE UPDATE ON TABLE public.users FROM "subvault_app"';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE public.users TO "subvault_app"';
    EXECUTE format('GRANT UPDATE (%s) ON TABLE public.users TO "subvault_app"', v_update_cols);
    EXECUTE 'REVOKE ALL ON FUNCTION public.subvault_bootstrap_super_admin(public.citext, text) FROM "subvault_app"';
    EXECUTE 'REVOKE ALL ON FUNCTION public.subvault_admin_set_platform_role(public.citext, varchar, text) FROM "subvault_app"';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.subvault_change_platform_role(uuid, uuid, uuid, varchar, varchar, text) TO "subvault_app"';
  END IF;
END $$;
