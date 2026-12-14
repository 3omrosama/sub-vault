#!/bin/sh
set -eu

CONF_FILE="${CONF_FILE:-/etc/nginx/conf.d/default.conf}"
NGINX_MAIN_CONF="${NGINX_MAIN_CONF:-/etc/nginx/nginx.conf}"
NGINX_BIN="${NGINX_BIN:-nginx}"
RAW_CIDRS="${TRUSTED_UPSTREAM_PROXY_CIDRS:-}"

# When unset/empty, keep default geo allowlist (127.0.0.1/32, ::1/128) unchanged.
RAW_CIDRS_TRIMMED="$(printf '%s' "$RAW_CIDRS" | tr -d '[:space:]')"
if [ -z "$RAW_CIDRS_TRIMMED" ]; then
  exit 0
fi

if [ ! -f "$CONF_FILE" ]; then
  echo "[SubVault Edge Nginx] ERROR: Missing $CONF_FILE" >&2
  exit 1
fi

CONF_DIR="$(dirname "$CONF_FILE")"
CONF_BASE="$(basename "$CONF_FILE")"
ORIG_MODE="$(stat -c '%a' "$CONF_FILE" 2>/dev/null || stat -f '%Lp' "$CONF_FILE" 2>/dev/null || printf '644')"
ORIG_OWNER="$(stat -c '%u:%g' "$CONF_FILE" 2>/dev/null || stat -f '%u:%g' "$CONF_FILE" 2>/dev/null || printf '')"

TMP_DIR=""
STAGED_TARGET=""
cleanup() {
  if [ -n "$STAGED_TARGET" ] && [ -e "$STAGED_TARGET" ]; then
    rm -f "$STAGED_TARGET"
  fi
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

TMP_DIR="$(mktemp -d)"
SNIPPET_FILE="$TMP_DIR/geo_snippet.conf"
TMP_CONF="$TMP_DIR/$CONF_BASE"
TMP_CONF_D="$TMP_DIR/conf.d"
TMP_MAIN_CONF="$TMP_DIR/nginx.conf"
mkdir -p "$TMP_CONF_D"

# Strict POSIX awk validation for IPv4/IPv6 CIDR entries (rejects malformed IPs, out-of-range prefixes, and /0)
VALIDATED_LINES="$(
  printf '%s' "$RAW_CIDRS" | awk '
    function is_valid_ipv4(ip,    parts, n, i, o) {
      n = split(ip, parts, ".")
      if (n != 4) return 0
      for (i = 1; i <= 4; i++) {
        if (parts[i] !~ /^(0|[1-9][0-9]*)$/) return 0
        if (length(parts[i]) > 3) return 0
        o = parts[i] + 0
        if (o < 0 || o > 255) return 0
      }
      return 1
    }
    function is_hex_group(g) {
      return (g ~ /^[0-9a-fA-F]+$/ && length(g) >= 1 && length(g) <= 4)
    }
    function count_v6_side(side, allow_v4_tail,    toks, n, i, total) {
      if (side == "") return 0
      n = split(side, toks, ":")
      total = 0
      for (i = 1; i <= n; i++) {
        if (toks[i] == "") return -1
        if (index(toks[i], ".") > 0) {
          if (!allow_v4_tail || i != n) return -1
          if (!is_valid_ipv4(toks[i])) return -1
          total += 2
        } else {
          if (!is_hex_group(toks[i])) return -1
          total += 1
        }
      }
      return total
    }
    function is_valid_ipv6(ip,    dc_idx, left, right, lc, rc) {
      if (ip ~ /:::/) return 0
      dc_idx = index(ip, "::")
      if (dc_idx > 0) {
        left = substr(ip, 1, dc_idx - 1)
        right = substr(ip, dc_idx + 2)
        if (index(right, "::") > 0) return 0
        lc = count_v6_side(left, 0)
        rc = count_v6_side(right, 1)
        if (lc < 0 || rc < 0) return 0
        if (lc + rc >= 8) return 0
        return 1
      }
      return (count_v6_side(ip, 1) == 8)
    }
    function validate_entry(token,    slash_idx, ip_part, prefix_part, max_bits, p) {
      slash_idx = index(token, "/")
      if (slash_idx == 0) {
        if (is_valid_ipv4(token) || is_valid_ipv6(token)) return 1
        return 0
      }
      ip_part = substr(token, 1, slash_idx - 1)
      prefix_part = substr(token, slash_idx + 1)
      if (ip_part == "" || prefix_part == "") return 0
      if (index(prefix_part, "/") > 0) return 0
      if (prefix_part !~ /^[1-9][0-9]*$/ || length(prefix_part) > 3) return 0

      if (is_valid_ipv4(ip_part)) {
        max_bits = 32
      } else if (is_valid_ipv6(ip_part)) {
        max_bits = 128
      } else {
        return 0
      }

      p = prefix_part + 0
      if (p < 1 || p > max_bits) return 0
      return 1
    }
    BEGIN { RS = "," }
    {
      token = $0
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", token)
      if (token == "") next
      if (tolower(token) == "none") {
        saw_none = 1
        next
      }
      if (!validate_entry(token)) {
        printf "[SubVault Edge Nginx] ERROR: Invalid TRUSTED_UPSTREAM_PROXY_CIDRS entry: \"%s\". Expected valid non-/0 IPv4/IPv6 CIDR or \"none\".\n", token > "/dev/stderr"
        exit 1
      }
      count++
      entries[count] = token
    }
    END {
      if (saw_none && count > 0) {
        print "[SubVault Edge Nginx] ERROR: TRUSTED_UPSTREAM_PROXY_CIDRS cannot combine \"none\" with CIDR entries." > "/dev/stderr"
        exit 1
      }
      if (!saw_none && count == 0) {
        print "[SubVault Edge Nginx] ERROR: TRUSTED_UPSTREAM_PROXY_CIDRS contains no valid CIDR entries." > "/dev/stderr"
        exit 1
      }
      for (i = 1; i <= count; i++) {
        print entries[i]
      }
    }
  '
)" || exit 1

{
  printf 'geo $subvault_trusted_upstream_proxy {\n'
  printf '    default 0;\n'
  if [ -n "$VALIDATED_LINES" ]; then
    printf '%s\n' "$VALIDATED_LINES" | while IFS= read -r cidr; do
      [ -n "$cidr" ] && printf '    %s 1;\n' "$cidr"
    done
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
      print "[SubVault Edge Nginx] ERROR: geo $subvault_trusted_upstream_proxy block not found in " FILENAME > "/dev/stderr"
      exit 2
    }
  }
' "$CONF_FILE" > "$TMP_CONF"

# Stage all conf.d files into $TMP_CONF_D with candidate $TMP_CONF replacing $CONF_BASE
for existing in "$CONF_DIR"/*.conf; do
  [ -e "$existing" ] || continue
  [ "$(basename "$existing")" = "$CONF_BASE" ] && continue
  cp -p "$existing" "$TMP_CONF_D/"
done
cp "$TMP_CONF" "$TMP_CONF_D/$CONF_BASE"

# Test the staged configuration with `nginx -t` BEFORE mutating $CONF_FILE
if [ -f "$NGINX_MAIN_CONF" ]; then
  awk -v conf_dir="$CONF_DIR" -v tmp_conf_d="$TMP_CONF_D" -v pid_file="$TMP_DIR/nginx.pid" '
    /^[[:space:]]*pid[[:space:]]+/ {
      printf "pid %s;\n", pid_file
      next
    }
    {
      gsub(conf_dir "/\\*\\.conf", tmp_conf_d "/*.conf")
      print
    }
  ' "$NGINX_MAIN_CONF" > "$TMP_MAIN_CONF"
else
  cat > "$TMP_MAIN_CONF" <<EOF
pid $TMP_DIR/nginx.pid;
events { worker_connections 64; }
http {
    client_body_temp_path $TMP_DIR/body;
    proxy_temp_path $TMP_DIR/proxy;
    fastcgi_temp_path $TMP_DIR/fastcgi;
    uwsgi_temp_path $TMP_DIR/uwsgi;
    scgi_temp_path $TMP_DIR/scgi;
    access_log off;
    error_log $TMP_DIR/error.log warn;
    include $TMP_CONF_D/*.conf;
}
EOF
fi

if ! "$NGINX_BIN" -t -c "$TMP_MAIN_CONF" >/dev/null 2>&1; then
  echo "[SubVault Edge Nginx] ERROR: Generated Nginx configuration failed 'nginx -t'; preserving original $CONF_FILE." >&2
  "$NGINX_BIN" -t -c "$TMP_MAIN_CONF" >&2 || true
  exit 1
fi

# Create the final temporary file in the same directory as $CONF_FILE (same filesystem,
# hidden non-*.conf filename), preserve original mode & ownership, then atomically rename via mv.
STAGED_TARGET="$(mktemp "$CONF_DIR/.${CONF_BASE}.tmp.XXXXXX")"
cat "$TMP_CONF" > "$STAGED_TARGET"
chmod "$ORIG_MODE" "$STAGED_TARGET"
if [ -n "$ORIG_OWNER" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    chown "$ORIG_OWNER" "$STAGED_TARGET"
  else
    chown "$ORIG_OWNER" "$STAGED_TARGET" 2>/dev/null || true
  fi
fi

if ! mv -f "$STAGED_TARGET" "$CONF_FILE"; then
  echo "[SubVault Edge Nginx] ERROR: Failed atomically replacing $CONF_FILE; original configuration preserved." >&2
  exit 1
fi
STAGED_TARGET=""
