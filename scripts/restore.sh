#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <path-to-backup.tar.gz.enc>" >&2
  exit 1
fi

ARCHIVE_PATH="$1"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [ -f ".env" ]; then
  set -a
  # shellcheck disable=SC1091
  source ".env"
  set +a
fi

SECRETS_DIR="${SUBVAULT_SECRETS_DIR:-./secrets}"
KEY_FILE="${SECRETS_DIR}/backup_encryption_key"
STAGE_DIR="$(mktemp -d)"

cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

if [ ! -f "$ARCHIVE_PATH" ]; then
  echo "[SubVault Restore] Backup file not found: ${ARCHIVE_PATH}" >&2
  exit 1
fi
if [ ! -s "$KEY_FILE" ]; then
  echo "[SubVault Restore] Missing decryption key: ${KEY_FILE}" >&2
  exit 1
fi

if [ -f "${ARCHIVE_PATH}.sha256" ]; then
  echo "[SubVault Restore] Verifying archive SHA-256 checksum..."
  sha256sum -c "${ARCHIVE_PATH}.sha256"
fi

PLAIN_TAR="${STAGE_DIR}/restore.tar.gz"
echo "[SubVault Restore] Decrypting AES-256-GCM backup..."
if command -v node >/dev/null 2>&1; then
  node "${ROOT_DIR}/scripts/backup-crypto.mjs" decrypt \
    --in "$ARCHIVE_PATH" \
    --out "$PLAIN_TAR" \
    --key-file "$KEY_FILE"
else
  ARCHIVE_DIR_ABS="$(cd "$(dirname "$ARCHIVE_PATH")" && pwd)"
  ARCHIVE_BASENAME="$(basename "$ARCHIVE_PATH")"
  KEY_DIR_ABS="$(cd "$(dirname "$KEY_FILE")" && pwd)"
  KEY_BASENAME="$(basename "$KEY_FILE")"
  docker run --rm \
    -v "${ROOT_DIR}/scripts:/scripts:ro" \
    -v "${ARCHIVE_DIR_ABS}:/archive:ro" \
    -v "${STAGE_DIR}:/stage" \
    -v "${KEY_DIR_ABS}:/keys:ro" \
    node:22-alpine \
    node /scripts/backup-crypto.mjs decrypt \
      --in "/archive/${ARCHIVE_BASENAME}" \
      --out "/stage/restore.tar.gz" \
      --key-file "/keys/${KEY_BASENAME}"
fi

tar -xzf "$PLAIN_TAR" -C "$STAGE_DIR"
(
  cd "$STAGE_DIR"
  sha256sum -c SHA256SUMS
)

DB_NAME_VAL="${DB_NAME:-subvault}"
DB_ADMIN_VAL="${DB_ADMIN_USER:-postgres}"

echo "[SubVault Restore] Stopping API and worker cleanly during restore..."
docker compose --env-file .env stop subvault-web subvault-api subvault-worker

echo "[SubVault Restore] Restoring PostgreSQL database..."
docker compose --env-file .env cp "${STAGE_DIR}/postgres.dump" postgres:/tmp/restore.dump
docker compose --env-file .env exec -T postgres \
  psql -U "$DB_ADMIN_VAL" -d postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB_NAME_VAL}' AND pid <> pg_backend_pid();"
docker compose --env-file .env exec -T postgres \
  pg_restore -U "$DB_ADMIN_VAL" -d "$DB_NAME_VAL" --clean --if-exists --no-owner /tmp/restore.dump
docker compose --env-file .env exec -T postgres rm -f /tmp/restore.dump

echo "[SubVault Restore] Restoring MinIO object storage volume..."
docker compose --env-file .env stop minio
MINIO_VOLUME="$(docker compose --env-file .env ps -aq minio)"
docker run --rm --volumes-from "$MINIO_VOLUME" -v "${STAGE_DIR}:/backup" alpine:3.20 \
  sh -c "find /data -mindepth 1 -delete && tar -xzf /backup/minio-data.tar.gz -C /data"

echo "[SubVault Restore] Running migrations and starting services..."
docker compose --env-file .env up -d minio
docker compose --env-file .env run --rm subvault-migrate
docker compose --env-file .env up -d subvault-api subvault-worker subvault-web

echo "[SubVault Restore] Restore completed cleanly."
