#!/usr/bin/env bash
set -euo pipefail

root="${1:-.}"
mode="${2:-package}"
[[ "$mode" == "package" || "$mode" == "installed" ]] || {
  echo "Usage: bash verify-package.sh APP_ROOT [package|installed]" >&2
  exit 2
}

version="$(tr -d '\r\n' < "$root/DEPLOY_VERSION.txt" 2>/dev/null || true)"
[[ "$version" == "v207" ]] || { echo "Invalid deployment version: ${version:-missing}" >&2; exit 1; }

required=(
  app.js server.js package.json DEPLOY_VERSION.txt DEPLOY-CPANEL.md QA-v207.md REQUIREMENTS-STATUS.md ARCHITECTURE-AUDIT.md
  INSTALL-CPANEL.sh INSTALL-TEST-ENV.sh ROLLBACK-CPANEL.sh server/postgres-schema.sql
  scripts/init-postgres.mjs scripts/migrate-core.mjs scripts/create-admin.mjs scripts/create-admin.sh
  scripts/reset-admin-2fa.mjs scripts/run-birthday-automation.mjs scripts/run-message-automations.mjs scripts/automation-core.mjs scripts/retention-core.mjs scripts/birthday-core.mjs scripts/run-data-retention.mjs scripts/run-balance-collection.mjs scripts/balance-collection-core.mjs scripts/balance-collection-db.mjs scripts/payment-progress-core.mjs scripts/mydata-core.mjs scripts/run-mydata-queue.mjs scripts/channel-core.mjs scripts/room-ready-core.mjs scripts/run-channel-sync.mjs scripts/ota-modify-core.mjs scripts/room-hold-core.mjs scripts/room-type-inventory-core.mjs scripts/room-vacate.mjs scripts/ai-gateway-core.mjs scripts/stripe-mode-core.mjs scripts/run-social-publisher.mjs scripts/social-publish-core.mjs scripts/run-marketing-cycle.mjs scripts/marketing-cycle-core.mjs scripts/run-sentinel.mjs scripts/sentinel-core.mjs scripts/health-core.mjs scripts/telemetry-core.mjs scripts/arrival-core.mjs scripts/rate-shopper-core.mjs scripts/run-rate-shopper.mjs scripts/tv-power-core.mjs scripts/tv-command-core.mjs scripts/run-tv-power.mjs scripts/tv-plug-worker.mjs scripts/omada-core.mjs scripts/guest-wifi-worker.mjs scripts/security-core.mjs scripts/security-worker.mjs scripts/edge-lock.mjs scripts/device-compat-core.mjs scripts/corali_bridge.py scripts/room-ac-worker.mjs scripts/tuya-core.mjs scripts/tuya-lock-core.mjs scripts/door-code-worker.mjs scripts/room-climate-core.mjs scripts/room-climate-worker.mjs scripts/access-card-core.mjs scripts/access-card-worker.mjs scripts/open-api-core.mjs scripts/api-webhook-worker.mjs scripts/auto-pricing-core.mjs scripts/auto-pricing-worker.mjs scripts/campaign-core.mjs scripts/campaign-worker.mjs scripts/sales-advisor-worker.mjs scripts/journey-worker.mjs scripts/journey-core.mjs scripts/reliability-core.mjs scripts/delivery-policy-core.mjs scripts/turnover-core.mjs scripts/tv-privacy-verdict-core.mjs scripts/tv-privacy-checkin.mjs scripts/tv-privacy-core.mjs scripts/tv-identity-core.mjs scripts/tv-identity.mjs scripts/tv-agent-privacy.mjs scripts/tv-account-registry.mjs scripts/tv-device-auth.mjs scripts/tv2-core.mjs scripts/tv2.mjs scripts/tv2-attestation.mjs scripts/tv2-attestation-roots.mjs scripts/action-center-core.mjs scripts/action-center-load.mjs scripts/action-notify.mjs scripts/announcement-deliver-core.mjs scripts/test-env-check.mjs scripts/test-credentials-core.mjs scripts/data-availability.mjs scripts/comfort-core.mjs scripts/root-cause-core.mjs scripts/job-control-core.mjs scripts/alert-core.mjs scripts/alert-intel-core.mjs scripts/integration-state-core.mjs scripts/ota-reconcile-core.mjs scripts/stripe-reconcile-core.mjs scripts/unbooked-payment-core.mjs scripts/restore-rehearsal-core.mjs scripts/run-restore-rehearsal.mjs scripts/run-isolated-restore-rehearsal.mjs scripts/release-evidence-core.mjs scripts/post-install-check.mjs scripts/conflict-targets-core.mjs scripts/reconcile-core.mjs scripts/department-sales-core.mjs scripts/email-brand-core.mjs scripts/db-backup-core.mjs scripts/run-db-backup.mjs scripts/restore-db-backup.mjs scripts/imap-core.mjs scripts/mail-inbox-worker.mjs scripts/whatsapp-inbox-worker.mjs scripts/meta-graph-version.mjs
  scripts/video-core.mjs scripts/video-render-core.mjs scripts/run-video-render.mjs public/fonts/DejaVuSans.ttf
  scripts/database-config.mjs scripts/backup-postgres.mjs scripts/prepare-runtime-env.mjs \
  scripts/load-runtime-env.mjs scripts/admin-recovery-core.mjs scripts/recover-admin.mjs scripts/has-active-owner.mjs
  scripts/fix-cpanel-permissions.sh scripts/smoke-runtime.sh scripts/rehearse-upgrade.sh scripts/verify-package.sh
  scripts/complete-server-chunks.mjs scripts/confirmation-email-core.mjs
  scripts/booking-breakdown-core.mjs scripts/hotel-alert-core.mjs scripts/booking-change-core.mjs scripts/abandoned-reminder-core.mjs scripts/wa-template-sync-core.mjs scripts/car-rental-core.mjs scripts/booking-cancellation-core.mjs
)
for file in "${required[@]}"; do
  [[ -f "$root/$file" ]] || { echo "Missing required file: $file" >&2; exit 1; }
done

# v207.1: every server chunk a page or API route loads is present (in v207 the marketing pages' chunks were not: 500).
node "$root/scripts/complete-server-chunks.mjs" - "$root/.next" --check >/dev/null || { echo "Missing server chunks (a page would answer 500): node scripts/complete-server-chunks.mjs - .next --check" >&2; exit 1; }

for forbidden in .env .env.production Passengerfile.json; do
  [[ ! -e "$root/$forbidden" ]] || { echo "Forbidden file: $forbidden" >&2; exit 1; }
done

if [[ "$mode" == "package" ]]; then
  [[ ! -e "$root/runtime.env" ]] || { echo "Forbidden package file: runtime.env" >&2; exit 1; }
else
  [[ -s "$root/runtime.env" ]] || { echo "Missing or empty installed runtime.env" >&2; exit 1; }
  permissions="$(stat -c '%a' "$root/runtime.env")"
  [[ "$permissions" == "600" ]] || { echo "runtime.env must have mode 600, found $permissions" >&2; exit 1; }
  grep -q '^DATABASE_URL=' "$root/runtime.env" || { echo "DATABASE_URL missing from runtime.env" >&2; exit 1; }
  grep -q '^PMS_DOCUMENT_KEY=' "$root/runtime.env" || { echo "PMS_DOCUMENT_KEY missing from runtime.env" >&2; exit 1; }
  grep -q '^SESSION_SECRET=' "$root/runtime.env" || { echo "SESSION_SECRET missing from runtime.env" >&2; exit 1; }
  grep -q '^PMS_ORIGIN=https://' "$root/runtime.env" || { echo "PMS_ORIGIN missing from runtime.env" >&2; exit 1; }
  grep -q '^BOOKING_ORIGIN=https://' "$root/runtime.env" || { echo "BOOKING_ORIGIN missing from runtime.env" >&2; exit 1; }
  grep -Eq '^APP_ROLE=(pms|booking)$' "$root/runtime.env" || { echo "APP_ROLE missing from runtime.env" >&2; exit 1; }
fi

node_version="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version)' "$root/package.json")"
[[ "$node_version" == "49.0.0" ]] || { echo "package.json version mismatch: $node_version" >&2; exit 1; }
grep -R -q 'version.*v207' "$root/.next/server"
! grep -R -E -n 'rejectUnauthorized:[[:space:]]*false' "$root/scripts" "$root/server"
grep -q 'idx_bookings_owner_room_dates' "$root/server/postgres-schema.sql"
grep -q 'idx_guest_checkins_owner_booking' "$root/server/postgres-schema.sql"
grep -q 'api/webhooks/stripe' "$root/.next/routes-manifest.json" "$root/.next/server/app-paths-manifest.json" 2>/dev/null
grep -q '"/api/pms/diagnostics/route"' "$root/.next/server/app-paths-manifest.json" || {
  echo "Missing PMS diagnostics route in production build" >&2
  exit 1
}
grep -q '"/pms/page"' "$root/.next/server/app-paths-manifest.json" || {
  echo "Missing PMS dashboard route in production build" >&2
  exit 1
}

if grep -R -E -n --exclude='.env.example' --exclude='DEPLOY-CPANEL.md' \
  '(sk_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----)' \
  "$root" >/dev/null 2>&1; then
  echo "Possible production secret found in deployment files" >&2
  exit 1
fi

# Every package the cron scripts import must resolve from the deployed tree (a missing one fails the cron silently).
for script in "$root"/scripts/*.mjs; do
  for pkg in $(grep -ohE "from ['\"][^.'\"][^'\"]*['\"]" "$script" | sed -E "s/from ['\"]([^'\"]+)['\"]/\1/" | grep -v '^node:' | sort -u); do
    [ -f "$root/node_modules/$pkg/package.json" ] || { echo "Missing package for cron scripts: $pkg (imported by $(basename "$script"))" >&2; exit 1; }
  done
done

# Video editor: a bundled ffmpeg / ffprobe must be executable (a 644 copy fails every render); none bundled → system ffmpeg.
for bin in "$root"/node_modules/ffmpeg-static/ffmpeg "$root"/node_modules/ffprobe-static/bin/*/*/ffprobe; do
  [ -e "$bin" ] || continue
  [ -x "$bin" ] || { echo "Bundled video binary is not executable: $bin" >&2; exit 1; }
done

echo "Package verification ($mode): OK — $version"
