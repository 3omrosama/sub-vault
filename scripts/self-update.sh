#!/usr/bin/env bash
set -uo pipefail
STATE_DIR="${UPDATE_STATE_DIR:-$HOME/SubVault/.update}"
REPO_DIR="${SUBVAULT_REPO_DIR:-$HOME/SubVault}"
BRANCH="${SUBVAULT_BRANCH:-main}"
HEALTH_URL="${SUBVAULT_HEALTH_URL:-http://127.0.0.1:1721/api/v1/health/ready}"
WEB_HEALTH_TIMEOUT="${SUBVAULT_HEALTH_TIMEOUT:-120}"
BUILD_TIMEOUT="${SUBVAULT_BUILD_TIMEOUT:-1500}"
COOLDOWN_SECONDS="${SUBVAULT_COOLDOWN_SECONDS:-300}"
REQUEST="$STATE_DIR/request.json"
STATUS="$STATE_DIR/status.json"
LOG="$STATE_DIR/update.log"
log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG"; }
write_status() {
  python3 - "$STATUS" "$1" "$2" "${3:-{\}}" <<'PY'
import json, sys, datetime
path, state, message, extra = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
try:
    data = json.loads(extra)
except Exception:
    data = {}
data.update({"state": state, "message": message, "updatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00","Z")})
try:
    log_lines = open(path.replace("status.json","update.log"), encoding="utf-8", errors="replace").read().splitlines()[-200:]
except OSError:
    log_lines = []
data["logTail"] = log_lines
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(data, fh, indent=2)
import os
os.chmod(tmp, 0o664)
os.replace(tmp, path)
PY
}
[ -d "$STATE_DIR" ] || { echo "state dir missing: $STATE_DIR" >&2; exit 1; }
exec 9>"$STATE_DIR/lock"
if ! flock -n 9; then log "another update is running; exiting"; exit 0; fi
if [ ! -f "$REQUEST" ]; then log "no request file"; exit 0; fi
TARGET="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("targetSha") or "")' "$REQUEST")"
REQUESTED_BY="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("requestedBy") or "")' "$REQUEST")"
REQUESTED_BY="${REQUESTED_BY//[^A-Za-z0-9._@-]/}"
rm -f "$REQUEST"
if [ -n "$(find "$STATE_DIR" -name 'last-run' -newermt "-${COOLDOWN_SECONDS} seconds" 2>/dev/null)" ]; then
  log "cooldown active; ignoring request"; exit 0
fi
touch "$STATE_DIR/last-run"
cd "$REPO_DIR" || { write_status failed "repo directory missing"; exit 1; }
log "update requested by ${REQUESTED_BY:-unknown} for ${TARGET:-origin/$BRANCH}"
write_status running "starting" "{\"requestedBy\": \"$REQUESTED_BY\"}"
git fetch --prune origin >>"$LOG" 2>&1 || { write_status failed "git fetch failed"; exit 1; }
[ -n "$TARGET" ] || TARGET="$(git rev-parse "origin/$BRANCH")"
if ! git merge-base --is-ancestor "$TARGET" "origin/$BRANCH"; then
  log "refusing: $TARGET is not on origin/$BRANCH"
  write_status failed "requested commit is not on origin/$BRANCH"
  exit 1
fi
PREVIOUS="$(git rev-parse HEAD)"
log "previous HEAD $PREVIOUS, target $TARGET"
write_status running "building" "{\"requestedBy\": \"$REQUESTED_BY\", \"previousSha\": \"$PREVIOUS\", \"targetSha\": \"$TARGET\"}"
git reset --hard "$TARGET" >>"$LOG" 2>&1 || { write_status failed "git reset failed"; exit 1; }
export APP_GIT_SHA="$TARGET"
export APP_VERSION="${APP_VERSION:-$(date -u +%Y.%m.%d)-$(git rev-parse --short "$TARGET")}"
rebuild_and_up() {
  timeout "$BUILD_TIMEOUT" docker compose --env-file .env build >>"$LOG" 2>&1 || return 1
  timeout "$BUILD_TIMEOUT" docker compose --env-file .env up -d >>"$LOG" 2>&1 || return 1
  return 0
}
wait_healthy() {
  local deadline=$(( $(date +%s) + WEB_HEALTH_TIMEOUT ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if curl -fsS -m 5 "$HEALTH_URL" >/dev/null 2>&1; then return 0; fi
    sleep 3
  done
  return 1
}
if rebuild_and_up && wait_healthy; then
  VERSION="$(curl -fsS -m 5 "${HEALTH_URL%/ready}" 2>/dev/null | python3 -c 'import json,sys;print(json.load(sys.stdin).get("version",""))' 2>/dev/null || true)"
  log "update ok: $TARGET version ${VERSION:-unknown}"
  write_status success "updated to $TARGET" "{\"requestedBy\": \"$REQUESTED_BY\", \"previousSha\": \"$PREVIOUS\", \"targetSha\": \"$TARGET\", \"version\": \"$VERSION\"}"
  exit 0
fi
log "health gate failed for $TARGET; rolling back to $PREVIOUS"
write_status running "rolling back" "{\"requestedBy\": \"$REQUESTED_BY\", \"previousSha\": \"$PREVIOUS\", \"targetSha\": \"$TARGET\"}"
git reset --hard "$PREVIOUS" >>"$LOG" 2>&1
export APP_GIT_SHA="$PREVIOUS"
export APP_VERSION="${APP_VERSION:-$(date -u +%Y.%m.%d)-$(git rev-parse --short "$PREVIOUS")}"
if rebuild_and_up && wait_healthy; then
  write_status rolled_back "update to $TARGET failed; back on $PREVIOUS" "{\"requestedBy\": \"$REQUESTED_BY\", \"previousSha\": \"$PREVIOUS\", \"targetSha\": \"$TARGET\"}"
  exit 1
fi
write_status failed "update and rollback both failed; check update.log" "{\"requestedBy\": \"$REQUESTED_BY\", \"previousSha\": \"$PREVIOUS\", \"targetSha\": \"$TARGET\"}"
exit 1
