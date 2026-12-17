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
STARTED_AT=""
START_EPOCH=0
LAST_DURATION_SECONDS=""
STEPS_TOTAL=4
CURRENT_STEP="fetching"
CURRENT_STEP_INDEX=1
PREVIOUS=""
TARGET=""
REQUESTED_BY=""
VERSION=""
read_last_duration() {
  python3 - "$STATUS" <<'PY'
import json, sys
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        data = json.load(fh)
    val = data.get("lastDurationSeconds")
    if isinstance(val, (int, float)) and not isinstance(val, bool) and val >= 0:
        print(int(round(val)))
except Exception:
    pass
PY
}
write_status() {
  STATUS_STARTED_AT="$STARTED_AT" \
  STATUS_STEP="$CURRENT_STEP" \
  STATUS_STEP_INDEX="$CURRENT_STEP_INDEX" \
  STATUS_STEPS_TOTAL="$STEPS_TOTAL" \
  STATUS_LAST_DURATION="$LAST_DURATION_SECONDS" \
  STATUS_REQUESTED_BY="$REQUESTED_BY" \
  STATUS_PREVIOUS_SHA="$PREVIOUS" \
  STATUS_TARGET_SHA="$TARGET" \
  STATUS_VERSION="$VERSION" \
  python3 - "$STATUS" "$1" "$2" "${3:-{}}" <<'PY'
import json, os, sys, datetime
path, state, message, extra = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
try:
    data = json.loads(extra)
    if not isinstance(data, dict):
        data = {}
except Exception:
    data = {}
now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
def env_or_none(name):
    val = os.environ.get(name, "")
    return val if val != "" else None
def env_int_or_none(name):
    val = os.environ.get(name, "")
    if val == "":
        return None
    try:
        return int(val)
    except ValueError:
        return None
if env_or_none("STATUS_REQUESTED_BY") is not None:
    data.setdefault("requestedBy", env_or_none("STATUS_REQUESTED_BY"))
if env_or_none("STATUS_PREVIOUS_SHA") is not None:
    data.setdefault("previousSha", env_or_none("STATUS_PREVIOUS_SHA"))
if env_or_none("STATUS_TARGET_SHA") is not None:
    data.setdefault("targetSha", env_or_none("STATUS_TARGET_SHA"))
if env_or_none("STATUS_VERSION") is not None:
    data.setdefault("version", env_or_none("STATUS_VERSION"))
started_at = env_or_none("STATUS_STARTED_AT") or now_iso
data.update({
    "state": state,
    "message": message,
    "startedAt": started_at,
    "finishedAt": now_iso if state in ("success", "failed", "rolled_back") else None,
    "updatedAt": now_iso,
    "step": data.get("step") or env_or_none("STATUS_STEP"),
    "stepIndex": data.get("stepIndex") if "stepIndex" in data else env_int_or_none("STATUS_STEP_INDEX"),
    "stepsTotal": data.get("stepsTotal") if "stepsTotal" in data else env_int_or_none("STATUS_STEPS_TOTAL"),
    "lastDurationSeconds": env_int_or_none("STATUS_LAST_DURATION"),
})
try:
    log_lines = open(path.replace("status.json", "update.log"), encoding="utf-8", errors="replace").read().splitlines()[-200:]
except OSError:
    log_lines = []
data["logTail"] = log_lines
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(data, fh, indent=2)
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
LAST_DURATION_SECONDS="$(read_last_duration)"
START_EPOCH="$(date +%s)"
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
CURRENT_STEP="fetching"
CURRENT_STEP_INDEX=1
cd "$REPO_DIR" || { write_status failed "repo directory missing"; exit 1; }
log "update requested by ${REQUESTED_BY:-unknown} for ${TARGET:-origin/$BRANCH}"
write_status running "fetching"
git fetch --prune origin >>"$LOG" 2>&1 || { write_status failed "git fetch failed"; exit 1; }
[ -n "$TARGET" ] || TARGET="$(git rev-parse "origin/$BRANCH")"
if ! git merge-base --is-ancestor "$TARGET" "origin/$BRANCH"; then
  log "refusing: $TARGET is not on origin/$BRANCH"
  write_status failed "requested commit is not on origin/$BRANCH"
  exit 1
fi
PREVIOUS="$(git rev-parse HEAD)"
log "previous HEAD $PREVIOUS, target $TARGET"
CURRENT_STEP="building"
CURRENT_STEP_INDEX=2
write_status running "building"
git reset --hard "$TARGET" >>"$LOG" 2>&1 || { write_status failed "git reset failed"; exit 1; }
export APP_GIT_SHA="$TARGET"
export APP_VERSION="${APP_VERSION:-$(date -u +%Y.%m.%d)-$(git rev-parse --short "$TARGET")}"
build_images() {
  timeout "$BUILD_TIMEOUT" docker compose --env-file .env build >>"$LOG" 2>&1
}
restart_stack() {
  timeout "$BUILD_TIMEOUT" docker compose --env-file .env up -d >>"$LOG" 2>&1
}
wait_healthy() {
  local deadline=$(( $(date +%s) + WEB_HEALTH_TIMEOUT ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if curl -fsS -m 5 "$HEALTH_URL" >/dev/null 2>&1; then return 0; fi
    sleep 3
  done
  return 1
}
if build_images; then
  CURRENT_STEP="restarting"
  CURRENT_STEP_INDEX=3
  write_status running "restarting"
  if restart_stack && wait_healthy; then
    VERSION="$(curl -fsS -m 5 "${HEALTH_URL%/ready}" 2>/dev/null | python3 -c 'import json,sys;print(json.load(sys.stdin).get("version",""))' 2>/dev/null || true)"
    DURATION=$(( $(date +%s) - START_EPOCH ))
    if [ "$DURATION" -lt 0 ]; then DURATION=0; fi
    LAST_DURATION_SECONDS="$DURATION"
    CURRENT_STEP="done"
    CURRENT_STEP_INDEX=4
    log "update ok: $TARGET version ${VERSION:-unknown} (${DURATION}s)"
    write_status success "updated to $TARGET"
    exit 0
  fi
fi
log "health gate failed for $TARGET; rolling back to $PREVIOUS"
CURRENT_STEP="restarting"
CURRENT_STEP_INDEX=3
write_status running "rolling back"
git reset --hard "$PREVIOUS" >>"$LOG" 2>&1
export APP_GIT_SHA="$PREVIOUS"
export APP_VERSION="${APP_VERSION:-$(date -u +%Y.%m.%d)-$(git rev-parse --short "$PREVIOUS")}"
if build_images && restart_stack && wait_healthy; then
  write_status rolled_back "update to $TARGET failed; back on $PREVIOUS"
  exit 1
fi
write_status failed "update and rollback both failed; check update.log"
exit 1
