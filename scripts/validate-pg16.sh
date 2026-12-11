#!/usr/bin/env bash
set -euo pipefail

# SubVault Isolated PostgreSQL 16 Validation Runner
#
# Runs an isolated postgres:16-alpine container + backend validation suite in a
# dedicated Compose project (subvault-pg16-validation) with a separate volume
# (subvault_pg16_validation_data), internal-only network, zero host ports, and
# ephemeral in-memory passwords. Never connects to or modifies production CasaOS
# volumes, databases, .env, or ./secrets.
#
# Usage:
#   ./scripts/validate-pg16.sh          # Run full validation and clean up automatically
#   ./scripts/validate-pg16.sh --keep   # Keep container/volume after run for manual inspection

# F1: Clear any inherited Compose variables that could override project name or file selection
unset COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PROFILES COMPOSE_ENV_FILES COMPOSE_PATH_SEPARATOR

# F2: Force BuildKit so docker/pg16-validation.Dockerfile.dockerignore is always honored
export DOCKER_BUILDKIT=1
export COMPOSE_DOCKER_CLI_BUILD=1

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
PROJECT_NAME="subvault-pg16-validation"
COMPOSE_FILE="${REPO_ROOT}/docker-compose.pg16-validation.yml"
DOCKERIGNORE_FILE="${REPO_ROOT}/docker/pg16-validation.Dockerfile.dockerignore"

# F1: Lock EVERY Docker Compose invocation to the validation project and disable implicit .env loading
COMPOSE_CMD=(docker compose --env-file /dev/null -p "${PROJECT_NAME}" -f "${COMPOSE_FILE}")

KEEP_ENV=0
for arg in "$@"; do
  case "$arg" in
    --keep)
      KEEP_ENV=1
      ;;
    -h|--help)
      sed -n '4,14p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

# Preflight checks (executed before any Docker action or cleanup trap)
if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker CLI not found. Run this script on an isolated staging/Docker host." >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "ERROR: 'docker compose' plugin is required." >&2
  exit 1
fi
if ! docker buildx version >/dev/null 2>&1; then
  echo "ABORT: 'docker buildx' (BuildKit) is required so ${DOCKERIGNORE_FILE} is enforced; refusing legacy builder fallback." >&2
  exit 1
fi
if [[ ! -f "${COMPOSE_FILE}" ]]; then
  echo "ERROR: Missing ${COMPOSE_FILE}" >&2
  exit 1
fi
if [[ ! -f "${DOCKERIGNORE_FILE}" ]]; then
  echo "ABORT: Missing required strict allowlist ${DOCKERIGNORE_FILE}." >&2
  exit 1
fi

# F2 + F4: Static isolation guards on Dockerfile-specific .dockerignore
if ! grep -Eq '^\*$' "${DOCKERIGNORE_FILE}"; then
  echo "ABORT: ${DOCKERIGNORE_FILE} must begin with a deny-all '*' rule." >&2
  exit 1
fi
if grep -Eq '^!(\.env|secrets|backups|.*/\.env|.*/secrets)' "${DOCKERIGNORE_FILE}"; then
  echo "ABORT: ${DOCKERIGNORE_FILE} must never allowlist .env, secrets, or backups." >&2
  exit 1
fi

# F4: Static isolation guards on docker-compose.pg16-validation.yml
if ! grep -Eq "^name:[[:space:]]*${PROJECT_NAME}[[:space:]]*$" "${COMPOSE_FILE}"; then
  echo "ABORT: ${COMPOSE_FILE} must declare 'name: ${PROJECT_NAME}'." >&2
  exit 1
fi
if ! grep -Eq '^[[:space:]]*image:[[:space:]]*postgres:16-alpine[[:space:]]*$' "${COMPOSE_FILE}"; then
  echo "ABORT: ${COMPOSE_FILE} must use image: postgres:16-alpine." >&2
  exit 1
fi
if ! grep -Eq '^[[:space:]]*internal:[[:space:]]*true[[:space:]]*$' "${COMPOSE_FILE}"; then
  echo "ABORT: ${COMPOSE_FILE} must use an internal-only Docker network." >&2
  exit 1
fi
if grep -Eq 'subvault_pg_data|subvault_minio_data|\./secrets|/run/secrets|docker-compose\.yml|internal_net|edge_net' "${COMPOSE_FILE}"; then
  echo "ABORT: ${COMPOSE_FILE} unexpectedly references production volumes, secrets, networks, or compose file." >&2
  exit 1
fi
if grep -Eq '^[[:space:]]*(ports|secrets|env_file):|^[[:space:]]*external:[[:space:]]*true|^name:[[:space:]]*subvault[[:space:]]*$' "${COMPOSE_FILE}"; then
  echo "ABORT: ${COMPOSE_FILE} contains forbidden ports, secrets, env_file, external resource, or production project name." >&2
  exit 1
fi

generate_ephemeral_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  else
    head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

export PG16_VAL_ADMIN_PASSWORD="$(generate_ephemeral_secret)"
export PG16_VAL_APP_PASSWORD="$(generate_ephemeral_secret)"

# F1 + F4: Verify the FULLY RESOLVED Docker Compose configuration BEFORE any cleanup or startup
RESOLVED_CONFIG="$("${COMPOSE_CMD[@]}" config)"
RESOLVED_SERVICES="$("${COMPOSE_CMD[@]}" config --services | sort | tr '\n' ' ' | sed 's/[[:space:]]*$//')"

if ! printf '%s\n' "${RESOLVED_CONFIG}" | grep -Eq "^name:[[:space:]]*${PROJECT_NAME}[[:space:]]*$"; then
  echo "ABORT: Resolved Compose project name is not '${PROJECT_NAME}'." >&2
  exit 1
fi
if [[ "${RESOLVED_SERVICES}" != "postgres-pg16-val validator-pg16" ]]; then
  echo "ABORT: Unexpected resolved services: '${RESOLVED_SERVICES}'." >&2
  exit 1
fi
if ! printf '%s\n' "${RESOLVED_CONFIG}" | grep -Eq '^[[:space:]]*image:[[:space:]]*postgres:16-alpine[[:space:]]*$'; then
  echo "ABORT: Resolved Compose config does not specify image: postgres:16-alpine." >&2
  exit 1
fi
if ! printf '%s\n' "${RESOLVED_CONFIG}" | grep -Eq 'subvault_pg16_validation_data'; then
  echo "ABORT: Resolved Compose config missing dedicated volume subvault_pg16_validation_data." >&2
  exit 1
fi
if ! printf '%s\n' "${RESOLVED_CONFIG}" | grep -Eq '^[[:space:]]*internal:[[:space:]]*true[[:space:]]*$'; then
  echo "ABORT: Resolved Compose config network is not internal: true." >&2
  exit 1
fi
if printf '%s\n' "${RESOLVED_CONFIG}" | grep -Eq 'subvault_pg_data|subvault_minio_data|/run/secrets|internal_net|edge_net|^[[:space:]]*published:|^[[:space:]]*secrets:|^[[:space:]]*env_file:|^[[:space:]]*external:[[:space:]]*true'; then
  echo "ABORT: Resolved Compose config failed isolation audit (production asset, secret, port, or external resource detected)." >&2
  exit 1
fi

cleanup() {
  local exit_code=$?
  if [[ "${KEEP_ENV}" -eq 0 ]]; then
    echo ""
    echo "==> Cleaning up isolated PostgreSQL 16 validation stack and volume (${PROJECT_NAME})..."
    "${COMPOSE_CMD[@]}" down -v --remove-orphans || true
    echo "==> Cleanup complete (production volumes and secrets untouched)."
  else
    echo ""
    echo "==> --keep enabled: leaving isolated stack running (${PROJECT_NAME})."
    echo "    To clean up later, run:"
    echo "    PG16_VAL_ADMIN_PASSWORD=cleanup PG16_VAL_APP_PASSWORD=cleanup docker compose --env-file /dev/null -p ${PROJECT_NAME} -f docker-compose.pg16-validation.yml down -v --remove-orphans"
  fi
  exit "${exit_code}"
}
# Registered ONLY after all static and resolved-config isolation checks succeed
trap cleanup EXIT

echo "========================================================================"
echo " SubVault — Isolated PostgreSQL 16 Validation Suite"
echo " Compose file : docker-compose.pg16-validation.yml"
echo " Project name : ${PROJECT_NAME} (locked via -p & --env-file /dev/null)"
echo " Volume       : subvault_pg16_validation_data (isolated)"
echo " Build context: strict allowlist (docker/pg16-validation.Dockerfile.dockerignore)"
echo " Credentials  : ephemeral in-memory random passwords"
echo "========================================================================"

echo ""
echo "==> [1/6] Ensuring clean isolated environment (${PROJECT_NAME})..."
"${COMPOSE_CMD[@]}" down -v --remove-orphans || true

echo ""
echo "==> [2/6] Building isolated validator image (node:22-alpine + postgresql16-client)..."
"${COMPOSE_CMD[@]}" build validator-pg16

echo ""
echo "==> [3/6] Starting isolated postgres:16-alpine container (no host ports)..."
"${COMPOSE_CMD[@]}" up -d --wait postgres-pg16-val

echo ""
echo "==> [4/6] Running TypeScript lint, build, migrations 0000–0005, repeat-safety, privilege audit, and reminder checks..."
"${COMPOSE_CMD[@]}" run --rm validator-pg16 sh -c '
  set -eu
  npm run lint
  npm run build
  npx tsx src/db/verifyPg16Validation.ts

  echo ""
  echo "--- Direct psql PostgreSQL 16 & subvault_app Privilege Snapshot ---"
  PGPASSWORD="$DB_ADMIN_PASSWORD" psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_ADMIN_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 <<'"'"'SQL'"'"'
SHOW server_version;
SELECT count(*) AS applied_migrations FROM drizzle.__drizzle_migrations;
SELECT grantee, table_name, privilege_type
  FROM information_schema.role_table_grants
  WHERE grantee = '\''subvault_app'\'' AND table_schema = '\''public'\'' AND table_name = '\''users'\''
  ORDER BY privilege_type;
SELECT column_name
  FROM information_schema.column_privileges
  WHERE grantee = '\''subvault_app'\'' AND table_schema = '\''public'\'' AND table_name = '\''users'\'' AND privilege_type = '\''UPDATE'\''
  ORDER BY column_name;
SELECT p.proname,
       has_function_privilege('\''subvault_app'\'', p.oid, '\''EXECUTE'\'') AS app_can_exec,
       has_function_privilege('\''public'\'', p.oid, '\''EXECUTE'\'') AS public_can_exec,
       p.prosecdef AS is_security_definer
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = '\''public'\''
    AND p.proname IN (
      '\''subvault_bootstrap_super_admin'\'',
      '\''subvault_admin_set_platform_role'\'',
      '\''subvault_change_platform_role'\''
    )
  ORDER BY p.proname;
SQL
'

echo ""
echo "==> [5/6] Running Phase 2 security exploit regression suite (all 5 findings + pre-0004 staging upgrade)..."
"${COMPOSE_CMD[@]}" run --rm validator-pg16 \
  npx vitest run src/tests/phase5.migration_0004_security.integration.test.ts

echo ""
echo "==> [6/6] Running full backend test suite (all Vitest test files discovered under backend/src/tests)..."
"${COMPOSE_CMD[@]}" run --rm validator-pg16 \
  npm run test -- --fileParallelism=false

echo ""
echo "========================================================================"
echo " SUCCESS: All PostgreSQL 16 migrations, security regressions, privilege"
echo " checks, reminder checks, and discovered backend Vitest suites passed."
echo "========================================================================"
