# Deploying SubVault

Prereqs: docker + compose plugin, git, and your user in the `docker` group.

## Install

    git clone https://github.com/3omrosama/sub-vault.git ~/SubVault
    cd ~/SubVault
    bash scripts/install.sh

`install.sh` copies `.env.docker.example` to `.env`, generates the files in `secrets/`,
fixes their permissions for the container users, then builds and starts the stack.

## Configure

Edit `.env` (PUBLIC_APP_URL, CORS_ORIGIN, COOKIE_SECURE, WEB_PORT), then run
`docker compose --env-file .env up -d`. APP_VERSION and APP_GIT_SHA are written by the
self-update script; do not set them by hand.

## Self-update

    sudo cp deploy/systemd/subvault-update.service deploy/systemd/subvault-update.path /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable --now subvault-update.path

Units assume user `omar` and the repo at `/home/omar/SubVault`. The API writes
`.update/request.json` and the path unit runs `scripts/self-update.sh`.

## Secrets

`secrets/vault_kek` and the backup encryption key cannot be regenerated. Back them up.
