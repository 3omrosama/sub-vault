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

## Version and update check

SubVault bakes two build-time arguments into the `subvault-api` container image:

- `APP_VERSION` (default `0.0.0-dev`): release version reported by `GET /api/v1/health` and the Settings UI.
- `APP_GIT_SHA` (default `unknown`): commit SHA compared against upstream GitHub. **`APP_GIT_SHA` must be the full 40-character commit SHA from `git rev-parse HEAD`**, not a short SHA.

### Configuration variables

- `GITHUB_TOKEN` or `GITHUB_TOKEN_FILE` (optional): GitHub personal access token (or mounted Docker secret file) for higher GitHub API rate limits. Public repository checks still work anonymously at GitHub's lower rate limit.
- `UPDATE_CHECK_REPO` (default `3omrosama/sub-vault`): upstream GitHub repository (`owner/repo`).
- `UPDATE_CHECK_BRANCH` (default `main`): target branch to compare against.
- `UPDATE_CHECK_TTL_SECONDS` (default `300`): in-memory cache TTL in seconds for successful (`status: 'ok'`) update checks. Failed checks are never cached.
- `UPDATE_CHECK_TIMEOUT_MS` (default `4000`): timeout in milliseconds for GitHub API requests.
- `UPDATE_RUNNER_DIR` (default `/var/lib/subvault-update`): Shared directory where the API writes `request.json` and reads `status.json` produced by the host-side update runner.
- `UPDATE_RUNNER_POLL_MS` (default `3000`): Interval in milliseconds between status polls while a host-side update is running.
- `UPDATE_RUNNER_STALE_MINUTES` (default `30`): Minutes after which a `running` state in `status.json` with no newer `updatedAt` timestamp is treated as stale and reported as `idle`.

### Endpoints

- `GET /api/v1/system/update` — requires an authenticated user session (`401` without one). Compares the running `APP_GIT_SHA` against GitHub and reports available upstream commits in **Settings → System Updates**.
- `POST /api/v1/system/update/apply` and `GET /api/v1/system/update/apply` — triggers a host-side update by writing `request.json` into `UPDATE_RUNNER_DIR` and polls `status.json` for progress. Both endpoints require a **super administrator whose account is email-verified**; an unverified super administrator receives a `403` response.

> **Security note:** The API never touches a Docker socket, runs privileged containers, or executes shell commands; it only reads and writes JSON handoff files in `UPDATE_RUNNER_DIR` for the external host-side runner.

### Publishing a new version on the server

```bash
APP_VERSION=1.0.1 APP_GIT_SHA=$(git rev-parse HEAD) docker compose build subvault-api
docker compose up -d subvault-api
```

