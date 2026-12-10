-- Migration 0005: Security & Integrity Hardening Follow-up for Migration 0004
-- Remediates all five Phase 2 review findings safely for both fresh installs (0000..0005) and upgrades from 0004.

-- 1. Remove SECURITY DEFINER escalation path on subvault_change_platform_role & revoke EXECUTE from PUBLIC / app roles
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
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor public.users%ROWTYPE;
  v_session_valid BOOLEAN;
  v_target public.users%ROWTYPE;
  v_other_super_count BIGINT;
  v_prev_platform_audit TEXT;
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
    FROM (
      SELECT id
      FROM public.users
      WHERE id <> v_target.id
        AND platform_role = 'super_admin'
        AND is_active = true
        AND email_verified_at IS NOT NULL
      FOR SHARE
    ) remaining_admins;

    IF v_other_super_count = 0 THEN
      RAISE EXCEPTION 'Cannot demote the last active verified Super Administrator.'
        USING ERRCODE = 'check_violation';
    END IF;
    v_action := 'platform.super_admin_demoted';
  END IF;

  UPDATE public.users
  SET platform_role = p_new_role
  WHERE id = v_target.id;

  v_prev_platform_audit := COALESCE(current_setting('app.allow_platform_audit', true), '');
  PERFORM set_config('app.allow_platform_audit', 'true', true);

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
      'method', 'privileged_handover',
      'actorSessionId', p_actor_session_id,
      'reason', NULLIF(btrim(COALESCE(p_reason, '')), '')
    ),
    p_request_id
  );

  PERFORM set_config('app.allow_platform_audit', v_prev_platform_audit, true);
  RETURN QUERY SELECT v_target.id, v_target.platform_role::varchar(24), p_new_role::varchar(24);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.subvault_change_platform_role(uuid, uuid, uuid, varchar, varchar, text) FROM PUBLIC;
--> statement-breakpoint

-- 2. Harden trg_users_protect_platform_role: serialize concurrent demotions/deletes with advisory lock & block direct Super Admin deletion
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
    IF OLD.platform_role = 'super_admin' THEN
      PERFORM pg_catalog.pg_advisory_xact_lock(7382910456129385);
      RAISE EXCEPTION 'Super Administrator accounts cannot be deleted directly and must be demoted first.'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;

  -- TG_OP = 'UPDATE'
  IF OLD.platform_role = 'super_admin' OR NEW.platform_role = 'super_admin' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(7382910456129385);
  END IF;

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
      FROM (
        SELECT id
        FROM public.users
        WHERE id <> OLD.id
          AND platform_role = 'super_admin'
          AND is_active = true
          AND email_verified_at IS NOT NULL
        FOR SHARE
      ) remaining_admins;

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

-- 3. Update host-operator bootstrap & recovery functions to write audit logs under app.allow_platform_audit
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
  v_prev_platform_audit TEXT;
  v_request_id VARCHAR(64);
BEGIN
  IF p_email IS NULL OR btrim(p_email::text) = '' THEN
    RAISE EXCEPTION 'Target email is required for Super Administrator bootstrap.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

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

  IF v_target.platform_role = 'super_admin' THEN
    RETURN v_target.id;
  END IF;

  SELECT count(*) INTO v_active_super_count
  FROM (
    SELECT id
    FROM public.users
    WHERE platform_role = 'super_admin'
      AND is_active = true
      AND email_verified_at IS NOT NULL
    FOR SHARE
  ) existing_admins;

  IF v_active_super_count > 0 THEN
    RAISE EXCEPTION 'An active Super Administrator already exists; initial bootstrap is disabled. Use subvault_admin_set_platform_role for authorized recovery.'
      USING ERRCODE = 'check_violation';
  END IF;

  UPDATE public.users
  SET platform_role = 'super_admin'
  WHERE id = v_target.id;

  v_prev_platform_audit := COALESCE(current_setting('app.allow_platform_audit', true), '');
  PERFORM set_config('app.allow_platform_audit', 'true', true);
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

  PERFORM set_config('app.allow_platform_audit', v_prev_platform_audit, true);
  RETURN v_target.id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.subvault_bootstrap_super_admin(public.citext, text) FROM PUBLIC;
--> statement-breakpoint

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
  v_prev_platform_audit TEXT;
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
    FROM (
      SELECT id
      FROM public.users
      WHERE id <> v_target.id
        AND platform_role = 'super_admin'
        AND is_active = true
        AND email_verified_at IS NOT NULL
      FOR SHARE
    ) remaining_admins;

    IF v_other_super_count = 0 THEN
      RAISE EXCEPTION 'Cannot demote the last active verified Super Administrator.'
        USING ERRCODE = 'check_violation';
    END IF;
    v_action := 'platform.super_admin_demoted_cli';
  END IF;

  UPDATE public.users
  SET platform_role = p_new_role
  WHERE id = v_target.id;

  v_prev_platform_audit := COALESCE(current_setting('app.allow_platform_audit', true), '');
  PERFORM set_config('app.allow_platform_audit', 'true', true);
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

  PERFORM set_config('app.allow_platform_audit', v_prev_platform_audit, true);
  RETURN v_target.id;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.subvault_admin_set_platform_role(public.citext, varchar, text) FROM PUBLIC;
--> statement-breakpoint

-- 4. Block users.organization_id reassignment while incompatible workspace memberships remain
CREATE OR REPLACE FUNCTION public.subvault_enforce_user_org_reassignment()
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
    JOIN public.workspaces w ON w.id = wm.workspace_id
    WHERE wm.user_id = NEW.id
      AND w.organization_id IS NOT NULL
      AND w.organization_id <> NEW.organization_id;

    IF v_conflict_count > 0 THEN
      RAISE EXCEPTION 'Cannot reassign user to organization %: % active workspace membership(s) belong to another organization. Remove or transfer those memberships first.', NEW.organization_id, v_conflict_count
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "trg_users_org_reassignment" ON "public"."users";
--> statement-breakpoint
CREATE TRIGGER "trg_users_org_reassignment"
  BEFORE UPDATE OF "organization_id" ON "public"."users"
  FOR EACH ROW
  EXECUTE FUNCTION public.subvault_enforce_user_org_reassignment();
--> statement-breakpoint

-- 5. Tighten audit_logs RLS: restrict app.allow_global_audit to workspace_id IS NULL AND organization_id IS NULL
--    and introduce explicit app.allow_platform_audit for authorized platform-wide audit operations.
DROP POLICY IF EXISTS "audit_logs_workspace_isolation" ON "public"."audit_logs";
--> statement-breakpoint
CREATE POLICY "audit_logs_workspace_isolation" ON "public"."audit_logs"
  USING (
    workspace_id = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    OR organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid
    OR (
      workspace_id IS NULL
      AND organization_id IS NULL
      AND current_setting('app.allow_global_audit', true) = 'true'
    )
    OR current_setting('app.allow_platform_audit', true) = 'true'
  )
  WITH CHECK (
    workspace_id = NULLIF(current_setting('app.current_workspace_id', true), '')::uuid
    OR organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid
    OR (
      workspace_id IS NULL
      AND organization_id IS NULL
      AND current_setting('app.allow_global_audit', true) = 'true'
    )
    OR current_setting('app.allow_platform_audit', true) = 'true'
  );
--> statement-breakpoint

-- 6. Prevent contradictory reminder states (legacy_snapshot records must have empty reminder_overrides)
UPDATE "public"."subscriptions"
SET "reminder_overrides" = '{}'::jsonb
WHERE "reminder_mode" = 'legacy_snapshot'
  AND "reminder_overrides" <> '{}'::jsonb;
--> statement-breakpoint
UPDATE "public"."assets"
SET "reminder_overrides" = '{}'::jsonb
WHERE "reminder_mode" = 'legacy_snapshot'
  AND "reminder_overrides" <> '{}'::jsonb;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_subscriptions_legacy_no_overrides' AND conrelid = 'public.subscriptions'::regclass
  ) THEN
    ALTER TABLE "public"."subscriptions"
      ADD CONSTRAINT "chk_subscriptions_legacy_no_overrides"
      CHECK ("reminder_mode" <> 'legacy_snapshot' OR "reminder_overrides" = '{}'::jsonb);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_assets_legacy_no_overrides' AND conrelid = 'public.assets'::regclass
  ) THEN
    ALTER TABLE "public"."assets"
      ADD CONSTRAINT "chk_assets_legacy_no_overrides"
      CHECK ("reminder_mode" <> 'legacy_snapshot' OR "reminder_overrides" = '{}'::jsonb);
  END IF;
END $$;
--> statement-breakpoint

-- 7. Revoke DELETE on public.users and EXECUTE on all platform-role functions from every non-superuser role
--    (handles both default subvault_app and any custom DB_APP_USER role).
DO $$
DECLARE
  v_role RECORD;
  v_update_cols TEXT;
BEGIN
  SELECT string_agg(quote_ident(column_name), ', ')
  INTO v_update_cols
  FROM information_schema.columns
  WHERE table_schema = 'public'
    AND table_name = 'users'
    AND column_name NOT IN ('id', 'platform_role', 'created_at');

  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE NOT rolsuper
      AND rolname NOT LIKE 'pg_%'
      AND (
        rolname = 'subvault_app'
        OR has_table_privilege(oid, 'public.users', 'UPDATE')
        OR has_table_privilege(oid, 'public.users', 'DELETE')
        OR has_function_privilege(oid, 'public.subvault_change_platform_role(uuid, uuid, uuid, varchar, varchar, text)', 'EXECUTE')
        OR has_function_privilege(oid, 'public.subvault_bootstrap_super_admin(public.citext, text)', 'EXECUTE')
        OR has_function_privilege(oid, 'public.subvault_admin_set_platform_role(public.citext, varchar, text)', 'EXECUTE')
      )
  LOOP
    EXECUTE format('REVOKE UPDATE, DELETE ON TABLE public.users FROM %I', v_role.rolname);
    IF v_update_cols IS NOT NULL THEN
      EXECUTE format('GRANT UPDATE (%s) ON TABLE public.users TO %I', v_update_cols, v_role.rolname);
    END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION public.subvault_bootstrap_super_admin(public.citext, text) FROM %I', v_role.rolname);
    EXECUTE format('REVOKE ALL ON FUNCTION public.subvault_admin_set_platform_role(public.citext, varchar, text) FROM %I', v_role.rolname);
    EXECUTE format('REVOKE ALL ON FUNCTION public.subvault_change_platform_role(uuid, uuid, uuid, varchar, varchar, text) FROM %I', v_role.rolname);
  END LOOP;
END $$;
