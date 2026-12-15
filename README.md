# SubVault — Self-Hosted Subscription Operations Platform

SubVault is a self-hosted subscription, domain, server, and billing management platform backed by **PostgreSQL 16**, **MinIO** object storage, a **Node.js / Express** REST API (Drizzle ORM), a background maintenance worker, and a **React + Nginx** frontend.

## Production Deployment (CasaOS / Ubuntu Server)

Target access URL: **`http://192.168.2.251:1721`** (Nginx serves on container port `80` mapped to host `1721:80`).

> **Port Note:** Do not use port `1720` — Chromium blocks `1720` with `ERR_UNSAFE_PORT`.

### 1. First-Time Installation

```bash
cd ~/SubVault
chmod +x scripts/install.sh scripts/backup.sh scripts/restore.sh scripts/backup-crypto.mjs
./scripts/install.sh
```

`install.sh` automatically:
1. Generates cryptographically random Docker secret files in `./secrets/` (`db_admin_password`, `db_app_password`, `jwt_secret`, `cookie_secret`, `minio_root_user`, `minio_root_password`, and an independent `backup_encryption_key`).
2. Creates `.env` from `.env.docker.example` (`CORS_ORIGIN=http://192.168.2.251:1721`).
3. Validates `docker compose config`, builds the images, initializes PostgreSQL 16 + Drizzle migrations + least-privilege `subvault_app` role (with Row-Level Security), initializes MinIO bucket `subvault-invoices`, and starts the API, worker, and Nginx web frontend.

### 2. Verify Deployment

```bash
docker compose ps
docker compose logs -f subvault-migrate subvault-api subvault-worker subvault-web
curl -fsS http://192.168.2.251:1721/api/v1/health/ready
```

Open `http://192.168.2.251:1721` in your browser, create your account, and if legacy browser `localStorage` data is detected from an earlier session, click **Migrate to PostgreSQL** in the banner to import it into your workspace.

### 3. Encrypted Backups & Restore (AES-256-GCM)

Keep a copy of `./secrets/backup_encryption_key` offline in a password manager or separate storage device (independent of PostgreSQL and the backup files).

Create an encrypted backup (`PostgreSQL dump + MinIO attachments`):
```bash
./scripts/backup.sh
```

Restore from an encrypted backup:
```bash
./scripts/restore.sh backups/subvault-backup-YYYYMMDDTHHMMSSZ.tar.gz.enc
```

### 4. Upgrading

```bash
cd ~/SubVault
git pull
docker compose --env-file .env up -d --build
```
Migrations (`subvault-migrate`) run idempotently on every upgrade before `subvault-api` starts.

## Deployment environment (.env)

`docker-compose.yml` ships development defaults that point at `http://192.168.2.251:1720`. On a real server, create a `.env` file next to `docker-compose.yml` and never commit it:

PUBLIC_APP_URL=https://subvault.example.com
CORS_ORIGIN=https://subvault.example.com
COOKIE_SECURE=true
WEB_PORT=1720
EDGE_NET_SUBNET=172.30.0.0/24
TRUSTED_PROXY_CIDRS=loopback,172.30.0.0/24

- `PUBLIC_APP_URL` and `CORS_ORIGIN` must match the public URL exactly. If they do not, login fails with "Request origin is not permitted".
- `WEB_PORT` is the host port the web container publishes.
- `COOKIE_SECURE=true` requires HTTPS.
- `EDGE_NET_SUBNET` must not overlap an existing Docker network on the host.
- `TRUSTED_PROXY_CIDRS` lets the app trust `X-Forwarded-*` headers from the reverse proxy.
