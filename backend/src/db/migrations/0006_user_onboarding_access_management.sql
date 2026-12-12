-- Migration 0006: User Onboarding, First Installation Lock, Public Registration Control, and Access Management
-- Preserves all Migration 0005 privilege boundaries:
--   - Zero SECURITY DEFINER functions in schema `public`
--   - `subvault_app` retains least-privilege column-level UPDATE (excluding `platform_role`) and zero DELETE on `public.users`
--   - Host-only Super Admin recovery functions in `public` remain revoked from `subvault_app` and PUBLIC
--   - Upgrade-safe seeding marks pre-existing installations with users as `installation_completed = true`

-- ============================================================================
-- 0. Add `audit_scope` column to `public.audit_logs` (matches Drizzle schema)
--    Append-only triggers disallow UPDATE on `audit_logs`, so adding the column
--    with a safe DEFAULT populates existing rows without triggering BEFORE UPDATE.
-- ============================================================================
ALTER TABLE public.audit_logs
  ADD COLUMN IF NOT EXISTS audit_scope varchar(24) NOT NULL DEFAULT 'global';
--> statement-breakpoint

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'chk_audit_logs_scope' AND conrelid = 'public.audit_logs'::regclass
  ) THEN
    ALTER TABLE public.audit_logs
      ADD CONSTRAINT chk_audit_logs_scope
      CHECK (audit_scope IN ('workspace', 'global', 'organization', 'platform'));
  END IF;
END $$;
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS idx_audit_logs_scope_created
  ON public.audit_logs (audit_scope, created_at DESC);
--> statement-breakpoint

-- ============================================================================
-- 1. Singleton System Settings Table (First Installation + Registration Gate)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.system_settings (
  id smallint PRIMARY KEY DEFAULT 1,
  installation_completed boolean NOT NULL DEFAULT false,
  installation_completed_at timestamptz,
  installed_by_user_id uuid REFERENCES public.users(id) ON DELETE RESTRICT,
  public_registration_enabled boolean NOT NULL DEFAULT false,
  updated_by_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_system_settings_singleton CHECK (id = 1),
  CONSTRAINT chk_system_settings_install_consistency CHECK (
    (installation_completed = false AND installation_completed_at IS NULL AND installed_by_user_id IS NULL)
    OR
    (installation_completed = true AND installation_completed_at IS NOT NULL)
  )
);
--> statement-breakpoint

-- Upgrade-safe initialization:
-- Any existing deployment that already contains users is automatically marked installed
-- with public registration disabled by default so upgrades never re-open the installation wizard.
INSERT INTO public.system_settings (
  id,
  installation_completed,
  installation_completed_at,
  installed_by_user_id,
  public_registration_enabled
)
SELECT
  1,
  EXISTS (SELECT 1 FROM public.users),
  CASE WHEN EXISTS (SELECT 1 FROM public.users) THEN now() ELSE NULL END,
  (
    SELECT id
    FROM public.users
    WHERE platform_role = 'super_admin'
      AND is_active = true
      AND suspended_at IS NULL
    ORDER BY created_at ASC
    LIMIT 1
  ),
  false
ON CONFLICT (id) DO NOTHING;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION public.enforce_system_settings_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_is_superuser boolean := false;
  v_is_table_owner boolean := false;
  v_is_privileged boolean := false;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Deletion of system_settings is forbidden.'
      USING ERRCODE = '23001';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    SELECT COALESCE(r.rolsuper, false) INTO v_is_superuser
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = current_user;

    SELECT (pg_catalog.pg_get_userbyid(c.relowner) = current_user) INTO v_is_table_owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'system_settings';

    v_is_privileged := (COALESCE(v_is_superuser, false) OR COALESCE(v_is_table_owner, false));

    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'system_settings primary identity fields are immutable.'
        USING ERRCODE = '23514';
    END IF;

    IF OLD.installation_completed = true AND NEW.installation_completed = false THEN
      RAISE EXCEPTION 'First installation is permanently locked and cannot be reverted.'
        USING ERRCODE = '23514';
    END IF;

    IF OLD.installation_completed = true AND (
      NEW.installation_completed_at IS DISTINCT FROM OLD.installation_completed_at
      OR NEW.installed_by_user_id IS DISTINCT FROM OLD.installed_by_user_id
    ) THEN
      RAISE EXCEPTION 'Installation completion metadata is immutable once locked.'
        USING ERRCODE = '23514';
    END IF;

    IF OLD.installation_completed = false AND (
      NEW.installation_completed IS DISTINCT FROM OLD.installation_completed
      OR NEW.installation_completed_at IS DISTINCT FROM OLD.installation_completed_at
      OR NEW.installed_by_user_id IS DISTINCT FROM OLD.installed_by_user_id
    ) THEN
      IF NOT v_is_privileged THEN
        RAISE EXCEPTION 'installation_completed can only be finalized through the atomic installation procedure.'
          USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
--> statement-breakpoint

DROP TRIGGER IF EXISTS trg_system_settings_protect_install ON public.system_settings;
CREATE TRIGGER trg_system_settings_protect_install
  BEFORE UPDATE OR DELETE ON public.system_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_system_settings_integrity();
--> statement-breakpoint

-- ============================================================================
-- 2. System / Onboarding User Invitations Table
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.user_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email public.citext NOT NULL,
  platform_role varchar(24) NOT NULL DEFAULT 'user',
  workspace_id uuid REFERENCES public.workspaces(id) ON DELETE CASCADE,
  workspace_role public.workspace_role,
  token_hash char(64) NOT NULL UNIQUE,
  invited_by uuid NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_user_invitations_platform_role CHECK (platform_role IN ('super_admin', 'user')),
  CONSTRAINT chk_user_invitations_workspace_pair CHECK (
    (workspace_id IS NULL AND workspace_role IS NULL)
    OR
    (workspace_id IS NOT NULL AND workspace_role IS NOT NULL AND workspace_role <> 'owner')
  ),
  CONSTRAINT chk_user_invitations_state_exclusive CHECK (
    NOT (accepted_at IS NOT NULL AND revoked_at IS NOT NULL)
  ),
  CONSTRAINT chk_user_invitations_expiry_after_create CHECK (expires_at > created_at)
);
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS idx_user_invitations_email
  ON public.user_invitations (email);
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS idx_user_invitations_created_at
  ON public.user_invitations (created_at DESC);
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_invitations_pending_email
  ON public.user_invitations (email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
--> statement-breakpoint

-- ============================================================================
-- 3. Private Internal Schema for Narrowly Scoped Atomic Privileged Operations
--    Placed outside `public` so `public` retains ZERO SECURITY DEFINER procs.
-- ============================================================================
CREATE SCHEMA IF NOT EXISTS subvault_internal;
--> statement-breakpoint

REVOKE ALL ON SCHEMA subvault_internal FROM PUBLIC;
--> statement-breakpoint

-- 3A. Atomic First Installation (permanently self-locking once any user exists)
CREATE OR REPLACE FUNCTION subvault_internal.complete_first_installation(
  p_email public.citext,
  p_password_hash text,
  p_full_name varchar(120),
  p_preferred_language varchar(5) DEFAULT 'en',
  p_preferred_theme varchar(10) DEFAULT 'dark',
  p_request_id varchar(120) DEFAULT NULL
)
RETURNS TABLE (
  user_id uuid,
  email public.citext,
  full_name varchar(120),
  platform_role varchar(24)
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_settings public.system_settings%ROWTYPE;
  v_user_id uuid;
  v_now timestamptz := now();
  v_normalized_email public.citext;
  v_prev_platform_audit text;
BEGIN
  IF p_email IS NULL OR btrim(p_email::text) = '' THEN
    RAISE EXCEPTION 'Email is required for initial installation.'
      USING ERRCODE = '22023';
  END IF;

  IF p_password_hash IS NULL OR length(btrim(p_password_hash)) < 16 THEN
    RAISE EXCEPTION 'A valid password hash is required for initial installation.'
      USING ERRCODE = '22023';
  END IF;

  IF p_full_name IS NULL OR btrim(p_full_name) = '' THEN
    RAISE EXCEPTION 'Full name is required for initial installation.'
      USING ERRCODE = '22023';
  END IF;

  v_normalized_email := lower(btrim(p_email::text))::public.citext;

  -- Serialize concurrent installation requests with the platform-role advisory lock
  PERFORM pg_catalog.pg_advisory_xact_lock(7382910456129385);

  SELECT * INTO v_settings
  FROM public.system_settings
  WHERE id = 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'System settings record is missing.'
      USING ERRCODE = '23514';
  END IF;

  IF v_settings.installation_completed = true THEN
    RAISE EXCEPTION 'Initial installation has already been completed and is permanently locked.'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (SELECT 1 FROM public.users LIMIT 1) THEN
    RAISE EXCEPTION 'Initial installation cannot run because user accounts already exist.'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.users (
    email,
    password_hash,
    full_name,
    preferred_language,
    preferred_theme,
    is_active,
    platform_role,
    email_verified_at,
    last_login_at
  ) VALUES (
    v_normalized_email,
    p_password_hash,
    btrim(p_full_name),
    CASE WHEN p_preferred_language IN ('en', 'ar') THEN p_preferred_language ELSE 'en' END,
    CASE WHEN p_preferred_theme IN ('dark', 'light') THEN p_preferred_theme ELSE 'dark' END,
    true,
    'super_admin',
    v_now,
    v_now
  )
  RETURNING id INTO v_user_id;

  UPDATE public.system_settings
  SET installation_completed = true,
      installation_completed_at = v_now,
      installed_by_user_id = v_user_id,
      public_registration_enabled = false,
      updated_by_user_id = v_user_id,
      updated_at = v_now
  WHERE id = 1;

  v_prev_platform_audit := COALESCE(pg_catalog.current_setting('app.allow_platform_audit', true), '');
  PERFORM pg_catalog.set_config('app.allow_platform_audit', 'true', true);

  INSERT INTO public.audit_logs (
    workspace_id,
    organization_id,
    audit_scope,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    after_state,
    request_id
  ) VALUES (
    NULL,
    NULL,
    'platform',
    v_user_id,
    'setup.completed',
    'system_settings',
    v_user_id,
    jsonb_build_object(
      'installedByUserId', v_user_id,
      'publicRegistrationEnabled', false
    ),
    left(COALESCE(NULLIF(btrim(p_request_id), ''), 'setup-init'), 64)
  );

  PERFORM pg_catalog.set_config('app.allow_platform_audit', v_prev_platform_audit, true);

  RETURN QUERY
  SELECT u.id, u.email, u.full_name, u.platform_role
  FROM public.users u
  WHERE u.id = v_user_id;
END;
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION subvault_internal.complete_first_installation(public.citext, text, varchar, varchar, varchar, varchar) FROM PUBLIC;
--> statement-breakpoint

-- 3B. Audited Super Admin Platform Role Change (requires live SA session + advisory lock + last-SA protection)
DROP FUNCTION IF EXISTS subvault_internal.admin_set_user_platform_role(uuid, uuid, varchar, varchar, text);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION subvault_internal.admin_set_user_platform_role(
  p_actor_user_id uuid,
  p_actor_session_id uuid,
  p_target_user_id uuid,
  p_new_role varchar(24),
  p_request_id varchar(120) DEFAULT NULL,
  p_reason text DEFAULT NULL
)
RETURNS TABLE (
  user_id uuid,
  previous_role varchar(24),
  new_role varchar(24)
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_actor public.users%ROWTYPE;
  v_session_valid boolean := false;
  v_target public.users%ROWTYPE;
  v_other_sa_count bigint;
  v_prev_role varchar(24);
  v_prev_platform_audit text;
BEGIN
  IF p_actor_user_id IS NULL OR p_actor_session_id IS NULL OR p_target_user_id IS NULL THEN
    RAISE EXCEPTION 'actor_user_id, actor_session_id, and target_user_id are required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_new_role NOT IN ('super_admin', 'user') THEN
    RAISE EXCEPTION 'Invalid platform_role "%".', p_new_role
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(7382910456129385);

  SELECT * INTO v_actor
  FROM public.users
  WHERE id = p_actor_user_id
  FOR SHARE;

  IF NOT FOUND
     OR v_actor.platform_role <> 'super_admin'
     OR v_actor.is_active IS NOT TRUE
     OR v_actor.suspended_at IS NOT NULL
     OR v_actor.email_verified_at IS NULL THEN
    RAISE EXCEPTION 'Only an active, verified Super Administrator may modify platform roles.'
      USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.sessions s
    WHERE s.id = p_actor_session_id
      AND s.user_id = p_actor_user_id
      AND s.revoked_at IS NULL
      AND s.expires_at > now()
  ) INTO v_session_valid;

  IF NOT v_session_valid THEN
    RAISE EXCEPTION 'An active, non-revoked Super Administrator session is required to modify platform roles.'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_target
  FROM public.users
  WHERE id = p_target_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user % not found.', p_target_user_id
      USING ERRCODE = 'P0002';
  END IF;

  v_prev_role := v_target.platform_role;

  IF v_prev_role = p_new_role THEN
    RETURN QUERY SELECT v_target.id, v_prev_role, p_new_role;
    RETURN;
  END IF;

  IF p_new_role = 'super_admin' THEN
    IF v_target.is_active IS NOT TRUE OR v_target.suspended_at IS NOT NULL OR v_target.email_verified_at IS NULL THEN
      RAISE EXCEPTION 'Cannot promote an inactive, suspended, or unverified user to super_admin.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF v_prev_role = 'super_admin' AND p_new_role <> 'super_admin' THEN
    SELECT count(*) INTO v_other_sa_count
    FROM (
      SELECT id
      FROM public.users
      WHERE id <> p_target_user_id
        AND platform_role = 'super_admin'
        AND is_active = true
        AND suspended_at IS NULL
        AND email_verified_at IS NOT NULL
      FOR SHARE
    ) remaining_admins;

    IF v_other_sa_count = 0 THEN
      RAISE EXCEPTION 'Cannot demote the last active Super Administrator.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  UPDATE public.users
  SET platform_role = p_new_role,
      updated_at = now()
  WHERE id = p_target_user_id;

  v_prev_platform_audit := COALESCE(pg_catalog.current_setting('app.allow_platform_audit', true), '');
  PERFORM pg_catalog.set_config('app.allow_platform_audit', 'true', true);

  INSERT INTO public.audit_logs (
    workspace_id,
    organization_id,
    audit_scope,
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
    'platform',
    p_actor_user_id,
    'admin.user_role_changed',
    'user',
    p_target_user_id,
    jsonb_build_object('platformRole', v_prev_role),
    jsonb_build_object(
      'platformRole', p_new_role,
      'actorSessionId', p_actor_session_id,
      'reason', COALESCE(NULLIF(btrim(p_reason), ''), 'super_admin_update')
    ),
    left(COALESCE(NULLIF(btrim(p_request_id), ''), 'admin-role-change'), 64)
  );

  PERFORM pg_catalog.set_config('app.allow_platform_audit', v_prev_platform_audit, true);

  RETURN QUERY SELECT p_target_user_id, v_prev_role, p_new_role;
END;
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION subvault_internal.admin_set_user_platform_role(uuid, uuid, uuid, varchar, varchar, text) FROM PUBLIC;
--> statement-breakpoint

-- 3C. Atomic Invitation Acceptance (uses server-stored role from hashed token; never trusts caller role)
CREATE OR REPLACE FUNCTION subvault_internal.accept_user_invitation(
  p_token_hash char(64),
  p_full_name varchar(120),
  p_password_hash text,
  p_preferred_language varchar(5) DEFAULT 'en',
  p_preferred_theme varchar(10) DEFAULT 'dark',
  p_request_id varchar(120) DEFAULT NULL
)
RETURNS TABLE (
  invitation_id uuid,
  user_id uuid,
  email public.citext,
  platform_role varchar(24),
  workspace_id uuid,
  workspace_role public.workspace_role,
  invited_by uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_invite public.user_invitations%ROWTYPE;
  v_inviter public.users%ROWTYPE;
  v_settings public.system_settings%ROWTYPE;
  v_user_id uuid;
  v_now timestamptz := now();
  v_prev_platform_audit text;
BEGIN
  IF p_token_hash IS NULL OR length(p_token_hash) <> 64 THEN
    RAISE EXCEPTION 'Invalid invitation token hash.'
      USING ERRCODE = '22023';
  END IF;

  IF p_full_name IS NULL OR btrim(p_full_name) = '' THEN
    RAISE EXCEPTION 'Full name is required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_password_hash IS NULL OR length(btrim(p_password_hash)) < 16 THEN
    RAISE EXCEPTION 'A valid password hash is required.'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_settings
  FROM public.system_settings
  WHERE id = 1;

  IF NOT FOUND OR v_settings.installation_completed IS NOT TRUE THEN
    RAISE EXCEPTION 'Initial installation must be completed before accepting invitations.'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_invite
  FROM public.user_invitations
  WHERE token_hash = p_token_hash
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVITATION_INVALID'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_invite.accepted_at IS NOT NULL THEN
    RAISE EXCEPTION 'INVITATION_ALREADY_ACCEPTED'
      USING ERRCODE = '23505';
  END IF;

  IF v_invite.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'INVITATION_REVOKED'
      USING ERRCODE = '22023';
  END IF;

  IF v_invite.expires_at <= v_now THEN
    RAISE EXCEPTION 'INVITATION_EXPIRED'
      USING ERRCODE = '22007';
  END IF;

  IF v_invite.platform_role = 'super_admin' THEN
    SELECT * INTO v_inviter
    FROM public.users
    WHERE id = v_invite.invited_by
    FOR SHARE;

    IF NOT FOUND
       OR v_inviter.platform_role <> 'super_admin'
       OR v_inviter.is_active IS NOT TRUE
       OR v_inviter.suspended_at IS NOT NULL
       OR v_inviter.email_verified_at IS NULL THEN
      RAISE EXCEPTION 'Super Administrator invitation issuer is no longer authorized.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM public.users u WHERE u.email = v_invite.email) THEN
    RAISE EXCEPTION 'EMAIL_ALREADY_REGISTERED'
      USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.users (
    email,
    password_hash,
    full_name,
    preferred_language,
    preferred_theme,
    is_active,
    platform_role,
    email_verified_at,
    last_login_at
  ) VALUES (
    v_invite.email,
    p_password_hash,
    btrim(p_full_name),
    CASE WHEN p_preferred_language IN ('en', 'ar') THEN p_preferred_language ELSE 'en' END,
    CASE WHEN p_preferred_theme IN ('dark', 'light') THEN p_preferred_theme ELSE 'dark' END,
    true,
    v_invite.platform_role,
    v_now,
    v_now
  )
  RETURNING id INTO v_user_id;

  UPDATE public.user_invitations
  SET accepted_at = v_now,
      accepted_by_user_id = v_user_id
  WHERE id = v_invite.id;

  v_prev_platform_audit := COALESCE(pg_catalog.current_setting('app.allow_platform_audit', true), '');
  PERFORM pg_catalog.set_config('app.allow_platform_audit', 'true', true);

  INSERT INTO public.audit_logs (
    workspace_id,
    organization_id,
    audit_scope,
    actor_user_id,
    action,
    entity_type,
    entity_id,
    after_state,
    request_id
  ) VALUES (
    NULL,
    NULL,
    'platform',
    v_user_id,
    'invitation.accepted',
    'user_invitation',
    v_invite.id,
    jsonb_build_object(
      'email', v_invite.email::text,
      'platformRole', v_invite.platform_role,
      'workspaceId', v_invite.workspace_id,
      'workspaceRole', v_invite.workspace_role
    ),
    left(COALESCE(NULLIF(btrim(p_request_id), ''), 'invite-accept'), 64)
  );

  PERFORM pg_catalog.set_config('app.allow_platform_audit', v_prev_platform_audit, true);

  RETURN QUERY
  SELECT
    v_invite.id,
    v_user_id,
    v_invite.email,
    v_invite.platform_role,
    v_invite.workspace_id,
    v_invite.workspace_role,
    v_invite.invited_by;
END;
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION subvault_internal.accept_user_invitation(char, varchar, text, varchar, varchar, varchar) FROM PUBLIC;
--> statement-breakpoint

-- ============================================================================
-- 4. Apply least-privilege database permissions directly in SQL migration
--    for existing non-superuser app roles (`subvault_app` or custom DB_APP_USER)
--    so standalone `drizzle-kit migrate` / `psql` runs match bootstrapAppRole.
-- ============================================================================
DO $$
DECLARE
  v_role RECORD;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE NOT rolsuper
      AND rolname NOT LIKE 'pg_%'
      AND (
        rolname = 'subvault_app'
        OR has_table_privilege(oid, 'public.users', 'SELECT')
      )
  LOOP
    -- system_settings: SELECT + narrow column-level UPDATE only (zero INSERT/DELETE or install lock tamper)
    EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON TABLE public.system_settings FROM %I', v_role.rolname);
    EXECUTE format('GRANT SELECT ON TABLE public.system_settings TO %I', v_role.rolname);
    EXECUTE format(
      'GRANT UPDATE (public_registration_enabled, updated_by_user_id, updated_at) ON TABLE public.system_settings TO %I',
      v_role.rolname
    );

    -- user_invitations: SELECT, INSERT, UPDATE only (invitations are revoked, never hard-deleted)
    EXECUTE format('REVOKE DELETE ON TABLE public.user_invitations FROM %I', v_role.rolname);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE public.user_invitations TO %I', v_role.rolname);

    -- subvault_internal schema & narrowly scoped routines
    EXECUTE format('GRANT USAGE ON SCHEMA subvault_internal TO %I', v_role.rolname);
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION subvault_internal.complete_first_installation(public.citext, text, varchar, varchar, varchar, varchar) TO %I',
      v_role.rolname
    );
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION subvault_internal.admin_set_user_platform_role(uuid, uuid, uuid, varchar, varchar, text) TO %I',
      v_role.rolname
    );
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION subvault_internal.accept_user_invitation(char, varchar, text, varchar, varchar, varchar) TO %I',
      v_role.rolname
    );
  END LOOP;
END $$;
