#!/usr/bin/env bash
set -Eeuo pipefail

VERSION="v206"
release_dir="$(cd "$(dirname "$0")" && pwd)"
pms_root="/home/corali/apps/corali-pms"
booking_root="/home/corali/apps/corali-booking"
app_user="corali"
pms_url="https://pms.hotelcorali.gr"
booking_url="https://booking.hotelcorali.gr"
backup_dir=""
assume_yes=0
skip_db_backup=0
accept_uncertified=0

usage() {
  cat <<'EOF'
Hotel Corali v206 — automatic cPanel installer

Usage:
  bash INSTALL-CPANEL.sh [options]

Options:
  --pms-root PATH       Active PMS root (default /home/corali/apps/corali-pms)
  --booking-root PATH   Active booking root (default /home/corali/apps/corali-booking)
  --user USER           cPanel Unix user (default corali)
  --pms-url URL         PMS public origin
  --booking-url URL     Booking public origin
  --backup-dir PATH     Backup directory (default /home/USER/backups)
  --yes                 Non-interactive confirmation
  --skip-db-backup      Skip pg_dump only when an external DB backup already exists
  --accept-uncertified-providers  Install although the package's external providers were not certified in sandbox
  --help                Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pms-root) pms_root="${2:-}"; shift 2 ;;
    --booking-root) booking_root="${2:-}"; shift 2 ;;
    --user) app_user="${2:-}"; shift 2 ;;
    --pms-url) pms_url="${2:-}"; shift 2 ;;
    --booking-url) booking_url="${2:-}"; shift 2 ;;
    --backup-dir) backup_dir="${2:-}"; shift 2 ;;
    --yes) assume_yes=1; shift ;;
    --skip-db-backup) skip_db_backup=1; shift ;;
    --accept-uncertified-providers) accept_uncertified=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

fail() { echo "INSTALLATION STOPPED: $*" >&2; exit 1; }
require_absolute() { [[ "$2" == /* ]] || fail "$1 must be an absolute path"; }
require_absolute "PMS root" "$pms_root"
require_absolute "Booking root" "$booking_root"
if [[ -n "$backup_dir" ]]; then require_absolute "Backup directory" "$backup_dir"; fi
[[ "$pms_root" != "$booking_root" ]] || fail "PMS and booking roots must be different"
[[ -f "$release_dir/DEPLOY_VERSION.txt" ]] || fail "Run the installer from the extracted v206 directory"
[[ "$(tr -d '\r\n' < "$release_dir/DEPLOY_VERSION.txt")" == "$VERSION" ]] || fail "This installer requires $VERSION"
[[ "$release_dir" != "$pms_root" && "$release_dir" != "$booking_root" ]] || fail "Extract the release outside the active application directories"
[[ "$(id -u)" == 0 ]] || fail "Run as root"
# v206 full review: root runs this release's code, so the release must be root's own — extracted by root into a
# root-owned folder (e.g. /opt/corali-release/…), nothing in it writable by others, every file the QA-tested one.
[[ -z "$(find "$release_dir" -maxdepth 0 \( ! -user root -o -perm /022 \) -print)" ]] || fail "The release folder must be owned by root and not writable by others: extract it as root into e.g. /opt/corali-release"
bad_file="$(find "$release_dir" \( ! -user root -o -perm /022 \) -not -type l -print -quit)"
[[ -z "$bad_file" ]] || fail "Release file not owned by root or writable by others: $bad_file"

command -v node >/dev/null 2>&1 || fail "Node.js is not available"
command -v tar >/dev/null 2>&1 || fail "tar is not available"
id "$app_user" >/dev/null 2>&1 || fail "Unknown cPanel user: $app_user"
[[ -d "$pms_root" && -f "$pms_root/app.js" ]] || fail "Active PMS application not found: $pms_root"
[[ -d "$booking_root" && -f "$booking_root/app.js" ]] || fail "Active booking application not found: $booking_root"
[[ -s "$pms_root/runtime.env" ]] || fail "PMS runtime.env is missing or empty"
[[ -s "$booking_root/runtime.env" ]] || fail "Booking runtime.env is missing or empty"

env_value() {
  local key="$1" file="$2"
  awk -v wanted="$key" '
    { sub(/\r$/, "") }
    $0 ~ "^[[:space:]]*" wanted "=" {
      sub("^[[:space:]]*" wanted "=", "")
      print
      exit
    }
  ' "$file"
}

pms_key="$(env_value PMS_DOCUMENT_KEY "$pms_root/runtime.env")"
booking_key="$(env_value PMS_DOCUMENT_KEY "$booking_root/runtime.env")"
[[ -n "$pms_key" ]] || fail "PMS_DOCUMENT_KEY is missing from PMS runtime.env"
[[ -n "$booking_key" ]] || fail "PMS_DOCUMENT_KEY is missing from booking runtime.env"
[[ "$pms_key" == "$booking_key" ]] || fail "PMS and booking PMS_DOCUMENT_KEY values do not match"
unset pms_key booking_key

node_major="$(node -p 'Number(process.versions.node.split(".")[0])')"
(( node_major >= 22 )) || fail "Node.js 22 or newer is required"

echo
echo "Hotel Corali automatic cPanel installation — $VERSION"
echo "Release:       $release_dir"
echo "PMS root:      $pms_root"
echo "Booking root:  $booking_root"
echo "cPanel user:   $app_user"
echo "PMS URL:       $pms_url"
echo "Booking URL:   $booking_url"
echo "Backup path:   ${backup_dir:-/home/$app_user/backups}"
echo "DB backup:     $([[ "$skip_db_backup" == 1 ]] && echo 'external backup confirmed' || echo 'automatic pg_dump')"
echo

if [[ "$assume_yes" != 1 ]]; then
  [[ -t 0 ]] || fail "Use --yes for non-interactive installation"
  read -r -p "Type INSTALL to continue: " confirmation
  [[ "$confirmation" == "INSTALL" ]] || fail "Installation cancelled"
fi

bash "$release_dir/scripts/verify-package.sh" "$release_dir" package
node "$release_dir/scripts/post-install-check.mjs" "$release_dir" "$VERSION" --require-evidence --no-db --skip-acceptance >/dev/null \
  || fail "The release files are not exactly the ones the release QA tested (RELEASE-EVIDENCE.json)"

apps_dir="$(dirname "$pms_root")"
[[ "$(dirname "$booking_root")" == "$apps_dir" ]] || fail "Both application roots must have the same parent directory"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)-$$"
backup_dir="${backup_dir:-/home/$app_user/backups}"
mkdir -p "$backup_dir"
chmod 700 "$backup_dir"

# v206 full review: no other installation or rollback (of any version) may be running.
for other in "$apps_dir"/.corali-*-install.lock; do [[ -e "$other" ]] && fail "Another installation or rollback is running (or left its lock): $other"; done
lock_dir="$apps_dir/.corali-v206-install.lock"
mkdir "$lock_dir" 2>/dev/null || fail "Another installation is running or a stale lock exists: $lock_dir"
# Stages are prepared in a root-only folder, not in the user's applications folder (the user cannot swap them while
# root runs their scripts); root-owned rollback state (manifest, rollback script) is kept out of the user's home.
stage_root="${CORALI_STAGE_ROOT:-/var/lib/corali-stage}/$timestamp"
state_dir="${CORALI_ROLLBACK_STATE_DIR:-/var/lib/corali-rollback}"
mkdir -p -m 700 "$(dirname "$stage_root")" "$state_dir"
mkdir -m 700 "$stage_root"
pms_stage="$stage_root/corali-pms"
booking_stage="$stage_root/corali-booking"
pms_backup="$apps_dir/corali-pms-backup-$timestamp"
booking_backup="$apps_dir/corali-booking-backup-$timestamp"
database_backup="$backup_dir/corali-postgres-$timestamp.dump"
manifest="$state_dir/corali-deployment-$VERSION-$timestamp.manifest"
rollback_script="$state_dir/ROLLBACK-CPANEL-$VERSION.sh"

pms_old_moved=0
pms_new_active=0
booking_old_moved=0
booking_new_active=0
finished=0

cleanup_lock() { rmdir "$lock_dir" 2>/dev/null || true; rm -rf -- "$stage_root" 2>/dev/null || true; }
automatic_rollback() {
  local status=$?
  trap - ERR INT TERM HUP EXIT
  [[ "$status" != 0 || "$finished" == 1 ]] || status=1
  if [[ "$finished" != 1 ]]; then
    echo "Installation failed. Starting automatic application rollback..." >&2
    if [[ "$booking_new_active" == 1 && -d "$booking_root" ]]; then
      mv "$booking_root" "$booking_root.failed-$timestamp" || true
    fi
    if [[ "$booking_old_moved" == 1 && -d "$booking_backup" && ! -e "$booking_root" ]]; then
      mv "$booking_backup" "$booking_root" || true
      touch "$booking_root/tmp/restart.txt" 2>/dev/null || true
    fi
    if [[ "$pms_new_active" == 1 && -d "$pms_root" ]]; then
      mv "$pms_root" "$pms_root.failed-$timestamp" || true
    fi
    if [[ "$pms_old_moved" == 1 && -d "$pms_backup" && ! -e "$pms_root" ]]; then
      mv "$pms_backup" "$pms_root" || true
      touch "$pms_root/tmp/restart.txt" 2>/dev/null || true
    fi
  fi
  cleanup_lock
  exit "$status"
}
trap automatic_rollback ERR INT TERM HUP
# Any exit before the end (also a «fail» after the swap began) rolls the applications back.
trap automatic_rollback EXIT

[[ ! -e "$pms_stage" && ! -e "$booking_stage" ]] || fail "Staging directory already exists"
[[ ! -e "$pms_backup" && ! -e "$booking_backup" ]] || fail "Backup directory already exists"

echo "[1/9] Preparing isolated PMS and booking stages..."
mkdir -m 755 "$pms_stage" "$booking_stage"
cp -a "$release_dir/." "$pms_stage/"
cp -a "$release_dir/." "$booking_stage/"
install -m 600 "$pms_root/runtime.env" "$pms_stage/runtime.env"
install -m 600 "$booking_root/runtime.env" "$booking_stage/runtime.env"
node "$pms_stage/scripts/prepare-runtime-env.mjs" \
  "$pms_stage/runtime.env" "$booking_stage/runtime.env" "$pms_url" "$booking_url"

echo "[2/9] Verifying installed-file layout and protected settings..."
bash "$pms_stage/scripts/verify-package.sh" "$pms_stage" installed
bash "$booking_stage/scripts/verify-package.sh" "$booking_stage" installed

if [[ "$skip_db_backup" != 1 ]]; then
  echo "[3/9] Creating PostgreSQL backup..."
  node --env-file="$pms_stage/runtime.env" "$pms_stage/scripts/backup-postgres.mjs" "$database_backup"
else
  echo "[3/9] PostgreSQL backup skipped by explicit operator choice."
fi

echo "[4/9] Applying additive, idempotent database migrations..."
node --env-file="$pms_stage/runtime.env" "$pms_stage/scripts/init-postgres.mjs"
# v206: the installed files are the ones of the package that passed QA, every ON CONFLICT of the code is planned on
# this production database, every table exists. Any failure stops here (automatic rollback, nothing switched yet).
echo "      Post-install check..."
# v206: a package whose external providers were not certified in sandbox is NOT ACCEPTED; it installs only with the
# operator's explicit --accept-uncertified-providers (recorded with the release check).
accept_flag=()
[[ "${accept_uncertified:-0}" == 1 ]] && accept_flag=(--accept-uncertified-providers)
node --env-file="$pms_stage/runtime.env" "$pms_stage/scripts/post-install-check.mjs" "$pms_stage" "$VERSION" ${accept_flag[@]+"${accept_flag[@]}"}
node "$booking_stage/scripts/post-install-check.mjs" "$booking_stage" "$VERSION" --no-db ${accept_flag[@]+"${accept_flag[@]}"}

echo "[5/9] Running isolated runtime health tests..."
bash "$pms_stage/scripts/smoke-runtime.sh" "$pms_stage" "$VERSION"
bash "$booking_stage/scripts/smoke-runtime.sh" "$booking_stage" "$VERSION"

echo "[6/9] Applying secure ownership and permissions..."
bash "$pms_stage/scripts/fix-cpanel-permissions.sh" "$pms_stage" "$app_user"
bash "$booking_stage/scripts/fix-cpanel-permissions.sh" "$booking_stage" "$app_user"

echo "[7/9] Performing atomic application swap..."
# Rename only (never into or over an existing folder), verified after each step.
swap() { [[ -e "$1" && ! -e "$2" ]] || fail "cannot move $1 → $2"; mv -T -n -- "$1" "$2"; [[ -e "$2" && ! -e "$1" ]] || fail "move $1 → $2 did not complete"; }
swap "$pms_root" "$pms_backup"
pms_old_moved=1
swap "$pms_stage" "$pms_root"
pms_new_active=1
swap "$booking_root" "$booking_backup"
booking_old_moved=1
swap "$booking_stage" "$booking_root"
booking_new_active=1

echo "[8/9] Restarting Passenger applications..."
mkdir -p "$pms_root/tmp" "$booking_root/tmp"
touch "$pms_root/tmp/restart.txt" "$booking_root/tmp/restart.txt"
chown -R "$app_user:$(id -gn "$app_user")" "$pms_root/tmp" "$booking_root/tmp"

echo "[9/9] Verifying active directories..."
# With root's own copy of the verifier (the active folders now belong to the cPanel user).
bash "$release_dir/scripts/verify-package.sh" "$pms_root" installed
bash "$release_dir/scripts/verify-package.sh" "$booking_root" installed

cat >"$manifest" <<EOF
version=$VERSION
installed_at_utc=$timestamp
pms_root=$pms_root
booking_root=$booking_root
pms_backup=$pms_backup
booking_backup=$booking_backup
database_backup=$([[ "$skip_db_backup" == 1 ]] && echo external || echo "$database_backup")
app_user=$app_user
pms_url=$pms_url
booking_url=$booking_url
EOF
chmod 600 "$manifest"
install -m 700 "$release_dir/ROLLBACK-CPANEL.sh" "$rollback_script"

finished=1
trap - ERR INT TERM HUP
cleanup_lock

echo
echo "INSTALLATION COMPLETE — $VERSION"
echo "PMS backup:      $pms_backup"
echo "Booking backup:  $booking_backup"
echo "Deployment log:  $manifest"
[[ "$skip_db_backup" == 1 ]] || echo "Database backup: $database_backup"
echo
echo "Open these URLs in a browser (browser test avoids server-side ModSecurity curl blocks):"
echo "  $pms_url/api/health"
echo "  $booking_url/api/health"
echo "Both must report version $VERSION."
echo "Rollback command, only if required:"
echo "  export PATH=/opt/cpanel/ea-nodejs22/bin:\$PATH && bash $rollback_script $manifest"
