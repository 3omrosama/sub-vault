#!/bin/sh
set -eu

CONF_FILE="/etc/nginx/conf.d/default.conf"
RAW_CIDRS="${TRUSTED_UPSTREAM_PROXY_CIDRS:-}"

# Keep default geo allowlist (127.0.0.1/32, ::1/128, 172.28.0.1/32) unless overridden.
if [ -z "$RAW_CIDRS" ]; then
  exit 0
fi

if [ ! -f "$CONF_FILE" ]; then
  echo "[SubVault Edge Nginx] ERROR: Missing $CONF_FILE" >&2
  exit 1
fi

SNIPPET_FILE="$(mktemp)"
TMP_CONF="$(mktemp)"
trap 'rm -f "$SNIPPET_FILE" "$TMP_CONF"' EXIT

RAW_CIDRS_TRIMMED="$(printf '%s' "$RAW_CIDRS" | tr -d '[:space:]')"
if [ -z "$RAW_CIDRS_TRIMMED" ]; then
  exit 0
fi

RAW_CIDRS_LOWER="$(printf '%s' "$RAW_CIDRS_TRIMMED" | tr '[:upper:]' '[:lower:]')"

{
  printf 'geo $subvault_trusted_upstream_proxy {\n'
  printf '    default 0;\n'
  if [ "$RAW_CIDRS_LOWER" != "none" ]; then
    OLD_IFS="$IFS"
    IFS=','
    for raw_token in $RAW_CIDRS; do
      token="$(printf '%s' "$raw_token" | tr -d '[:space:]')"
      [ -z "$token" ] && continue
      if ! printf '%s' "$token" | grep -Eq '^[0-9a-fA-F:.]+(/[0-9]{1,3})?$'; then
        echo "[SubVault Edge Nginx] ERROR: Invalid TRUSTED_UPSTREAM_PROXY_CIDRS entry: $token" >&2
        exit 1
      fi
      printf '    %s 1;\n' "$token"
    done
    IFS="$OLD_IFS"
  fi
  printf '}\n'
} > "$SNIPPET_FILE"

awk -v snippet="$SNIPPET_FILE" '
  BEGIN { in_geo = 0; replaced = 0 }
  /^geo \$subvault_trusted_upstream_proxy \{/ {
    while ((getline line < snippet) > 0) {
      print line
    }
    close(snippet)
    in_geo = 1
    replaced = 1
    next
  }
  in_geo && /^\}/ {
    in_geo = 0
    next
  }
  !in_geo { print }
  END {
    if (!replaced) {
      exit 2
    }
  }
' "$CONF_FILE" > "$TMP_CONF"

cat "$TMP_CONF" > "$CONF_FILE"
