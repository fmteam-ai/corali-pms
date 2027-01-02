#!/usr/bin/env bash
set -euo pipefail

project="$(cd "$(dirname "$0")/.." && pwd)"
output="$project/corali-pms-cpanel-v207-root.tar.gz"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT

cd "$project"
pnpm test
pnpm typecheck
pnpm lint
pnpm audit --audit-level high
pnpm build
node scripts/verify-schema-pglite.mjs
bash tests/backup-postgres.integration.sh

cp -a .next/standalone/. "$stage/"
mkdir -p "$stage/.next" "$stage/scripts"
cp -a .next/static "$stage/.next/static"
# v207.1: the tracing excludes in next.config.ts dropped the marketing routes' own server chunks from the standalone
# copy (every /pms/marketing page answered 500); add every chunk a page or route loads from the build, then verify.
node scripts/complete-server-chunks.mjs .next "$stage/.next"
mkdir -p "$stage/public" && cp -a public/. "$stage/public/"   # (into the folder the standalone output made: no public/public)
cp -a server "$stage/server"
cp scripts/init-postgres.mjs scripts/migrate-core.mjs scripts/create-admin.mjs scripts/create-admin.sh \
  scripts/reset-admin-2fa.mjs scripts/run-birthday-automation.mjs scripts/run-message-automations.mjs scripts/automation-core.mjs scripts/retention-core.mjs scripts/birthday-core.mjs scripts/run-data-retention.mjs scripts/run-balance-collection.mjs scripts/balance-collection-core.mjs scripts/balance-collection-db.mjs scripts/payment-progress-core.mjs scripts/mydata-core.mjs scripts/run-mydata-queue.mjs scripts/channel-core.mjs scripts/room-ready-core.mjs scripts/run-channel-sync.mjs scripts/ota-modify-core.mjs scripts/room-hold-core.mjs scripts/room-type-inventory-core.mjs scripts/room-vacate.mjs scripts/ai-gateway-core.mjs scripts/stripe-mode-core.mjs scripts/run-social-publisher.mjs scripts/social-publish-core.mjs scripts/run-marketing-cycle.mjs scripts/marketing-cycle-core.mjs scripts/run-sentinel.mjs scripts/sentinel-core.mjs scripts/health-core.mjs scripts/telemetry-core.mjs scripts/arrival-core.mjs scripts/rate-shopper-core.mjs scripts/run-rate-shopper.mjs scripts/tv-power-core.mjs scripts/tv-command-core.mjs scripts/run-tv-power.mjs scripts/tv-plug-worker.mjs scripts/omada-core.mjs scripts/guest-wifi-worker.mjs scripts/security-core.mjs scripts/security-worker.mjs scripts/edge-lock.mjs scripts/device-compat-core.mjs scripts/corali_bridge.py scripts/room-ac-worker.mjs scripts/tuya-core.mjs scripts/tuya-lock-core.mjs scripts/door-code-worker.mjs scripts/room-climate-core.mjs scripts/room-climate-worker.mjs scripts/access-card-core.mjs scripts/access-card-worker.mjs scripts/open-api-core.mjs scripts/api-webhook-worker.mjs scripts/auto-pricing-core.mjs scripts/auto-pricing-worker.mjs scripts/campaign-core.mjs scripts/campaign-worker.mjs scripts/sales-advisor-worker.mjs scripts/journey-worker.mjs scripts/journey-core.mjs scripts/reliability-core.mjs scripts/delivery-policy-core.mjs scripts/turnover-core.mjs scripts/tv-privacy-verdict-core.mjs scripts/tv-privacy-checkin.mjs scripts/tv-privacy-core.mjs scripts/tv-identity-core.mjs scripts/tv-identity.mjs scripts/tv-agent-privacy.mjs scripts/tv-account-registry.mjs scripts/tv-device-auth.mjs scripts/tv2-core.mjs scripts/tv2.mjs scripts/tv2-attestation.mjs scripts/tv2-attestation-roots.mjs scripts/action-center-core.mjs scripts/action-center-load.mjs scripts/action-notify.mjs scripts/announcement-deliver-core.mjs scripts/test-env-check.mjs scripts/test-credentials-core.mjs scripts/data-availability.mjs scripts/comfort-core.mjs scripts/root-cause-core.mjs scripts/job-control-core.mjs scripts/alert-core.mjs scripts/alert-intel-core.mjs scripts/integration-state-core.mjs scripts/ota-reconcile-core.mjs scripts/stripe-reconcile-core.mjs scripts/unbooked-payment-core.mjs scripts/restore-rehearsal-core.mjs scripts/run-restore-rehearsal.mjs scripts/run-isolated-restore-rehearsal.mjs scripts/release-evidence-core.mjs scripts/post-install-check.mjs scripts/conflict-targets-core.mjs scripts/reconcile-core.mjs scripts/department-sales-core.mjs scripts/email-brand-core.mjs scripts/db-backup-core.mjs scripts/run-db-backup.mjs scripts/restore-db-backup.mjs scripts/imap-core.mjs scripts/mail-inbox-worker.mjs scripts/whatsapp-inbox-worker.mjs scripts/meta-graph-version.mjs \
  scripts/video-core.mjs scripts/video-render-core.mjs scripts/run-video-render.mjs \
  scripts/database-config.mjs scripts/backup-postgres.mjs scripts/prepare-runtime-env.mjs \
  scripts/load-runtime-env.mjs scripts/admin-recovery-core.mjs scripts/recover-admin.mjs scripts/has-active-owner.mjs \
  scripts/fix-cpanel-permissions.sh scripts/smoke-runtime.sh scripts/rehearse-upgrade.sh \
  scripts/verify-package.sh scripts/complete-server-chunks.mjs scripts/confirmation-email-core.mjs \
  scripts/booking-breakdown-core.mjs scripts/hotel-alert-core.mjs scripts/booking-change-core.mjs scripts/abandoned-reminder-core.mjs scripts/wa-template-sync-core.mjs scripts/car-rental-core.mjs scripts/booking-cancellation-core.mjs "$stage/scripts/"
# Cron scripts import packages at run time; Next's standalone output bundles some of them (nodemailer) into its own
# chunks, so copy every package a packaged script imports and the standalone tree lacks (dependency-free ones only).
for pkg in nodemailer; do
  [ -f "$stage/node_modules/$pkg/package.json" ] || cp -a "$(readlink -f "node_modules/$pkg")" "$stage/node_modules/$pkg"
done
# Video editor (server-side ffmpeg): the static GPL ffmpeg / ffprobe builds for this server's platform only (not the
# other platforms' copies inside ffprobe-static). Set PACKAGE_SKIP_FFMPEG=1 to rely on a system ffmpeg (FFMPEG_PATH /
# FFPROBE_PATH or PATH) and keep the package small.
if [ "${PACKAGE_SKIP_FFMPEG:-0}" != "1" ]; then
  ffplat="$(node -p 'process.platform')"; ffarch="$(node -p 'process.arch')"
  if [ -f node_modules/ffmpeg-static/ffmpeg ]; then
    mkdir -p "$stage/node_modules/ffmpeg-static"
    cp -a "$(readlink -f node_modules/ffmpeg-static)/package.json" "$(readlink -f node_modules/ffmpeg-static)/index.js" "$(readlink -f node_modules/ffmpeg-static)/ffmpeg" "$(readlink -f node_modules/ffmpeg-static)/LICENSE" "$stage/node_modules/ffmpeg-static/" 2>/dev/null || true
  fi
  if [ -f "node_modules/ffprobe-static/bin/$ffplat/$ffarch/ffprobe" ]; then
    mkdir -p "$stage/node_modules/ffprobe-static/bin/$ffplat/$ffarch"
    cp -a "$(readlink -f node_modules/ffprobe-static)/package.json" "$stage/node_modules/ffprobe-static/"
    cp "node_modules/ffprobe-static/bin/$ffplat/$ffarch/ffprobe" "$stage/node_modules/ffprobe-static/bin/$ffplat/$ffarch/ffprobe"
  fi
fi
cp app.js .env.example DEPLOY-CPANEL.md QA-v207.md REQUIREMENTS-STATUS.md ARCHITECTURE-AUDIT.md INSTALL-CPANEL.sh INSTALL-TEST-ENV.sh \
  ROLLBACK-CPANEL.sh package.json "$stage/"
printf 'v207\n' > "$stage/DEPLOY_VERSION.txt"

find "$stage" -type d -exec chmod 755 {} +
find "$stage" -type f -exec chmod 644 {} +
find "$stage/scripts" -type f -exec chmod 750 {} +
find "$stage/node_modules/ffmpeg-static" "$stage/node_modules/ffprobe-static/bin" -type f \( -name ffmpeg -o -name ffprobe \) -exec chmod 755 {} + 2>/dev/null || true
chmod 750 "$stage/INSTALL-CPANEL.sh" "$stage/INSTALL-TEST-ENV.sh" "$stage/ROLLBACK-CPANEL.sh"

# v189: every ON CONFLICT target of the code, planned on the production database by the post-install check.
node --input-type=module -e 'import {conflictTargets} from "./scripts/conflict-targets-core.mjs"; import {writeFileSync} from "node:fs"; writeFileSync(process.argv[1], JSON.stringify([...conflictTargets(".")].map(([target,file])=>({target,file})),null,1))' "$stage/server/conflict-targets.json"
chmod 644 "$stage/server/conflict-targets.json"

bash "$stage/scripts/verify-package.sh" "$stage" package
tar -C "$stage" -czf "$output" .
bash tests/package-http-smoke.sh "$output"
node tests/prepare-runtime-env.integration.mjs
node tests/runtime-env-loader.integration.mjs
# v188: end-to-end QA of this package (fresh PostgreSQL, both applications, real HTTP, the cron): a PASS / FAIL report
# per critical flow in docs/qa/; any FAIL stops here, so a package that fails is never handed over.
node scripts/release-qa.mjs "$output" v207 "$project/docs/qa"
# v189: the package then carries the evidence — that QA report's summary and the SHA-256 of every file it contains —
# so the post-install check proves on the server that the installed files are exactly the ones that passed QA.
node --input-type=module -e '
import {writeFileSync,readFileSync} from "node:fs";
import {fileManifest,contentHash,qaSummary,EVIDENCE_FILE} from "./scripts/release-evidence-core.mjs";
const [stage,version,report]=process.argv.slice(1), files=fileManifest(stage);
writeFileSync(`${stage}/${EVIDENCE_FILE}`, JSON.stringify({version,createdAt:new Date().toISOString(),contentHash:contentHash(files),qa:qaSummary(JSON.parse(readFileSync(report,"utf8"))),files}));
' "$stage" v207 "$project/docs/qa/qa-report-v207.json"
chmod 644 "$stage/RELEASE-EVIDENCE.json"
rm -f "$output"
tar -C "$stage" -czf "$output" .
evidence_check="$(mktemp -d)"
tar -C "$evidence_check" -xzf "$output"
node "$evidence_check/scripts/post-install-check.mjs" "$evidence_check" v207 --require-evidence --no-db --skip-acceptance
rm -rf "$evidence_check"
# v206 review 3: installer + rollback acceptance on the archive WITH its evidence (the evidence gate is exercised; the
# test re-seals the evidence for its stub application). Needs root (skipped, reported, otherwise).
bash tests/install-cpanel.integration.sh "$output"
# v206: the hash is computed once, from the final archive, and published in the QA report and the .sha256 file.
node scripts/finalize-release.mjs finalize "$output" v207 "$project/docs/qa"
# v206: the QA evidence with its logs (per flow, applications, full TAP of the tests, reproduction steps) as its own
# archive, and the diagnostics package (AC Probe) — neither is part of the installation package.
tar -C "$project/docs/qa" -czf "$project/corali-qa-evidence-v207.tar.gz" QA-REPORT-v207.md qa-report-v207.json qa-logs-v207
(cd "$project" && sha256sum corali-qa-evidence-v207.tar.gz) | tee "$project/corali-qa-evidence-v207.tar.gz.sha256"
bash scripts/package-diagnostics.sh v207
bash scripts/package-watchdog.sh v207
# v206 review 3: the PHP web installer is withdrawn — the installer must run as root (WHM Terminal) from a
# root-owned release folder, which a PHP process of the cPanel account cannot do.
# v206 Red Team RT-01/RT-04: the upgrade rehearsal acceptance runs on the FINAL archive (exact artifact, its own
# rehearse-upgrade.sh, no change): unique scratch databases, unrelated databases survive, concurrency refused, injected
# failures and SIGTERM clean up, production read-only and unchanged. Skipped (reported) without PostgreSQL binaries.
bash tests/rehearse-upgrade.integration.sh "$output"
# v206: last step — the archive, its .sha256, the QA report and the installer name the same hash.
node scripts/finalize-release.mjs check "$output" v207 "$project/docs/qa"
echo "$output"
