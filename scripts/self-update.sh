#!/usr/bin/env bash
set -uo pipefail
STATE_DIR="${UPDATE_STATE_DIR:-$HOME/SubVault/.update}"
REPO_DIR="${SUBVAULT_REPO_DIR:-$HOME/SubVault}"
BRANCH="${SUBVAULT_BRANCH:-main}"
HEALTH_URL="${SUBVAULT_HEALTH_URL:-http://127.0.0.1:1721/api/v1/health/ready}"
WEB_HEALTH_TIMEOUT="${SUBVAULT_HEALTH_TIMEOUT:-120}"
BUILD_TIMEOUT="${SUBVAULT_BUILD_TIMEOUT:-1500}"
COOLDOWN_SECONDS="${SUBVAULT_COOLDOWN_SECONDS:-300}"
HEARTBEAT_INTERVAL="${SUBVAULT_HEARTBEAT_INTERVAL:-45}"
REQUEST="$STATE_DIR/request.json"
STATUS="$STATE_DIR/status.json"
LOG="$STATE_DIR/update.log"
HEARTBEAT_STOP_FLAG="$STATE_DIR/heartbeat.stop"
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
HEARTBEAT_PID=""
stop_heartbeat() {
  : >"$HEARTBEAT_STOP_FLAG" 2>/dev/null || true
  if [ -n "$HEARTBEAT_PID" ]; then
    kill -TERM -- "-$HEARTBEAT_PID" 2>/dev/null || kill -TERM "$HEARTBEAT_PID" 2>/dev/null || true
    local i
    for i in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 -- "-$HEARTBEAT_PID" 2>/dev/null || break
      sleep 0.05
    done
    kill -KILL -- "-$HEARTBEAT_PID" 2>/dev/null || kill -KILL "$HEARTBEAT_PID" 2>/dev/null || true
    wait "$HEARTBEAT_PID" 2>/dev/null || true
    HEARTBEAT_PID=""
  fi
}
cleanup_on_exit() {
  stop_heartbeat
  rm -f "$HEARTBEAT_STOP_FLAG"
}
trap cleanup_on_exit EXIT INT TERM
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
read_cooldown_remaining() {
  python3 - "$STATE_DIR/last-run" "$COOLDOWN_SECONDS" <<'PY'
import math, os, sys, time
path, cooldown = sys.argv[1], int(sys.argv[2])
try:
    mtime = os.path.getmtime(path)
    rem = int(math.ceil(cooldown - (time.time() - mtime)))
    if rem > 0:
        print(rem)
except OSError:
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
stop_flag = os.environ.get("STATUS_HEARTBEAT_STOP_FLAG", "")
if stop_flag and os.path.exists(stop_flag):
    sys.exit(0)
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
    "finishedAt": now_iso if state in ("success", "failed", "rolled_back", "skipped") else None,
    "updatedAt": now_iso,
    "step": data.get("step") if "step" in data else env_or_none("STATUS_STEP"),
    "stepIndex": data.get("stepIndex") if "stepIndex" in data else env_int_or_none("STATUS_STEP_INDEX"),
    "stepsTotal": data.get("stepsTotal") if "stepsTotal" in data else env_int_or_none("STATUS_STEPS_TOTAL"),
    "lastDurationSeconds": env_int_or_none("STATUS_LAST_DURATION"),
})
try:
    log_lines = open(path.replace("status.json", "update.log"), encoding="utf-8", errors="replace").read().splitlines()[-200:]
except OSError:
    log_lines = []
data["logTail"] = log_lines
tmp = f"{path}.{os.getpid()}.tmp"
with open(tmp, "w", encoding="utf-8") as fh:
    json.dump(data, fh, indent=2)
os.chmod(tmp, 0o664)
if stop_flag and os.path.exists(stop_flag):
    try:
        os.unlink(tmp)
    except OSError:
        pass
    sys.exit(0)
os.replace(tmp, path)
PY
}
start_heartbeat() {
  local hb_msg="$1"
  stop_heartbeat
  rm -f "$HEARTBEAT_STOP_FLAG"
  export -f write_status
  STATUS="$STATUS" \
  HEARTBEAT_INTERVAL="$HEARTBEAT_INTERVAL" \
  HEARTBEAT_STOP_FLAG="$HEARTBEAT_STOP_FLAG" \
  STARTED_AT="$STARTED_AT" \
  CURRENT_STEP="$CURRENT_STEP" \
  CURRENT_STEP_INDEX="$CURRENT_STEP_INDEX" \
  STEPS_TOTAL="$STEPS_TOTAL" \
  LAST_DURATION_SECONDS="$LAST_DURATION_SECONDS" \
  REQUESTED_BY="$REQUESTED_BY" \
  PREVIOUS="$PREVIOUS" \
  TARGET="$TARGET" \
  VERSION="$VERSION" \
  HB_MSG="$hb_msg" \
  setsid bash -c '
    exec 9>&- 2>/dev/null || true
    while [ ! -f "$HEARTBEAT_STOP_FLAG" ]; do
      sleep "$HEARTBEAT_INTERVAL" &
      sleep_pid=$!
      wait "$sleep_pid" || break
      [ -f "$HEARTBEAT_STOP_FLAG" ] && exit 0
      STATUS_HEARTBEAT_STOP_FLAG="$HEARTBEAT_STOP_FLAG" write_status running "$HB_MSG"
    done
  ' </dev/null >/dev/null 2>&1 &
  HEARTBEAT_PID=$!
}
[ -d "$STATE_DIR" ] || { echo "state dir missing: $STATE_DIR" >&2; exit 1; }
exec 9>"$STATE_DIR/lock"
if ! flock -n 9; then log "another update is running; exiting"; exit 0; fi
if [ ! -f "$REQUEST" ]; then log "no request file"; exit 0; fi
TARGET="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("targetSha") or "")' "$REQUEST")"
REQUESTED_BY="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("requestedBy") or "")' "$REQUEST")"
REQUESTED_BY="${REQUESTED_BY//[^A-Za-z0-9._@-]/}"
LAST_DURATION_SECONDS="$(read_last_duration)"
COOLDOWN_REMAINING="$(read_cooldown_remaining)"
if [ -n "$COOLDOWN_REMAINING" ] && [ "$COOLDOWN_REMAINING" -gt 0 ]; then
  STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  CURRENT_STEP=""
  CURRENT_STEP_INDEX=""
  log "cooldown active (${COOLDOWN_REMAINING}s remaining); skipping request"
  write_status skipped "Update skipped because the cooldown is active (${COOLDOWN_REMAINING}s remaining)."
  rm -f "$REQUEST"
  exit 0
fi
touch "$STATE_DIR/last-run"
START_EPOCH="$(date +%s)"
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STEPS_TOTAL=4
CURRENT_STEP="fetching"
CURRENT_STEP_INDEX=1
log "update requested by ${REQUESTED_BY:-unknown} for ${TARGET:-origin/$BRANCH}"
write_status running "fetching"
rm -f "$REQUEST"
cd "$REPO_DIR" || { write_status failed "repo directory missing"; exit 1; }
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
start_heartbeat "building"
BUILD_OK=0
if build_images; then
  BUILD_OK=1
fi
stop_heartbeat
if [ "$BUILD_OK" -eq 1 ]; then
  CURRENT_STEP="restarting"
  CURRENT_STEP_INDEX=3
  write_status running "restarting"
  start_heartbeat "restarting"
  RESTART_OK=0
  if restart_stack && wait_healthy; then
    RESTART_OK=1
  fi
  stop_heartbeat
  if [ "$RESTART_OK" -eq 1 ]; then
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
STEPS_TOTAL=5
CURRENT_STEP="rolling_back"
CURRENT_STEP_INDEX=5
write_status running "rolling back"
git reset --hard "$PREVIOUS" >>"$LOG" 2>&1
export APP_GIT_SHA="$PREVIOUS"
export APP_VERSION="${APP_VERSION:-$(date -u +%Y.%m.%d)-$(git rev-parse --short "$PREVIOUS")}"
start_heartbeat "rolling back"
ROLLBACK_OK=0
if build_images && restart_stack && wait_healthy; then
  ROLLBACK_OK=1
fi
stop_heartbeat
if [ "$ROLLBACK_OK" -eq 1 ]; then
  write_status rolled_back "update to $TARGET failed; back on $PREVIOUS"
  exit 1
fi
write_status failed "update and rollback both failed; check update.log"
exit 1
