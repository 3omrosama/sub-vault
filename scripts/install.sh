#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  echo "[SubVault] Error: Docker Engine and 'docker compose' plugin must be installed." >&2
  exit 1
fi

if [ -f ".env" ]; then
  set -a
  # shellcheck disable=SC1091
  source ".env"
  set +a
fi

SECRETS_DIR="${SUBVAULT_SECRETS_DIR:-./secrets}"
mkdir -p "$SECRETS_DIR" backups

generate_secret() {
  local target_file="$1"
  local byte_len="${2:-32}"
  if [ -s "$target_file" ]; then
    return 0
  fi
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$byte_len" | tr -d '\r\n' > "$target_file"
  elif command -v node >/dev/null 2>&1; then
    node -e "process.stdout.write(require('node:crypto').randomBytes(${byte_len}).toString('hex'))" > "$target_file"
  else
    head -c "$byte_len" /dev/urandom | od -An -tx1 | tr -d ' \r\n' > "$target_file"
  fi
  chmod 600 "$target_file"
}

echo "[SubVault] Initializing secrets in ${SECRETS_DIR}..."
generate_secret "${SECRETS_DIR}/db_admin_password" 24
generate_secret "${SECRETS_DIR}/db_app_password" 24
generate_secret "${SECRETS_DIR}/jwt_secret" 32
generate_secret "${SECRETS_DIR}/cookie_secret" 32
generate_secret "${SECRETS_DIR}/vault_kek" 32
generate_secret "${SECRETS_DIR}/backup_encryption_key" 32

if [ ! -s "${SECRETS_DIR}/minio_root_user" ]; then
  printf 'subvaultminio' > "${SECRETS_DIR}/minio_root_user"
  chmod 600 "${SECRETS_DIR}/minio_root_user"
fi
generate_secret "${SECRETS_DIR}/minio_root_password" 24

# Ensure container UIDs (postgres:16-alpine UID 70, node:22-alpine UID 1000) can read mounted Docker secrets
chmod 644 "${SECRETS_DIR}/db_admin_password" "${SECRETS_DIR}/db_app_password" \
  "${SECRETS_DIR}/jwt_secret" "${SECRETS_DIR}/cookie_secret" "${SECRETS_DIR}/vault_kek" \
  "${SECRETS_DIR}/minio_root_user" "${SECRETS_DIR}/minio_root_password"
chmod 600 "${SECRETS_DIR}/backup_encryption_key"

if [ ! -f ".env" ]; then
  cp .env.docker.example .env
  echo "[SubVault] Created .env from .env.docker.example"
fi

echo "[SubVault] Validating Docker Compose configuration..."
docker compose --env-file .env config >/dev/null

echo "[SubVault] Building and starting SubVault stack..."
docker compose --env-file .env up -d --build

echo "[SubVault] Deployment complete."
FRONTEND_URL="$(grep '^PUBLIC_APP_URL=' .env | tail -n 1 | cut -d= -f2- | tr -d '\r' || true)"
echo "  Frontend URL : ${FRONTEND_URL:-http://192.168.2.251:1721}"
echo "  Vault KEK    : ${SECRETS_DIR}/vault_kek (CRITICAL: back this up offline! Required to decrypt stored SMTP & vault secrets)"
echo "  Backup Key   : ${SECRETS_DIR}/backup_encryption_key (back this up offline outside the server!)"
