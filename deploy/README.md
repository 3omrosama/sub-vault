# Deploying SubVault

Tested on Debian/Ubuntu. Prereqs: docker + compose plugin, git, and your user in the `docker` group.

## Install

    git clone https://github.com/3omrosama/sub-vault.git ~/SubVault
    cd ~/SubVault
    bash scripts/install.sh

`install.sh` copies `.env.docker.example` to `.env`, generates every file in `secrets/`,
sets their permissions for the container users, then builds and starts the stack.

## Configure

Edit `.env`, then run `docker compose --env-file .env up -d`. The keys are documented in
`.env.docker.example`. The ones you almost always change: PUBLIC_APP_URL, CORS_ORIGIN,
COOKIE_SECURE (`true` behind HTTPS, `false` on plain HTTP), WEB_PORT.

`APP_VERSION` and `APP_GIT_SHA` are written by the self-update script. Do not set them by hand.

## Self-update

    sudo cp deploy/systemd/subvault-update.service deploy/systemd/subvault-update.path /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable --now subvault-update.path

The API writes `.update/request.json` and the path unit runs `scripts/self-update.sh`.
The units assume user `omar` and the repo at `/home/omar/SubVault`. Change both if the new server differs.

## Secrets

`secrets/vault_kek` and the backup encryption key cannot be regenerated. Back them up.
Losing them means losing stored credentials and backups.
