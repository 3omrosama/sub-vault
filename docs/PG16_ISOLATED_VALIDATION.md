# SubVault — Isolated PostgreSQL 16 Validation Package

This package validates SubVault's Phase 2 database schema, migrations (`0000`–`0005`), security hardening, privilege boundaries, reminder `legacy_snapshot` / `inherit` behavior, and the full backend integration test suite against a clean `postgres:16-alpine` instance **before** Phase 3 or any production migration.

## Isolation & Safety Guarantees

- **Dedicated image**: `postgres:16-alpine` (exact match to production `docker-compose.yml`).
- **Locked Compose project**: `subvault-pg16-validation`, enforced via both top-level `name:` AND explicit `-p subvault-pg16-validation --env-file /dev/null` on every `docker compose` call (cannot inherit `COMPOSE_PROJECT_NAME` from shell or `.env`).
- **Separate volume**: `subvault_pg16_validation_data` — never mounts or touches `subvault_pg_data` or `subvault_minio_data`.
- **Zero host ports**: `postgres-pg16-val` exposes no host port, eliminating port collisions with CasaOS or existing PostgreSQL instances.
- **Internal network**: `pg16_validation_net` uses `internal: true` (isolated container-to-container bridge).
- **Strict build-context allowlist**: `docker/pg16-validation.Dockerfile.dockerignore` (with `DOCKER_BUILDKIT=1`) prevents `.env`, `./secrets/`, backups, `node_modules/`, and `.git` from entering the Docker build context.
- **No production credentials**: Requires ephemeral runtime passwords (`PG16_VAL_ADMIN_PASSWORD`, `PG16_VAL_APP_PASSWORD`) generated in memory; never reads `./secrets` or `.env`.
- **Fail-closed verifier guard**: `backend/src/db/verifyPg16Validation.ts` refuses production database names (`subvault`, `postgres`, etc.) and any host other than `postgres-pg16-val` before opening a database connection.

## Package Files

| File | Purpose |
| --- | --- |
| `docker-compose.pg16-validation.yml` | Isolated `postgres:16-alpine` + validator service stack |
| `docker/pg16-validation.Dockerfile` | Self-contained `node:22-alpine` + `postgresql16-client` validation image |
| `docker/pg16-validation.Dockerfile.dockerignore` | Strict BuildKit allowlist blocking `.env`, `secrets/`, backups, and `node_modules/` from the validation build context |
| `backend/src/db/verifyPg16Validation.ts` | Automated PG16 version, `0000`–`0005` migration, repeat-safety, `subvault_app` privilege, exploit refusal, and reminder constraint verifier with fail-closed target guard |
| `scripts/validate-pg16.sh` | One-command orchestrator with locked Compose project, `--env-file /dev/null`, resolved-config audit, ephemeral passwords, and scoped automatic cleanup |

---

## 1. Setup

On any isolated staging host or CasaOS Docker host (do **not** copy `./secrets` or `.env`):

```bash
git checkout <target-branch-or-commit>
chmod +x scripts/validate-pg16.sh
```

Verify Docker and Docker Compose v2 are available:

```bash
docker --version
docker compose version
```

---

## 2. Execution

### Option A — Automated One-Command Run (Recommended)

Runs all isolation preflight checks (static + fully resolved `docker compose config`), executes the full validation suite, and automatically deletes only the `subvault-pg16-validation` containers, internal network, and `subvault_pg16_validation_data` volume on exit:

```bash
./scripts/validate-pg16.sh
```

To leave the isolated PostgreSQL 16 container running after execution for manual inspection:

```bash
./scripts/validate-pg16.sh --keep
```

### Option B — Step-by-Step Manual Execution

```bash
# 1. Clear inherited Compose variables, enforce BuildKit allowlist, and generate ephemeral passwords
unset COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PROFILES COMPOSE_ENV_FILES COMPOSE_PATH_SEPARATOR
export DOCKER_BUILDKIT=1 COMPOSE_DOCKER_CLI_BUILD=1
export PG16_VAL_ADMIN_PASSWORD="$(openssl rand -hex 24)"
export PG16_VAL_APP_PASSWORD="$(openssl rand -hex 24)"

# 2. Verify resolved Compose project name before any action (must print: name: subvault-pg16-validation)
docker compose --env-file /dev/null -p subvault-pg16-validation -f docker-compose.pg16-validation.yml config | head -n 5

# 3. Ensure a clean slate strictly scoped to subvault-pg16-validation
docker compose --env-file /dev/null -p subvault-pg16-validation -f docker-compose.pg16-validation.yml down -v --remove-orphans

# 4. Build the isolated validator image and start postgres:16-alpine
docker compose --env-file /dev/null -p subvault-pg16-validation -f docker-compose.pg16-validation.yml build validator-pg16
docker compose --env-file /dev/null -p subvault-pg16-validation -f docker-compose.pg16-validation.yml up -d --wait postgres-pg16-val

# 5. Run lint, build, complete migrations 0000–0005, repeat-safety,
#    subvault_app privilege audit, exploit refusal, and reminder constraint checks
docker compose --env-file /dev/null -p subvault-pg16-validation -f docker-compose.pg16-validation.yml run --rm validator-pg16 sh -c '
  set -eu
  npm run lint
  npm run build
  npx tsx src/db/verifyPg16Validation.ts
'

# 6. Run the 5 security exploit regression tests + pre-0004 staging upgrade test
docker compose --env-file /dev/null -p subvault-pg16-validation -f docker-compose.pg16-validation.yml run --rm validator-pg16 \
  npx vitest run src/tests/phase5.migration_0004_security.integration.test.ts

# 7. Run the full backend integration test suite (all 8 test files / 36 tests)
docker compose --env-file /dev/null -p subvault-pg16-validation -f docker-compose.pg16-validation.yml run --rm validator-pg16 \
  npm run test -- --fileParallelism=false
```

---

## 3. Verification Checklist & Manual Inspection Queries

All of the following must pass with exit code `0`:

1. **PostgreSQL 16 version**: `SHOW server_version;` starts with `16.`.
2. **Migrations `0000`–`0005`**: `drizzle.__drizzle_migrations` contains `6` rows; `workspace_role` enum includes `'editor'`.
3. **Repeat-safety**: Second run of `runMigrationsWithLock` succeeds with zero errors and keeps `6` migration rows.
4. **`subvault_app` effective privileges**:
   - Role flags: `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOBYPASSRLS`.
   - Table grants on `public.users`: `INSERT, SELECT` only (no `DELETE`, no table-level `UPDATE`).
   - Column `UPDATE` grants on `public.users`: excludes `id`, `platform_role`, `created_at`.
   - `SECURITY DEFINER` functions in `public`: `0`.
   - `EXECUTE` on `subvault_bootstrap_super_admin`, `subvault_admin_set_platform_role`, `subvault_change_platform_role`: `false` for both `subvault_app` and `PUBLIC`.
5. **All 5 security exploit regressions** (`phase5.migration_0004_security.integration.test.ts`):
   - Finding 1: `subvault_app` cannot escalate `platform_role` via SQL or `subvault_change_platform_role`.
   - Finding 2: `subvault_app` cannot `DELETE` from `users`; Super Admin deletion and concurrent demotion preserve the last active verified Super Admin invariant under `pg_advisory_xact_lock(7382910456129385)`.
   - Finding 3: Reassigning `users.organization_id` fails while incompatible workspace memberships remain.
   - Finding 4: `app.allow_global_audit` is restricted to `workspace_id IS NULL AND organization_id IS NULL`.
   - Finding 5: `reminder_mode = 'legacy_snapshot'` rejects non-empty `reminder_overrides` (`23514`) on both `subscriptions` and `assets`.
6. **Reminder `legacy_snapshot` & `inherit` behavior**:
   - Pre-`0004` records migrate to `legacy_snapshot` with exact `reminder_days` preserved.
   - New records default to `reminder_mode = 'inherit'` and `reminder_overrides = '{}'::jsonb`.
   - `Reset to Default` transitions `legacy_snapshot` to `inherit` with `{}` overrides cleanly.
7. **Full backend integration suite**: All `8` test files (`36/36` tests, including `phase1.schema.integration.test.ts` PostgreSQL 16 assertion) pass.

Optional manual `psql` inspection while running with `--keep` (single-quoted `sh -c` ensures all environment variables expand **inside** the container, never on the CasaOS host):

```bash
docker compose --env-file /dev/null -p subvault-pg16-validation -f docker-compose.pg16-validation.yml \
  run --rm validator-pg16 sh -c '
    set -eu
    PGPASSWORD="$DB_ADMIN_PASSWORD" psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_ADMIN_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 <<'"'"'SQL'"'"'
SHOW server_version;
SELECT grantee, table_name, privilege_type
  FROM information_schema.role_table_grants
  WHERE grantee = '\''subvault_app'\'' AND table_schema = '\''public'\'' AND table_name = '\''users'\''
  ORDER BY privilege_type;
SELECT p.proname,
       has_function_privilege('\''subvault_app'\'', p.oid, '\''EXECUTE'\'') AS app_exec,
       has_function_privilege('\''public'\'', p.oid, '\''EXECUTE'\'') AS pub_exec,
       p.prosecdef AS sec_definer
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = '\''public'\''
    AND p.proname IN (
      '\''subvault_bootstrap_super_admin'\'',
      '\''subvault_admin_set_platform_role'\'',
      '\''subvault_change_platform_role'\''
    )
  ORDER BY p.proname;
SQL
  '
```

---

## 4. Cleanup

If you used `./scripts/validate-pg16.sh` (without `--keep`), cleanup runs automatically on exit.

To manually destroy only the isolated `subvault-pg16-validation` container, internal network, and `subvault_pg16_validation_data` volume (and optionally remove the validation image):

```bash
PG16_VAL_ADMIN_PASSWORD=cleanup PG16_VAL_APP_PASSWORD=cleanup \
  docker compose --env-file /dev/null -p subvault-pg16-validation -f docker-compose.pg16-validation.yml \
  down -v --remove-orphans --rmi local
```

Confirm no validation artifacts remain and production volumes are untouched:

```bash
docker volume ls | grep subvault
```

Only your pre-existing volumes (e.g., `subvault_pg_data` and `subvault_minio_data` on CasaOS) should be listed; `subvault_pg16_validation_data` must be gone.
