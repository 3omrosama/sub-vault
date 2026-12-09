#!/usr/bin/env bash
set -euo pipefail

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
BACKUP_DIR="${ROOT_DIR}/backups"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
STAGE_DIR="$(mktemp -d)"

cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

if [ ! -s "$KEY_FILE" ]; then
  echo "[SubVault Backup] Missing backup encryption key at ${KEY_FILE}" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"

DB_NAME_VAL="${DB_NAME:-subvault}"
DB_ADMIN_VAL="${DB_ADMIN_USER:-postgres}"

echo "[SubVault Backup] Dumping PostgreSQL database (${DB_NAME_VAL})..."
docker compose --env-file .env exec -T postgres \
  pg_dump -U "$DB_ADMIN_VAL" -d "$DB_NAME_VAL" -Fc -f /tmp/subvault.dump
docker compose --env-file .env cp postgres:/tmp/subvault.dump "${STAGE_DIR}/postgres.dump"
docker compose --env-file .env exec -T postgres rm -f /tmp/subvault.dump

echo "[SubVault Backup] Archiving MinIO object storage volume..."
MINIO_VOLUME="$(docker compose --env-file .env ps -q minio)"
docker run --rm --volumes-from "$MINIO_VOLUME" -v "${STAGE_DIR}:/backup" alpine:3.20 \
  tar -czf /backup/minio-data.tar.gz -C /data .

(
  cd "$STAGE_DIR"
  sha256sum postgres.dump minio-data.tar.gz > SHA256SUMS
)

PLAIN_TAR="${STAGE_DIR}/subvault-backup-${STAMP}.tar.gz"
ENC_OUT="${BACKUP_DIR}/subvault-backup-${STAMP}.tar.gz.enc"

tar -czf "$PLAIN_TAR" -C "$STAGE_DIR" postgres.dump minio-data.tar.gz SHA256SUMS
if command -v node >/dev/null 2>&1; then
  node "${ROOT_DIR}/scripts/backup-crypto.mjs" encrypt \
    --in "$PLAIN_TAR" \
    --out "$ENC_OUT" \
    --key-file "$KEY_FILE"
else
  KEY_DIR_ABS="$(cd "$(dirname "$KEY_FILE")" && pwd)"
  KEY_BASENAME="$(basename "$KEY_FILE")"
  docker run --rm \
    -v "${ROOT_DIR}/scripts:/scripts:ro" \
    -v "${STAGE_DIR}:/stage" \
    -v "${BACKUP_DIR}:/backups" \
    -v "${KEY_DIR_ABS}:/keys:ro" \
    node:22-alpine \
    node /scripts/backup-crypto.mjs encrypt \
      --in "/stage/subvault-backup-${STAMP}.tar.gz" \
      --out "/backups/subvault-backup-${STAMP}.tar.gz.enc" \
      --key-file "/keys/${KEY_BASENAME}"
fi

sha256sum "$ENC_OUT" > "${ENC_OUT}.sha256"

echo "[SubVault Backup] Encrypted backup written: ${ENC_OUT}"
echo "[SubVault Backup] SHA-256 written: ${ENC_OUT}.sha256"
