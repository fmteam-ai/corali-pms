#!/usr/bin/env bash
# Hotel Corali PMS — FIRST installation of a separate TEST environment (Corali TV 1.21 pilot) into EMPTY roots.
# This is NOT the production installer: INSTALL-CPANEL.sh (production upgrades, unchanged) still requires existing
# application roots. This script:
#   • only installs into new / empty roots whose path contains «test», never inside (or containing) the production
#     application or backup directories, never into public_html;
#   • takes the TEST database URL only from the environment (CORALI_TEST_DATABASE_URL, never printed), refuses the
#     production database / database user / origins / owner id, and refuses a non-empty database that is not marked
#     as a Corali TEST environment;
#   • writes fresh secrets and NO integration keys (no payments, e-mail, WhatsApp, OTA, myDATA, AI, plugs);
#   • creates no cron job, touches no production file or process, and proves it (production files' checksums
#     before / after).
#
#   CORALI_TEST_DATABASE_URL='postgresql://corali_pmstest:…@localhost:5432/corali_pmstest' \
#   bash INSTALL-TEST-ENV.sh --test-root /home/corali/apps-test \
#     --pms-url https://pms-test.hotelcorali.gr --booking-url https://booking-test.hotelcorali.gr
set -euo pipefail

VERSION="v207"
app_user="corali"
test_root=""
pms_url=""
booking_url=""
owner_id="hotel-corali-test"
backup_dir=""
prod_apps=""
prod_backups=""
assume_yes=0
database_ssl="false"

usage() {
  cat <<'EOF'
Hotel Corali v207 — first installation of a separate TEST environment (empty roots)

Required:
  --test-root PATH        Parent of the two TEST roots (created: PATH/corali-pms, PATH/corali-booking); must contain «test»
  --pms-url URL           TEST PMS origin (https, host contains «test»)
  --booking-url URL       TEST booking origin (https, host contains «test»)
  CORALI_TEST_DATABASE_URL (environment)  TEST database URL; database name must contain «test»
Optional:
  --user USER             cPanel Unix user (default corali)
  --owner-id ID           Test owner id (default hotel-corali-test; must contain «test»)
  --backup-dir PATH       Test backups (default /home/USER/backups-test)
  --database-ssl true|false   (default false, as for a local cPanel PostgreSQL)
  --production-apps PATH  Production application parent (default /home/USER/apps) — protected, only read
  --production-backups PATH   Production backups (default /home/USER/backups) — protected, never written
  --yes                   Non-interactive (otherwise type INSTALL TEST)
EOF
}
fail() { echo "ERROR: $*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --test-root) test_root="${2:-}"; shift 2 ;;
    --pms-url) pms_url="${2:-}"; shift 2 ;;
    --booking-url) booking_url="${2:-}"; shift 2 ;;
    --user) app_user="${2:-}"; shift 2 ;;
    --owner-id) owner_id="${2:-}"; shift 2 ;;
    --backup-dir) backup_dir="${2:-}"; shift 2 ;;
    --database-ssl) database_ssl="${2:-}"; shift 2 ;;
    --production-apps) prod_apps="${2:-}"; shift 2 ;;
    --production-backups) prod_backups="${2:-}"; shift 2 ;;
    --yes) assume_yes=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) usage; fail "Unknown option: $1" ;;
  esac
done

release_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ -f "$release_dir/DEPLOY_VERSION.txt" && "$(tr -d '\r\n' < "$release_dir/DEPLOY_VERSION.txt")" == "$VERSION" ]] || fail "Run from the extracted $VERSION release"
[[ -n "$test_root" && -n "$pms_url" && -n "$booking_url" ]] || { usage; fail "--test-root, --pms-url and --booking-url are required"; }
[[ "$database_ssl" == true || "$database_ssl" == false ]] || fail "--database-ssl must be true or false"
command -v node >/dev/null 2>&1 || fail "Node.js is not available"
(( $(node -p 'Number(process.versions.node.split(".")[0])') >= 22 )) || fail "Node.js 22 or newer is required"
id "$app_user" >/dev/null 2>&1 || fail "Unknown cPanel user: $app_user"
home_dir="$(getent passwd "$app_user" | cut -d: -f6)"
prod_apps="${prod_apps:-$home_dir/apps}"
prod_backups="${prod_backups:-$home_dir/backups}"
backup_dir="${backup_dir:-$home_dir/backups-test}"

# ── Path safety: canonical absolute paths; TEST paths contain «test»; never inside / around production ─────────
canon() { local p="$1"; [[ "$p" == /* ]] || fail "Path must be absolute: $p"; realpath -m -- "$p"; }
test_root="$(canon "$test_root")"; backup_dir="$(canon "$backup_dir")"
prod_apps="$(canon "$prod_apps")"; prod_backups="$(canon "$prod_backups")"
pms_root="$test_root/corali-pms"; booking_root="$test_root/corali-booking"
[[ "$(basename "$test_root")" == *test* ]] || fail "The test root's name must contain «test»: $test_root"
[[ "$(basename "$backup_dir")" == *test* ]] || fail "The test backup directory's name must contain «test»: $backup_dir"
inside() { [[ "$1" == "$2" || "$1" == "$2"/* ]]; }
for p in "$test_root" "$backup_dir"; do
  for q in "$prod_apps" "$prod_backups" "$home_dir/public_html"; do
    inside "$p" "$q" && fail "$p is inside the protected production path $q"
    inside "$q" "$p" && fail "$p contains the protected production path $q"
  done
done
inside "$release_dir" "$prod_apps" && fail "Extract the release outside the production application directory"
for r in "$pms_root" "$booking_root"; do
  if [[ -e "$r" ]]; then
    [[ -d "$r" && -z "$(ls -A "$r")" ]] || fail "Test root exists and is not empty: $r (this script only makes first installations)"
  fi
done

prod_pms_env="$prod_apps/corali-pms/runtime.env"
prod_booking_env="$prod_apps/corali-booking/runtime.env"
check() { node "$release_dir/scripts/test-env-check.mjs" "$@"; }

echo
echo "Hotel Corali — SEPARATE TEST environment, first installation ($VERSION)"
echo "Release:          $release_dir"
echo "TEST PMS root:    $pms_root"
echo "TEST booking:     $booking_root"
echo "TEST PMS URL:     $pms_url"
echo "TEST booking URL: $booking_url"
echo "TEST owner id:    $owner_id"
echo "TEST backups:     $backup_dir"
echo "Protected (read only): $prod_apps · $prod_backups · $home_dir/public_html"
echo
check preflight CORALI_TEST_DATABASE_URL "$prod_pms_env" "$prod_booking_env" "$pms_url" "$booking_url" "$owner_id"

if [[ "$assume_yes" != 1 ]]; then
  [[ -t 0 ]] || fail "Use --yes for non-interactive installation"
  read -r -p "Type INSTALL TEST to continue: " confirmation
  [[ "$confirmation" == "INSTALL TEST" ]] || fail "Installation cancelled"
fi

# Production fingerprint before (checksums of the production runtime files and roots' listing; nothing is opened for writing).
prod_fingerprint() {
  { for f in "$prod_pms_env" "$prod_booking_env"; do [[ -f "$f" ]] && sha256sum "$f"; done
    for d in "$prod_apps/corali-pms" "$prod_apps/corali-booking" "$prod_backups"; do [[ -d "$d" ]] && (cd "$d" && ls -la --time-style=+%s . | sha256sum | sed "s|-|$d|"); done
    (crontab -l -u "$app_user" 2>/dev/null || true) | sha256sum | sed 's|-|crontab|'; } 2>/dev/null
}
before="$(prod_fingerprint)"

bash "$release_dir/scripts/verify-package.sh" "$release_dir" package
mkdir -p "$test_root" "$backup_dir"; chmod 700 "$backup_dir"
lock_dir="$test_root/.corali-test-install.lock"
mkdir "$lock_dir" 2>/dev/null || fail "Another test installation is running or a stale lock exists: $lock_dir"
timestamp="$(date -u +%Y%m%dT%H%M%SZ)-$$"
pms_stage="$test_root/.corali-pms-stage-$timestamp"; booking_stage="$test_root/.corali-booking-stage-$timestamp"
done_ok=0
cleanup() {
  local s=$?
  if [[ "$done_ok" != 1 ]]; then
    echo "Test installation failed — removing its own staging directories (production untouched)." >&2
    rm -rf -- "$pms_stage" "$booking_stage"
  fi
  rmdir "$lock_dir" 2>/dev/null || true
  exit "$s"
}
trap cleanup EXIT

echo "[1/8] Staging the release into the test parent..."
mkdir -p "$pms_stage" "$booking_stage"
cp -a "$release_dir/." "$pms_stage/"; cp -a "$release_dir/." "$booking_stage/"

echo "[2/8] Writing fresh TEST runtime.env (no integration keys, secrets generated here)..."
rnd() { node -e "process.stdout.write(require('crypto').randomBytes(48).toString('base64url'))"; }
doc_key="$(rnd)"
for stage in "$pms_stage" "$booking_stage"; do
  umask 077
  {
    echo "# Corali TEST environment ($VERSION, Corali TV 1.21 pilot) — NOT production. Generated $(date -u +%FT%TZ)."
    echo "NODE_ENV=production"
    printf 'DATABASE_URL=%s\n' "$CORALI_TEST_DATABASE_URL"
    echo "DATABASE_SSL=$database_ssl"
    echo "SESSION_SECRET=$(rnd)"
    echo "PMS_DOCUMENT_KEY=$doc_key"
    echo "CRON_SECRET=$(rnd)"
    echo "PMS_OWNER_ID=$owner_id"
  } > "$stage/runtime.env"
  chmod 600 "$stage/runtime.env"
done
unset doc_key
node "$pms_stage/scripts/prepare-runtime-env.mjs" "$pms_stage/runtime.env" "$booking_stage/runtime.env" "$pms_url" "$booking_url"
check envfile "$pms_stage/runtime.env" "$prod_pms_env" "$prod_booking_env"
check envfile "$booking_stage/runtime.env" "$prod_pms_env" "$prod_booking_env"

echo "[3/8] Verifying installed-file layout..."
bash "$pms_stage/scripts/verify-package.sh" "$pms_stage" installed
bash "$booking_stage/scripts/verify-package.sh" "$booking_stage" installed

echo "[4/8] Validating the TEST database (empty, or an existing Corali TEST environment of $owner_id)..."
node --env-file="$pms_stage/runtime.env" "$pms_stage/scripts/test-env-check.mjs" database
node --env-file="$pms_stage/runtime.env" "$pms_stage/scripts/backup-postgres.mjs" "$backup_dir/corali-test-postgres-$timestamp.dump"

echo "[5/8] Creating the schema in the TEST database and marking it as a TEST environment..."
node --env-file="$pms_stage/runtime.env" "$pms_stage/scripts/init-postgres.mjs"
node --env-file="$pms_stage/runtime.env" "$pms_stage/scripts/test-env-check.mjs" mark
# The sandbox provider checks of the release are NOT RUN: accepted here only because this environment has no providers.
node --env-file="$pms_stage/runtime.env" "$pms_stage/scripts/post-install-check.mjs" "$pms_stage" "$VERSION" --accept-uncertified-providers
node "$booking_stage/scripts/post-install-check.mjs" "$booking_stage" "$VERSION" --no-db --accept-uncertified-providers

echo "[6/8] Runtime health tests (loopback only)..."
bash "$pms_stage/scripts/smoke-runtime.sh" "$pms_stage" "$VERSION"
bash "$booking_stage/scripts/smoke-runtime.sh" "$booking_stage" "$VERSION"

echo "[7/8] Activating the TEST roots..."
if [[ "$(id -u)" == 0 ]]; then
  bash "$pms_stage/scripts/fix-cpanel-permissions.sh" "$pms_stage" "$app_user"
  bash "$booking_stage/scripts/fix-cpanel-permissions.sh" "$booking_stage" "$app_user"
fi
rmdir "$pms_root" 2>/dev/null || true; rmdir "$booking_root" 2>/dev/null || true
[[ ! -e "$pms_root" && ! -e "$booking_root" ]] || fail "A test root appeared during the installation"
mv "$pms_stage" "$pms_root"; mv "$booking_stage" "$booking_root"
mkdir -p "$pms_root/tmp" "$booking_root/tmp"; touch "$pms_root/tmp/restart.txt" "$booking_root/tmp/restart.txt"
bash "$pms_root/scripts/verify-package.sh" "$pms_root" installed
bash "$booking_root/scripts/verify-package.sh" "$booking_root" installed

echo "[8/8] Isolation report..."
after="$(prod_fingerprint)"
[[ "$before" == "$after" ]] || fail "Production fingerprint changed during the test installation — investigate before continuing"
echo "  production files, roots, backups and crontab: unchanged (checksums identical)"
if (crontab -l -u "$app_user" 2>/dev/null || true) | grep -q -- "$test_root"; then fail "A cron job references the test root"; fi
echo "  cron jobs for the test environment: none"
cat > "$backup_dir/corali-test-install-$timestamp.manifest" <<EOF
version=$VERSION
kind=TEST environment (Corali TV 1.21 pilot) — not production
installed_at_utc=$timestamp
pms_root=$pms_root
booking_root=$booking_root
pms_url=$pms_url
booking_url=$booking_url
owner_id=$owner_id
production_untouched=checksums identical before/after
EOF
chmod 600 "$backup_dir/corali-test-install-$timestamp.manifest"
done_ok=1
echo
echo "TEST environment installed. Next: register the two Node.js applications in cPanel (roots above, the TEST URLs),"
echo "then check https://…/api/health on both. Do not add cron jobs. Only TV 113 is ever pointed at $booking_url."
