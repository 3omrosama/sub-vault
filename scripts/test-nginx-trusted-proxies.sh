#!/bin/sh
# End-to-end verification of docker/nginx/15-configure-trusted-proxies.sh against REAL Nginx.
# Designed to run inside official nginx:1.27-alpine (CI) or any Linux host with real nginx installed.
# Never uses a stub binary: exits non-zero if a real nginx executable is unavailable.
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
TARGET_SCRIPT="${TARGET_SCRIPT:-$REPO_ROOT/docker/nginx/15-configure-trusted-proxies.sh}"
SOURCE_CONF="${SOURCE_CONF:-$REPO_ROOT/docker/nginx/default.conf}"
NGINX_BIN="${NGINX_BIN:-$(command -v nginx 2>/dev/null || true)}"
if [ -z "$NGINX_BIN" ] && [ -x /usr/sbin/nginx ]; then
  NGINX_BIN="/usr/sbin/nginx"
fi

if [ -z "$NGINX_BIN" ] || [ ! -x "$NGINX_BIN" ]; then
  echo "[test-nginx-trusted-proxies] ERROR: Real nginx binary is required (none found)." >&2
  exit 1
fi

echo "[test-nginx-trusted-proxies] Using real Nginx: $("$NGINX_BIN" -v 2>&1)"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

CONF_DIR="$TMP_DIR/conf.d"
CONF_FILE="$CONF_DIR/default.conf"
MAIN_CONF="$TMP_DIR/nginx.conf"
ORIG_COPY="$TMP_DIR/original.default.conf"
mkdir -p "$CONF_DIR" "$TMP_DIR/body" "$TMP_DIR/proxy" "$TMP_DIR/fastcgi" "$TMP_DIR/uwsgi" "$TMP_DIR/scgi"

# Replace Docker DNS upstream with loopback so real `nginx -t` resolves without Docker DNS
sed 's/subvault-api:4000/127.0.0.1:4000/g' "$SOURCE_CONF" > "$ORIG_COPY"

cat > "$MAIN_CONF" <<EOF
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
    include $CONF_DIR/*.conf;
}
EOF

get_inode() {
  stat -c '%i' "$1" 2>/dev/null || stat -f '%i' "$1"
}

get_mode() {
  stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"
}

get_owner() {
  stat -c '%u:%g' "$1" 2>/dev/null || stat -f '%u:%g' "$1"
}

reset_conf() {
  rm -f "$CONF_DIR"/*.conf "$CONF_DIR"/.*.tmp.* 2>/dev/null || true
  cp "$ORIG_COPY" "$CONF_FILE"
  chmod "$1" "$CONF_FILE"
}

assert_eq() {
  if [ "$1" != "$2" ]; then
    echo "[test-nginx-trusted-proxies] FAIL ($3): expected '$2', got '$1'" >&2
    exit 1
  fi
}

assert_neq() {
  if [ "$1" = "$2" ]; then
    echo "[test-nginx-trusted-proxies] FAIL ($3): expected values to differ, both were '$1'" >&2
    exit 1
  fi
}

assert_no_stray_files() {
  stray="$(find "$CONF_DIR" -maxdepth 1 -mindepth 1 ! -name 'default.conf' ! -name 'broken.conf')"
  if [ -n "$stray" ]; then
    echo "[test-nginx-trusted-proxies] FAIL ($1): leftover temp files found: $stray" >&2
    exit 1
  fi
}

# 1. Empty TRUSTED_UPSTREAM_PROXY_CIDRS: leaves default.conf untouched and valid under real nginx -t
reset_conf 640
before_ino="$(get_inode "$CONF_FILE")"
before_owner="$(get_owner "$CONF_FILE")"
CONF_FILE="$CONF_FILE" NGINX_MAIN_CONF="$MAIN_CONF" NGINX_BIN="$NGINX_BIN" TRUSTED_UPSTREAM_PROXY_CIDRS="" \
  /bin/sh "$TARGET_SCRIPT"
cmp -s "$CONF_FILE" "$ORIG_COPY" || { echo "FAIL (empty): content changed" >&2; exit 1; }
assert_eq "$(get_inode "$CONF_FILE")" "$before_ino" "empty inode unchanged"
assert_eq "$(get_mode "$CONF_FILE")" "640" "empty mode preserved"
assert_eq "$(get_owner "$CONF_FILE")" "$before_owner" "empty owner preserved"
"$NGINX_BIN" -t -c "$MAIN_CONF" >/dev/null 2>&1
assert_no_stray_files "empty"
echo "  PASS: empty TRUSTED_UPSTREAM_PROXY_CIDRS"

# 2. Valid IPv4 CIDR: passes real nginx -t, atomically swaps inode via mv, preserves mode & owner
reset_conf 640
before_ino="$(get_inode "$CONF_FILE")"
before_owner="$(get_owner "$CONF_FILE")"
CONF_FILE="$CONF_FILE" NGINX_MAIN_CONF="$MAIN_CONF" NGINX_BIN="$NGINX_BIN" TRUSTED_UPSTREAM_PROXY_CIDRS="192.168.2.10/32" \
  /bin/sh "$TARGET_SCRIPT"
grep -Fq "192.168.2.10/32 1;" "$CONF_FILE" || { echo "FAIL (ipv4): missing CIDR" >&2; exit 1; }
assert_neq "$(get_inode "$CONF_FILE")" "$before_ino" "ipv4 atomic mv new inode"
assert_eq "$(get_mode "$CONF_FILE")" "640" "ipv4 mode preserved"
assert_eq "$(get_owner "$CONF_FILE")" "$before_owner" "ipv4 owner preserved"
"$NGINX_BIN" -t -c "$MAIN_CONF" >/dev/null 2>&1
assert_no_stray_files "ipv4"
echo "  PASS: valid IPv4 CIDR (atomic mv + real nginx -t)"

# 3. Valid IPv6 CIDRs: passes real nginx -t, atomically swaps inode via mv, preserves mode & owner
reset_conf 644
before_ino="$(get_inode "$CONF_FILE")"
before_owner="$(get_owner "$CONF_FILE")"
CONF_FILE="$CONF_FILE" NGINX_MAIN_CONF="$MAIN_CONF" NGINX_BIN="$NGINX_BIN" TRUSTED_UPSTREAM_PROXY_CIDRS="2001:db8::/64, ::1/128" \
  /bin/sh "$TARGET_SCRIPT"
grep -Fq "2001:db8::/64 1;" "$CONF_FILE" || { echo "FAIL (ipv6): missing 2001:db8::/64" >&2; exit 1; }
grep -Fq "::1/128 1;" "$CONF_FILE" || { echo "FAIL (ipv6): missing ::1/128" >&2; exit 1; }
assert_neq "$(get_inode "$CONF_FILE")" "$before_ino" "ipv6 atomic mv new inode"
assert_eq "$(get_mode "$CONF_FILE")" "644" "ipv6 mode preserved"
assert_eq "$(get_owner "$CONF_FILE")" "$before_owner" "ipv6 owner preserved"
"$NGINX_BIN" -t -c "$MAIN_CONF" >/dev/null 2>&1
assert_no_stray_files "ipv6"
echo "  PASS: valid IPv6 CIDRs (atomic mv + real nginx -t)"

# 4. Value "none": clears all allowlist entries (default 0 only), passes real nginx -t
before_ino="$(get_inode "$CONF_FILE")"
before_owner="$(get_owner "$CONF_FILE")"
CONF_FILE="$CONF_FILE" NGINX_MAIN_CONF="$MAIN_CONF" NGINX_BIN="$NGINX_BIN" TRUSTED_UPSTREAM_PROXY_CIDRS="none" \
  /bin/sh "$TARGET_SCRIPT"
grep -Fq "default 0;" "$CONF_FILE" || { echo "FAIL (none): missing default 0" >&2; exit 1; }
if grep -Fq "2001:db8::/64 1;" "$CONF_FILE" || grep -Fq "127.0.0.1/32 1;" "$CONF_FILE"; then
  echo "FAIL (none): allowlist entry remained after none" >&2
  exit 1
fi
assert_neq "$(get_inode "$CONF_FILE")" "$before_ino" "none atomic mv new inode"
assert_eq "$(get_mode "$CONF_FILE")" "644" "none mode preserved"
assert_eq "$(get_owner "$CONF_FILE")" "$before_owner" "none owner preserved"
"$NGINX_BIN" -t -c "$MAIN_CONF" >/dev/null 2>&1
assert_no_stray_files "none"
echo "  PASS: TRUSTED_UPSTREAM_PROXY_CIDRS=none (atomic mv + real nginx -t)"

# 5. Invalid CIDRs: fail non-zero and preserve original default.conf byte-for-byte & same inode
for bad in "999.1.2.3/24" "192.168.1.0/33" "0.0.0.0/0" "::/0" "::1/129" "192.168.01.1/32" "127.0.0.1/32;evil" "proxy.example.com" "none,192.168.2.10/32" ","; do
  reset_conf 640
  before_ino="$(get_inode "$CONF_FILE")"
  if CONF_FILE="$CONF_FILE" NGINX_MAIN_CONF="$MAIN_CONF" NGINX_BIN="$NGINX_BIN" TRUSTED_UPSTREAM_PROXY_CIDRS="$bad" \
    /bin/sh "$TARGET_SCRIPT" >/dev/null 2>&1; then
    echo "FAIL (invalid CIDR): expected failure for '$bad'" >&2
    exit 1
  fi
  cmp -s "$CONF_FILE" "$ORIG_COPY" || { echo "FAIL (invalid CIDR '$bad'): original config altered" >&2; exit 1; }
  assert_eq "$(get_inode "$CONF_FILE")" "$before_ino" "invalid CIDR '$bad' inode unchanged"
  assert_eq "$(get_mode "$CONF_FILE")" "640" "invalid CIDR '$bad' mode unchanged"
  assert_no_stray_files "invalid CIDR '$bad'"
done
echo "  PASS: invalid CIDRs rejected and original config preserved"

# 6. Real `nginx -t` failure (sibling invalid directive rejected by real nginx binary)
reset_conf 640
before_ino="$(get_inode "$CONF_FILE")"
before_owner="$(get_owner "$CONF_FILE")"
printf 'invalid_subvault_directive_for_nginx_t_test;\n' > "$CONF_DIR/broken.conf"
if CONF_FILE="$CONF_FILE" NGINX_MAIN_CONF="$MAIN_CONF" NGINX_BIN="$NGINX_BIN" TRUSTED_UPSTREAM_PROXY_CIDRS="192.168.2.10/32" \
  /bin/sh "$TARGET_SCRIPT" >/dev/null 2>&1; then
  echo "FAIL (real nginx -t failure): expected script to exit non-zero" >&2
  exit 1
fi
cmp -s "$CONF_FILE" "$ORIG_COPY" || { echo "FAIL (real nginx -t failure): original config altered" >&2; exit 1; }
assert_eq "$(get_inode "$CONF_FILE")" "$before_ino" "real nginx -t failure inode unchanged"
assert_eq "$(get_mode "$CONF_FILE")" "640" "real nginx -t failure mode unchanged"
assert_eq "$(get_owner "$CONF_FILE")" "$before_owner" "real nginx -t failure owner unchanged"
assert_no_stray_files "real nginx -t failure"
rm -f "$CONF_DIR/broken.conf"
"$NGINX_BIN" -t -c "$MAIN_CONF" >/dev/null 2>&1
echo "  PASS: real nginx -t failure preserves original config untouched"

echo "[test-nginx-trusted-proxies] ALL REAL NGINX CHECKS PASSED"
