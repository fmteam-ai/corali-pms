#!/usr/bin/env bash
set -euo pipefail

archive="${1:-}"
[[ -f "$archive" ]] || { echo "Usage: bash install-cpanel.integration.sh PACKAGE.tar.gz" >&2; exit 2; }
test_user="${CORALI_INSTALL_TEST_USER:-root}"
id "$test_user" >/dev/null 2>&1 || { echo "Unknown integration-test user: $test_user" >&2; exit 2; }
sandbox="$(mktemp -d)"
cleanup() {
  [[ -n "${KEEP_SANDBOX:-}" ]] || { [[ "$sandbox" == /tmp/* ]] && rm -rf "$sandbox"; }
}
trap cleanup EXIT

release="$sandbox/release"
# Root-only folders of the installer / rollback (stages, manifest, rollback script) inside the sandbox.
export CORALI_ROLLBACK_STATE_DIR="$sandbox/rollback-state" CORALI_STAGE_ROOT="$sandbox/stage"
apps="$sandbox/apps"
backups="$sandbox/backups"
pms="$apps/corali-pms"
booking="$apps/corali-booking"
mkdir -p "$release" "$pms" "$booking" "$backups"
tar -xzf "$archive" -C "$release"

cat >"$release/app.js" <<'EOF'
import fs from "node:fs";
import http from "node:http";
for (const sourceLine of fs.readFileSync(new URL("./runtime.env", import.meta.url), "utf8").split(/\r?\n/)) {
  const line = sourceLine.trim();
  if (!line || line.startsWith("#")) continue;
  const separator = line.indexOf("=");
  if (separator > 0) process.env[line.slice(0, separator)] ??= line.slice(separator + 1);
}
const port = Number(process.env.PORT || 3000);
const host = process.env.HOSTNAME || "127.0.0.1";
http.createServer((request, response) => {
  if (request.url?.startsWith("/api/public/availability?") && process.env.APP_ROLE === "booking") {
    const failed=process.env.CORALI_TEST_AVAILABILITY_FAIL === "1";
    response.writeHead(failed ? 503 : 200, { "content-type": "application/json" });
    response.end(JSON.stringify(failed ? {ok:false,error:"AVAILABILITY_FAILED"} : { ok: true, nights: 2, rooms: [], extras: [], charges: [] }));
    return;
  }
  if (request.url === "/api/pms/diagnostics" && process.env.APP_ROLE === "pms") {
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: false, error: "UNAUTHORIZED" }));
    return;
  }
  if (request.url === "/api/health") {
    const required = ["DATABASE_URL", "SESSION_SECRET", "PMS_ORIGIN", "BOOKING_ORIGIN", "PMS_OWNER_ID", "PMS_DOCUMENT_KEY", "APP_ROLE"];
    if (required.some((key) => !process.env[key])) {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, service: "corali-pms", version: "v206", reason: "runtime_configuration_invalid" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, service: "corali-pms", version: "v206" }));
    return;
  }
  response.writeHead(404);
  response.end("not found");
}).listen(port, host);
EOF
cat >"$release/scripts/init-postgres.mjs" <<'EOF'
console.log("Simulated idempotent PostgreSQL migration: OK");
EOF
# v202: no database in this test — the post-install check runs on its file part only (the database part is
# verified by the release QA, flow F15).
mv "$release/scripts/post-install-check.mjs" "$release/scripts/post-install-check.real.mjs"
cat >"$release/scripts/post-install-check.mjs" <<'EOF'
import { spawnSync } from "node:child_process";
const r = spawnSync(process.execPath, [new URL("./post-install-check.real.mjs", import.meta.url).pathname, ...process.argv.slice(2).filter((x) => x !== "--require-evidence"), "--no-db"], { stdio: "inherit" });
process.exit(r.status ?? 1);
EOF

for app in "$pms" "$booking"; do
  printf 'old application\n' >"$app/app.js"
  printf 'old server\n' >"$app/server.js"
  printf 'old-1\n' >"$app/DEPLOY_VERSION.txt"
  mkdir -p "$app/scripts" && cp "$release/scripts/fix-cpanel-permissions.sh" "$app/scripts/"
  cat >"$app/runtime.env" <<'EOF'
NODE_ENV=production
DATABASE_URL=postgresql://test:test@127.0.0.1:5432/test
DATABASE_SSL=false
PMS_DOCUMENT_KEY=integration-test-key-that-is-never-production
SESSION_SECRET=integration-test-session-secret
PMS_OWNER_ID=hotel-corali
EOF
  chmod 600 "$app/runtime.env"
done

sed -i 's/integration-test-key-that-is-never-production/different-test-key/' "$booking/runtime.env"
set +e
HTTP_PROXY="http://127.0.0.1:9" HTTPS_PROXY="http://127.0.0.1:9" ALL_PROXY="http://127.0.0.1:9" \
bash "$release/INSTALL-CPANEL.sh" --yes --skip-db-backup \
  --user "$test_user" --backup-dir "$backups" \
  --pms-root "$pms" --booking-root "$booking" \
  --pms-url "https://pms.invalid" --booking-url "https://booking.invalid" >/dev/null 2>&1
mismatch_status=$?
set -e
[[ "$mismatch_status" -ne 0 ]]
grep -qx 'old application' "$pms/app.js"
grep -qx 'old application' "$booking/app.js"
sed -i 's/different-test-key/integration-test-key-that-is-never-production/' "$booking/runtime.env"

set +e
CORALI_TEST_AVAILABILITY_FAIL=1 bash "$release/INSTALL-CPANEL.sh" --yes --skip-db-backup \
  --user "$test_user" --backup-dir "$backups" \
  --pms-root "$pms" --booking-root "$booking" \
  --pms-url "https://pms.invalid" --booking-url "https://booking.invalid" >/dev/null 2>&1
availability_status=$?
set -e
[[ "$availability_status" -ne 0 ]]
grep -qx 'old application' "$pms/app.js"
grep -qx 'old application' "$booking/app.js"

HTTP_PROXY="http://127.0.0.1:9" HTTPS_PROXY="http://127.0.0.1:9" ALL_PROXY="http://127.0.0.1:9" \
bash "$release/INSTALL-CPANEL.sh" --yes --skip-db-backup \
  --user "$test_user" --backup-dir "$backups" \
  --pms-root "$pms" --booking-root "$booking" \
  --pms-url "https://pms.invalid" --booking-url "https://booking.invalid"

grep -qx 'v206' "$pms/DEPLOY_VERSION.txt"
grep -qx 'v206' "$booking/DEPLOY_VERSION.txt"
grep -q '^PMS_DOCUMENT_KEY=integration-test-key-that-is-never-production$' "$pms/runtime.env"
grep -q '^PMS_DOCUMENT_KEY=integration-test-key-that-is-never-production$' "$booking/runtime.env"
manifest="$(find "$CORALI_ROLLBACK_STATE_DIR" -maxdepth 1 -name 'corali-deployment-v206-*.manifest' -print -quit)"
[[ -x "$CORALI_ROLLBACK_STATE_DIR/ROLLBACK-CPANEL-v206.sh" ]] || { echo "no root-owned rollback script" >&2; exit 1; }
[[ "$(stat -c %u "$manifest")" == 0 ]] || { echo "manifest not root's" >&2; exit 1; }
[[ -n "$manifest" && -f "$manifest" ]]

printf 'rollback-preservation-marker\n' >"$pms/rollback-marker"
printf 'rollback-preservation-marker\n' >"$booking/rollback-marker"
original_verifier="$release/scripts/verify-package.sh"
cp "$original_verifier" "$release/scripts/verify-package-original.sh"
cat >"$original_verifier" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
root="$1"
mode="${2:-package}"
bash "$(dirname "$0")/verify-package-original.sh" "$root" "$mode"
if [[ "$mode" == "installed" && "$root" == "${CORALI_TEST_FAIL_PATH:-never}" ]]; then
  echo "Simulated post-swap verification failure" >&2
  exit 91
fi
EOF
chmod 750 "$original_verifier"

set +e
CORALI_TEST_FAIL_PATH="$pms" bash "$release/INSTALL-CPANEL.sh" --yes --skip-db-backup \
  --user "$test_user" --backup-dir "$backups" \
  --pms-root "$pms" --booking-root "$booking" \
  --pms-url "https://pms.invalid" --booking-url "https://booking.invalid"
failure_status=$?
set -e
[[ "$failure_status" -ne 0 ]]
grep -qx 'rollback-preservation-marker' "$pms/rollback-marker"
grep -qx 'rollback-preservation-marker' "$booking/rollback-marker"

# v206 Red Team RT-03: the MANUAL rollback (ROLLBACK-CPANEL.sh) with the first deployment's manifest. The script only
# accepts /home/USER/apps… paths; this sandbox copy accepts the sandbox instead (nothing else in it changes). Its
# root-owned state (journal, lock) goes to the sandbox too.
rollback_copy="$sandbox/ROLLBACK-sandbox.sh"
sed "s#^APPS_RE=.*#APPS_RE='^$apps'#" "$CORALI_ROLLBACK_STATE_DIR/ROLLBACK-CPANEL-v206.sh" >"$rollback_copy"
grep -qx "APPS_RE='^$apps'" "$rollback_copy"
journal_left() { compgen -G "$CORALI_ROLLBACK_STATE_DIR/*.journal" >/dev/null; }
grep -q '^pms_url=https://pms.invalid$' "$manifest" && grep -q '^booking_url=https://booking.invalid$' "$manifest" || { echo "ASSERTION FAILED (line 162)" >&2; exit 1; }
# /api/health of each live folder: answers with the DEPLOY_VERSION.txt found at that path at request time.
cat >"$sandbox/health.mjs" <<'NODE'
import fs from "node:fs"; import http from "node:http";
const [root, portFile, service] = process.argv.slice(2);
const srv = http.createServer((q, r) => {
  let v = ""; try { v = fs.readFileSync(`${root}/DEPLOY_VERSION.txt`, "utf8").trim(); } catch {}
  const broken = fs.existsSync(`${root}/HEALTH_BROKEN`);
  r.writeHead(200, { "content-type": "application/json" }); r.end(JSON.stringify({ ok: !broken && !!v, service, version: v }));
}).listen(0, "127.0.0.1", () => fs.writeFileSync(portFile, String(srv.address().port)));
NODE
node "$sandbox/health.mjs" "$pms" "$sandbox/pms.port" corali-pms & hp1=$!
node "$sandbox/health.mjs" "$booking" "$sandbox/booking.port" corali-booking & hp2=$!
trap 'kill $hp1 $hp2 2>/dev/null; cleanup' EXIT
for _ in $(seq 50); do [[ -s "$sandbox/pms.port" && -s "$sandbox/booking.port" ]] && break; sleep 0.1; done
urls=(--pms-url "http://127.0.0.1:$(cat "$sandbox/pms.port")" --booking-url "http://127.0.0.1:$(cat "$sandbox/booking.port")" --health-timeout 4)
rollback() { bash "$rollback_copy" "$manifest" --yes "${urls[@]}"; }
pair_is() { [[ "$(cat "$pms/DEPLOY_VERSION.txt")" == "$1" && "$(cat "$booking/DEPLOY_VERSION.txt")" == "$1" ]]; }
pb="$(grep '^pms_backup=' "$manifest" | cut -d= -f2-)"
bb="$(grep '^booking_backup=' "$manifest" | cut -d= -f2-)"
[[ -n "$pb" && -n "$bb" && -d "$pb" && -d "$bb" ]] || { echo "ASSERTION FAILED (line 182)" >&2; exit 1; }
backups_intact() { [[ -d "$pb" && -d "$bb" ]]; }

# Confirmation: without «ROLLBACK» nothing happens.
printf 'NOPE\n' | bash "$rollback_copy" "$manifest" "${urls[@]}" >/dev/null 2>&1 && { echo "rollback ran without confirmation" >&2; exit 1; }
pair_is v206 || { echo "ASSERTION FAILED: pair changed without confirmation" >&2; exit 1; }
# Prevalidation: an incompatible backup pair is refused before anything moves.
printf 'old-0\n' >"$bb/DEPLOY_VERSION.txt"
set +e; rollback >"$sandbox/rb.log" 2>&1; rc=$?; set -e
[[ "$rc" != 0 ]] && grep -q "not the same release" "$sandbox/rb.log" && pair_is v206 && backups_intact || { echo "ASSERTION FAILED (line 191)" >&2; exit 1; }
printf 'old-1\n' >"$bb/DEPLOY_VERSION.txt"
echo "Rollback prevalidation (incompatible backup pair refused, nothing moved): OK"
# An installation running (its lock folder exists): refused, nothing moved.
mkdir "$apps/.corali-v206-install.lock"
set +e; rollback >"$sandbox/rb-lock.log" 2>&1; rc=$?; set -e
rmdir "$apps/.corali-v206-install.lock"
[[ "$rc" != 0 ]] && grep -q "an installation is running" "$sandbox/rb-lock.log" && pair_is v206 && backups_intact || { echo "ASSERTION FAILED (line 198)" >&2; exit 1; }
# A manifest not written by root (the cPanel user could have) is refused.
cp "$manifest" "$sandbox/user.manifest"; chown nobody "$sandbox/user.manifest" 2>/dev/null || chown 65534 "$sandbox/user.manifest"
set +e; bash "$rollback_copy" "$sandbox/user.manifest" --yes "${urls[@]}" >"$sandbox/rb-user.log" 2>&1; rc=$?; set -e
[[ "$rc" != 0 ]] && grep -q "the manifest must be root's own file" "$sandbox/rb-user.log" && pair_is v206 || { echo "ASSERTION FAILED: user manifest" >&2; exit 1; }
# A manifest pointing outside the applications folder («..» / another folder): refused.
sed "s#^pms_backup=.*#pms_backup=$apps/../etc#" "$manifest" >"$sandbox/evil.manifest"
set +e; bash "$rollback_copy" "$sandbox/evil.manifest" --yes "${urls[@]}" >"$sandbox/rb-evil.log" 2>&1; rc=$?; set -e
[[ "$rc" != 0 ]] && grep -q "unsafe path in manifest" "$sandbox/rb-evil.log" && pair_is v206 || { echo "ASSERTION FAILED (line 202)" >&2; exit 1; }
# The Booking URL actually answers as the PMS (mistyped URL): never «verified».
set +e; bash "$rollback_copy" "$manifest" --yes --pms-url "${urls[1]}" --booking-url "${urls[1]}" --health-timeout 4 >"$sandbox/rb-svc.log" 2>&1; rc=$?; set -e
[[ "$rc" != 0 ]] && ! grep -q "ROLLBACK VERIFIED" "$sandbox/rb-svc.log" && pair_is v206 && backups_intact || { echo "ASSERTION FAILED (line 205)" >&2; exit 1; }
echo "Rollback refused while an installation runs, for a path outside the applications folder, and not verified against the wrong service: OK"
# Failure injected at each stage → the live pair is restored (both v206), backups intact, FAILED reported.
for at in before after-first-switch during-second-switch restart verify; do
  set +e; CORALI_ROLLBACK_FAIL_AT=$at rollback >"$sandbox/rb-$at.log" 2>&1; rc=$?; set -e
  [[ "$rc" != 0 ]] || { echo "rollback with failure at $at reported success" >&2; exit 1; }
  grep -q "ROLLBACK FAILED — nothing changed: PMS and Booking are both on v206 again and healthy" "$sandbox/rb-$at.log" || { cat "$sandbox/rb-$at.log" >&2; exit 1; }
  if grep -q "ROLLBACK VERIFIED" "$sandbox/rb-$at.log"; then echo "ASSERTION FAILED: verified after failure at $at" >&2; exit 1; fi
  pair_is v206 && backups_intact && ! journal_left && [[ ! -e "$apps/.corali-v206-install.lock" ]] || { echo "ASSERTION FAILED (line 213)" >&2; exit 1; }
  grep -qx 'rollback-preservation-marker' "$pms/rollback-marker" || { echo "ASSERTION FAILED: marker" >&2; exit 1; }
  echo "Rollback failure injected at «$at»: pair restored to v206, verified healthy, reported FAILED: OK"
done
# The restored release does not answer (health broken) → undone, FAILED.
touch "$bb/HEALTH_BROKEN"
set +e; rollback >"$sandbox/rb-health.log" 2>&1; rc=$?; set -e
rm -f "$bb/HEALTH_BROKEN"
[[ "$rc" != 0 ]] && pair_is v206 && backups_intact && grep -q "did not answer ok with old-1" "$sandbox/rb-health.log" || { echo "ASSERTION FAILED (line 221)" >&2; exit 1; }
echo "Rollback whose restored release fails its health check: undone, reported FAILED: OK"
# The machine dies after the first switch (kill -9, no cleanup): PMS old-1 + Booking v206 on disk, journal left.
set +e; CORALI_ROLLBACK_KILL_AT=after-first-switch rollback >/dev/null 2>&1; set -e
[[ "$(cat "$pms/DEPLOY_VERSION.txt")" == old-1 && "$(cat "$booking/DEPLOY_VERSION.txt")" == v206 ]] && journal_left || { echo "ASSERTION FAILED (line 225)" >&2; exit 1; }
set +e; rollback >"$sandbox/rb-recover.log" 2>&1; rc=$?; set -e
[[ "$rc" == 4 ]] && grep -q "RECOVERED — PMS and Booking are both on v206 again and healthy" "$sandbox/rb-recover.log" && pair_is v206 && backups_intact && ! journal_left && [[ ! -e "$apps/.corali-v206-install.lock" ]] || { echo "ASSERTION FAILED (line 227)" >&2; exit 1; }
echo "Interrupted rollback (killed after the first switch): the next run restores the v206 pair first: OK"
# The undo itself cannot finish (a folder is in the way): the journal is KEPT, exit 5; once cleared, the next run recovers.
set +e; CORALI_ROLLBACK_KILL_AT=after-first-switch rollback >/dev/null 2>&1; set -e
mkdir "$pb"    # obstacle where the PMS backup must go back
set +e; rollback >"$sandbox/rb-blocked.log" 2>&1; rc=$?; set -e
[[ "$rc" == 5 ]] && grep -q "UNDO INCOMPLETE" "$sandbox/rb-blocked.log" && journal_left || { echo "ASSERTION FAILED (line 233)" >&2; exit 1; }
rmdir "$pb"
set +e; rollback >"$sandbox/rb-recover2.log" 2>&1; rc=$?; set -e
[[ "$rc" == 4 ]] && pair_is v206 && backups_intact && ! journal_left || { echo "ASSERTION FAILED (line 236)" >&2; exit 1; }
echo "Undo blocked by a folder in the way: journal kept (exit 5), recovered on the next run: OK"
# Successful rollback: both old-1, verified by health, live secrets kept, the v206 release kept aside.
printf 'ROTATED_SECRET=after-install\n' >>"$pms/runtime.env"
rollback >"$sandbox/rb-ok.log" 2>&1
grep -q "ROLLBACK VERIFIED — PMS and Booking both answer ok with old-1" "$sandbox/rb-ok.log"
pair_is old-1
grep -qx 'old application' "$pms/app.js" && grep -qx 'old application' "$booking/app.js" || { echo "ASSERTION FAILED (line 243)" >&2; exit 1; }
grep -q '^ROTATED_SECRET=after-install$' "$pms/runtime.env" && grep -q '^PMS_DOCUMENT_KEY=integration-test-key-that-is-never-production$' "$pms/runtime.env" || { echo "ASSERTION FAILED (line 244)" >&2; exit 1; }
[[ "$(stat -c %a "$pms/runtime.env")" == 600 && -f "$pms/runtime.env.at-backup" ]] || { echo "ASSERTION FAILED (line 245)" >&2; exit 1; }
[[ -f "$pms/tmp/restart.txt" && -f "$booking/tmp/restart.txt" && -f "$manifest.rollback-result" ]] && ! journal_left && [[ ! -e "$apps/.corali-v206-install.lock" ]] || { echo "ASSERTION FAILED (line 246)" >&2; exit 1; }
grep -qx 'v206' "$(ls -d "$pms".rolledback-* | head -1)/DEPLOY_VERSION.txt"
grep -qx 'v206' "$(ls -d "$booking".rolledback-* | head -1)/DEPLOY_VERSION.txt"
echo "Rollback success: old-1 pair verified by health, live runtime.env kept, v206 kept aside: OK"
echo "Installer success path, automatic rollback path and manual rollback: OK"
