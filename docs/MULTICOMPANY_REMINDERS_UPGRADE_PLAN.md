# SubVault — Multi-Company RBAC & 3-State Reminder Upgrade Plan

## Status
- **Phase 1 (Audit & Hardened Design)**: Completed and approved with final security requirements incorporated below.
- **Phase 2 (Additive Database Schema & Migration `0004`)**: Development environment only. **Do not apply to live CasaOS production until staging validation is completed.**
- **Phases 3–5 (Backend APIs, 3-State Reminder Engine, Admin/Settings UI)**: Pending completion and verification of Phase 2.

---

## 1. Super Administrator Bootstrap & Recovery Security

### Invariants
1. **No public registration privilege escalation**: `POST /api/v1/auth/register` always creates ordinary accounts (`platform_role = 'user'`, `company_role = 'member'`, `organization_id = NULL`). Even if the registered email matches an operator-configured email, registration never grants `super_admin`.
2. **Existing, active, email-verified account required**: Initial bootstrap and any subsequent promotion require that the target account:
   - Already exists in `public.users`
   - Has `is_active = true`
   - Has `email_verified_at IS NOT NULL` (unverified accounts are rejected at the database level with `check_violation`)
3. **Explicit host-side operator action**: Super Administrator bootstrap never runs automatically during HTTP requests, API startup, or routine `db:migrate`. An authorized server operator with host access and `db_admin_password` must explicitly run the CLI command.
4. **Password & session preservation**: Bootstrap, promotion, and demotion never modify `users.password_hash`, `users.email_verified_at`, or existing `sessions` (unless `--revoke-sessions` is explicitly passed on demotion).
5. **Idempotency & single-bootstrap guard**:
   - Running bootstrap for a user who is already an active verified `super_admin` is a safe idempotent no-op.
   - Running bootstrap when a *different* active verified `super_admin` already exists is rejected by PostgreSQL so bootstrap cannot be abused to silently add or replace administrators.
6. **Last active Super Administrator protection**: PostgreSQL blocks demoting, deactivating, unverifying, or deleting the last active verified Super Administrator.
7. **Mandatory immutable audit trail**: Every bootstrap, promotion, and demotion atomically writes an append-only row into `public.audit_logs` within the same database transaction.

### Host-Side Bootstrap & Recovery Commands (CasaOS / Docker Production)
> Note: The CLI script (`backend/src/db/manageSuperAdmin.ts` -> `dist/db/manageSuperAdmin.js`) will be added in Phase 3 and calls the owner-only PostgreSQL functions introduced in Phase 2 (`public.subvault_bootstrap_super_admin` and `public.subvault_admin_set_platform_role`).

**Initial Bootstrap (one-time, when zero Super Admins exist):**
```bash
docker compose run --rm --no-deps subvault-migrate \
  node dist/db/manageSuperAdmin.js bootstrap \
  --email "admin@example.com" \
  --confirm
```

**List Active Super Administrators (read-only):**
```bash
docker compose run --rm --no-deps subvault-migrate \
  node dist/db/manageSuperAdmin.js list
```

**Promote a Second Verified Active User (Break-Glass / Recovery):**
```bash
docker compose run --rm --no-deps subvault-migrate \
  node dist/db/manageSuperAdmin.js promote \
  --email "backup-admin@example.com" \
  --reason "Secondary super admin onboarding" \
  --confirm
```

**Demote a Super Administrator (requires at least one other active verified Super Admin):**
```bash
docker compose run --rm --no-deps subvault-migrate \
  node dist/db/manageSuperAdmin.js demote \
  --email "former-admin@example.com" \
  --reason "Offboarding" \
  --confirm
```
*(Optional: add `--revoke-sessions` during demotion if immediate session invalidation is desired.)*

---

## 2. Database-Level `platform_role` Protection Architecture (Migrations `0004` + `0005`)

SubVault **does not rely on a spoofable session variable** (such as `app.allow_platform_role_change`) and exposes **zero SQL privilege-escalation paths** to the runtime application role (`subvault_app`). PostgreSQL enforces three independent layers using the existing role separation (`postgres` / `DB_ADMIN_USER` for migrations & host operator CLI vs. least-privilege `subvault_app` for API & worker runtime):

1. **Layer 1 — PostgreSQL Table & Column Privileges (`GRANT` / `REVOKE`)**:
   - `subvault_app` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`) has table-level `UPDATE` and `DELETE` revoked on `public.users`.
   - Column-scoped `UPDATE (...)` privileges are granted on `public.users` **explicitly excluding `id`, `platform_role`, and `created_at`**.
   - Any direct SQL `UPDATE public.users SET platform_role = ...` or `DELETE FROM public.users` executed by `subvault_app` is rejected by PostgreSQL with `42501 (insufficient_privilege)` before triggers even execute.
   - `INSERT` remains compatible with ORM default-column inserts (`platform_role = 'user'`), while `trg_users_protect_platform_role` rejects any `INSERT` setting `platform_role <> 'user'` by any non-owner role with `42501`.
2. **Layer 2 — Host-Operator-Only Functions (Zero `SECURITY DEFINER` Escalation Surface)**:
   - All platform-role functions (`public.subvault_bootstrap_super_admin`, `public.subvault_admin_set_platform_role`, `public.subvault_change_platform_role`) run as **`SECURITY INVOKER`** with locked `SET search_path = pg_catalog, public`, and have `EXECUTE` revoked from `PUBLIC` and all non-superuser roles (including `subvault_app`).
   - Platform role changes are strictly restricted to the authorized host-side operator CLI connecting via `DB_ADMIN_USER`.
   - Every transition acquires `pg_advisory_xact_lock(7382910456129385)`, enforces active + email-verified targets on promotion, preserves passwords and sessions, enforces last-active-verified-Super-Admin protection on demotion, and atomically writes an append-only row into `public.audit_logs`.
3. **Layer 3 — Defense-in-Depth Table Triggers & Audit/Tenant Isolation**:
   - `trg_users_protect_platform_role`: blocks non-owner `INSERT`/`UPDATE` of `platform_role`, enforces `is_active = true AND email_verified_at IS NOT NULL` for `'super_admin'`, blocks suspending/deactivating an active Super Admin prior to demotion, **unconditionally blocks direct `DELETE` of any Super Admin account** (must be demoted first), and acquires `pg_advisory_xact_lock(7382910456129385)` + `FOR SHARE` locking to preserve the last active verified Super Admin invariant under concurrent transactions.
   - `trg_workspace_members_org_boundary`, `trg_workspaces_org_reassignment`, and `trg_users_org_reassignment`: enforce cross-company isolation across membership inserts/updates, workspace organization changes, and user organization transfers (requiring incompatible memberships to be removed first).
   - `audit_logs` RLS policy strictly separates four scopes: workspace (`app.current_workspace_id`), organization (`app.current_organization_id`), truly global non-company events (`workspace_id IS NULL AND organization_id IS NULL AND app.allow_global_audit = 'true'`), and explicit platform-wide audit context (`app.allow_platform_audit = 'true'`, reserved strictly for verified Super Admin / host operations).

---

## 3. Zero-Guesswork 3-State Reminder Schema Design

- Existing `reminder_days smallint[]` columns on `subscriptions` and `assets` are preserved untouched.
- Migrations `0004` + `0005` add and enforce two additive columns on both `subscriptions` and `assets`:
  - `reminder_mode varchar(24) NOT NULL` (`CHECK (reminder_mode IN ('inherit', 'legacy_snapshot'))`)
  - `reminder_overrides jsonb NOT NULL DEFAULT '{}'::jsonb` (`CHECK (jsonb_typeof(reminder_overrides) = 'object')`) + `CHECK (reminder_mode <> 'legacy_snapshot' OR reminder_overrides = '{}'::jsonb)` + trigger `subvault_validate_reminder_overrides()` validating day keys (`1..365`) and values (`'enabled' | 'disabled'`).
- **Backfill without guessing user intent**:
  1. Columns are added with initial default `'legacy_snapshot'`, so PostgreSQL marks all pre-existing rows as `'legacy_snapshot'` in metadata without rewriting tables or altering `reminder_days`.
  2. Immediately afterward in the same migration, the column default is altered to `'inherit'` so every newly created record dynamically inherits `workspace_settings.default_reminder_days`.
  3. Existing production records retain their exact historical effective reminders until explicitly switched via **Reset to Default** (`reminder_mode = 'inherit', reminder_overrides = '{}'::jsonb`).
- **PostgreSQL 16 Verification Prerequisite**: Local sandbox verification runs on PostgreSQL 15.20; before applying migrations `0004` and `0005` to production, run the full staging migration and test suite against a real `postgres:16-alpine` instance.

---

## 4. Production Data Safety & Staging Migration Validation Procedure

> **CRITICAL**: Never run migration `0004` directly against the live CasaOS production database without first completing steps 1–4 below.

### Step 1 — Pre-Migration Inventory (Read-Only on Production)
```bash
docker compose exec -T postgres sh -lc \
  'PGPASSWORD="$(cat /run/secrets/db_admin_password)" psql -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-subvault}" -c "
    SELECT '\''users'\'' AS tbl, count(*) FROM users
    UNION ALL SELECT '\''organizations'\'', count(*) FROM organizations
    UNION ALL SELECT '\''workspaces'\'', count(*) FROM workspaces
    UNION ALL SELECT '\''workspace_settings'\'', count(*) FROM workspace_settings
    UNION ALL SELECT '\''subscriptions'\'', count(*) FROM subscriptions
    UNION ALL SELECT '\''assets'\'', count(*) FROM assets
    UNION ALL SELECT '\''notifications'\'', count(*) FROM notifications
    UNION ALL SELECT '\''notification_deliveries'\'', count(*) FROM notification_deliveries;
  "'
```

### Step 2 — Mandatory Full Backup & Checksum Verification
```bash
mkdir -p ./backups
BACKUP_FILE="./backups/subvault_pre_0004_$(date -u +%Y%m%dT%H%M%SZ).dump"

docker compose exec -T postgres sh -lc \
  'PGPASSWORD="$(cat /run/secrets/db_admin_password)" pg_dump -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-subvault}" -Fc --no-owner' \
  > "${BACKUP_FILE}"

sha256sum "${BACKUP_FILE}" | tee "${BACKUP_FILE}.sha256"
ls -lh "${BACKUP_FILE}"
```

### Step 3 — Restore Backup to an Isolated Staging Database (`subvault_staging`)
```bash
docker compose exec -T postgres sh -lc \
  'PGPASSWORD="$(cat /run/secrets/db_admin_password)" psql -U "${POSTGRES_USER:-postgres}" -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS subvault_staging;" -c "CREATE DATABASE subvault_staging ENCODING '\''UTF8'\'';"'

cat "${BACKUP_FILE}" | docker compose exec -T postgres sh -lc \
  'PGPASSWORD="$(cat /run/secrets/db_admin_password)" pg_restore -U "${POSTGRES_USER:-postgres}" -d subvault_staging --no-owner --exit-on-error'
```
Verify restored staging row counts match Step 1 exactly before continuing.

### Step 4 — Test Migration `0004` Against `subvault_staging` Only
```bash
docker compose run --rm --no-deps -e DB_NAME=subvault_staging subvault-migrate
```
Run post-migration validation assertions against `subvault_staging`:
1. **Legacy preservation**: Confirm `SELECT count(*) FROM subscriptions WHERE reminder_mode <> 'legacy_snapshot';` and `SELECT count(*) FROM assets WHERE reminder_mode <> 'legacy_snapshot';` both return `0`, and compare every `(id, reminder_days)` against the live production database to verify 100% exact equality.
2. **New record inheritance**: Inside a rolled-back transaction (`BEGIN; INSERT INTO subscriptions ... RETURNING reminder_mode, reminder_overrides; ROLLBACK;`), confirm new rows default to `reminder_mode = 'inherit'` and `reminder_overrides = '{}'`.
3. **Reset to Default behavior**: Inside a rolled-back transaction, update one legacy record to `reminder_mode = 'inherit', reminder_overrides = '{}'::jsonb` and confirm only that record transitions while other legacy rows remain `'legacy_snapshot'`.
4. **Privilege boundary check**: Connect as `subvault_app` to `subvault_staging` and verify `UPDATE users SET platform_role = 'super_admin'` fails with `ERROR: permission denied for table users`, and `SELECT subvault_bootstrap_super_admin('test@example.com')` fails with `ERROR: permission denied for function`.
5. **Cleanup staging DB**: Once verified, `DROP DATABASE subvault_staging;`.

### Step 5 — Rollback Plan (If Needed After Future Production Maintenance Window)
If any issue occurs during a future production upgrade, stop `subvault-api` and `subvault-worker`, restore the verified `${BACKUP_FILE}` created in Step 2 using `pg_restore --clean --if-exists`, and restart the previous image version. Never manually drop columns or tables on live data without a verified backup.
