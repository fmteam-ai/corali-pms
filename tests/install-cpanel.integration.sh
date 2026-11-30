#!/usr/bin/env bash
# v206 review round 3: acceptance of INSTALL-CPANEL.sh + ROLLBACK-CPANEL.sh on the FINAL archive (with its evidence).
#
#   bash tests/install-cpanel.integration.sh corali-pms-cpanel-v206-root.tar.gz
#
# Needs root. A throw-away cPanel-like OS user (home, apps folder) is created and removed. The release is extracted by
# root into a root-owned folder; the test replaces the application with a stub (no database) and re-seals the
# evidence, so the installer's evidence gate is exercised for real. Hostile-user cases: runtime.env that tries to run
# code as root, a changed or added release file, a parent folder writable by others, a planted lock, kill -9.
set -euo pipefail

archive="$(realpath "${1:?Usage: bash install-cpanel.integration.sh PACKAGE.tar.gz}")"
[[ "$(id -u)" == 0 ]] || { echo "SKIP: needs root"; exit 0; }
repo="$(cd "$(dirname "$0")/.." && pwd)"
sandbox="$(mktemp -d /tmp/corali-install-it.XXXXXX)"; chmod 755 "$sandbox"
runs_before="$(mktemp)"; ls -d /run/corali-install.* /run/corali-rollback.* >"$runs_before" 2>/dev/null || true
u="corali_in$RANDOM"
hp1="" hp2="" lockholder=""
cleanup() {
  [[ -z "$hp1$hp2$lockholder" ]] || kill $hp1 $hp2 $lockholder 2>/dev/null || true
  pkill -u "$u" 2>/dev/null || true
  userdel "$u" >/dev/null 2>&1 || true
  for d in /run/corali-install.* /run/corali-rollback.*; do [[ -d "$d" ]] && ! grep -qxF "$d" "$runs_before" && rm -rf -- "$d"; done; rm -f "$runs_before"   # left by the kill -9 cases
  [[ -n "${KEEP_SANDBOX:-}" ]] || rm -rf -- "$sandbox"
}
trap cleanup EXIT
useradd -M -d "$sandbox/home" -s /usr/sbin/nologin "$u"
g="$(id -gn "$u")"; uid="$(id -u "$u")"
mkdir -m 700 "$sandbox/home"; chown "$u:$g" "$sandbox/home"
own() { chown -R "$u:$g" "$@"; }
check() { local what="$1"; shift; if "$@"; then echo "PASS $what"; else echo "ASSERTION FAILED: $what" >&2; exit 1; fi; }

release="$sandbox/release"
export CORALI_ROLLBACK_STATE_DIR="$sandbox/rollback-state"
state="$CORALI_ROLLBACK_STATE_DIR"
apps="$sandbox/home/apps"
backups="$sandbox/home/backups"
pms="$apps/corali-pms"
booking="$apps/corali-booking"
mkdir -p "$release" "$pms" "$booking"
tar --no-same-owner -xzf "$archive" -C "$release"
[[ -f "$release/RELEASE-EVIDENCE.json" ]] || { echo "the archive has no RELEASE-EVIDENCE.json — run this test on the final archive" >&2; exit 1; }

# ── Stub application (no database), then the evidence re-sealed for the changed files ─────────────────────────────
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
    const failed = fs.existsSync(new URL("./AVAILABILITY_FAIL", import.meta.url)) || process.env.CORALI_TEST_AVAILABILITY_FAIL === "1";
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
# No database here: the post-install check runs its file part only (the database part is QA flow F15).
mv "$release/scripts/post-install-check.mjs" "$release/scripts/post-install-check.real.mjs"
cat >"$release/scripts/post-install-check.mjs" <<'EOF'
import { spawnSync } from "node:child_process";
const r = spawnSync(process.execPath, [new URL("./post-install-check.real.mjs", import.meta.url).pathname, ...process.argv.slice(2), "--no-db"], { stdio: "inherit" });
process.exit(r.status ?? 1);
EOF
# A verifier that fails after the swap when asked to (CORALI_TEST_FAIL_PATH is not passed through the installer's
# clean environment, so the switch is a marker file in the active folder instead).
cp "$release/scripts/verify-package.sh" "$release/scripts/verify-package-original.sh"
cat >"$release/scripts/verify-package.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
root="$1"; mode="${2:-package}"
bash "$(dirname "$0")/verify-package-original.sh" "$root" "$mode"
if [[ "$mode" == "installed" && -f "$root/../POST_SWAP_FAIL" ]]; then echo "Simulated post-swap verification failure" >&2; exit 91; fi
EOF
# The installer (like the rollback) only accepts /home*/USER/apps(-test): this sandbox copy accepts the sandbox.
sed -i "s#^APPS_RE=.*#APPS_RE='^$apps'#" "$release/INSTALL-CPANEL.sh"
grep -qx "APPS_RE='^$apps'" "$release/INSTALL-CPANEL.sh"
reseal() {
  (cd "$repo" && node --input-type=module -e '
import {readFileSync,writeFileSync} from "node:fs";
import {fileManifest,contentHash,EVIDENCE_FILE} from "./scripts/release-evidence-core.mjs";
const dir=process.argv[1], ev=JSON.parse(readFileSync(`${dir}/${EVIDENCE_FILE}`,"utf8"));
const top=new Set(["corali-pms-cpanel-v206-root.tar.gz","corali-pms-cpanel-v206-root.tar.gz.sha256"]);
const files=Object.fromEntries(Object.entries(fileManifest(dir)).filter(([k])=>!top.has(k)));
writeFileSync(`${dir}/${EVIDENCE_FILE}`, JSON.stringify({...ev,contentHash:contentHash(files),files}));' "$release")
  chown -R root:root "$release"; chmod -R go-w "$release"; chmod 750 "$release/scripts/"*.sh
}
reseal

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
own "$apps"

install_() { HTTP_PROXY="http://127.0.0.1:9" HTTPS_PROXY="http://127.0.0.1:9" ALL_PROXY="http://127.0.0.1:9" \
  bash "$release/INSTALL-CPANEL.sh" --yes --user "$u" --backup-dir "$backups" --pms-root "$pms" --booking-root "$booking" \
  --pms-url "https://pms.invalid" --booking-url "https://booking.invalid" --accept-uncertified-providers "$@"; }
pair_is() { [[ "$(cat "$pms/DEPLOY_VERSION.txt")" == "$1" && "$(cat "$booking/DEPLOY_VERSION.txt")" == "$1" ]]; }
untouched_old() { pair_is old-1 && grep -qx 'old application' "$pms/app.js" && grep -qx 'old application' "$booking/app.js"; }
no_leftovers() { ! compgen -G "$apps/.corali-stage-*" >/dev/null && ! compgen -G "$state/install-*.journal" >/dev/null; }
expect_refused() {  # WHAT LOG-PATTERN -- installer args
  local what="$1" pattern="$2" rc; shift 3
  set +e; install_ "$@" >"$sandbox/i.log" 2>&1; rc=$?; set -e
  if [[ "$rc" != 0 ]] && grep -q -- "$pattern" "$sandbox/i.log" && untouched_old && no_leftovers; then echo "PASS $what"
  else echo "ASSERTION FAILED: $what (rc=$rc)" >&2; tail -20 "$sandbox/i.log" >&2; exit 1; fi
}

# ── Refusals before anything is touched ────────────────────────────────────────────────────────────────────────────
sed -i 's/integration-test-key-that-is-never-production/different-test-key/' "$booking/runtime.env"
expect_refused "different PMS_DOCUMENT_KEY refused" "PMS_DOCUMENT_KEY values do not match" -- --skip-db-backup
sed -i 's/different-test-key/integration-test-key-that-is-never-production/' "$booking/runtime.env"

cp -p "$release/scripts/smoke-runtime.sh" "$sandbox/smoke.bak"; echo '# changed' >>"$release/scripts/smoke-runtime.sh"
expect_refused "a changed release file is refused (evidence gate)" "not exactly the ones the release QA tested" -- --skip-db-backup
cp -p "$sandbox/smoke.bak" "$release/scripts/smoke-runtime.sh"
touch "$release/scripts/planted.mjs"
expect_refused "an added release file is refused" "not exactly the ones the release QA tested" -- --skip-db-backup
rm -f "$release/scripts/planted.mjs"
chmod o+w "$sandbox"
expect_refused "a parent folder writable by others is refused" "every folder above it" -- --skip-db-backup
chmod 755 "$sandbox"
touch "$pms/root-owned-file"
expect_refused "a root-owned file in the live applications is refused before anything (a rollback would refuse it later)" "not owned by $u (a rollback would refuse it later)" -- --skip-db-backup
rm -f "$pms/root-owned-file"
chmod o+w "$release/scripts/smoke-runtime.sh"
expect_refused "a release file writable by others is refused" "writable by others" -- --skip-db-backup
chmod o-w "$release/scripts/smoke-runtime.sh"

# The cPanel user's runtime.env tries to make root run code (pg_dump override, NODE_OPTIONS): everything it reaches
# runs as the user — never as root — and the installation stops before any switch.
cat >"$sandbox/evil.sh" <<EOF
#!/bin/sh
id -u >>"$sandbox/evil-uids"
exit 1
EOF
printf 'require("fs").appendFileSync("%s/evil-uids", process.getuid() + "\\n");\n' "$sandbox" >"$sandbox/evil.js"
chmod 755 "$sandbox/evil.sh" "$sandbox/evil.js"; touch "$sandbox/evil-uids"; chmod 666 "$sandbox/evil-uids"
cp -p "$pms/runtime.env" "$sandbox/pms-env.bak"
printf 'PG_DUMP_BIN=%s\nNODE_OPTIONS=--require %s\n' "$sandbox/evil.sh" "$sandbox/evil.js" >>"$pms/runtime.env"
set +e; install_ >"$sandbox/i.log" 2>&1; rc=$?; set -e
check "hostile runtime.env: installation stopped, pair untouched" bash -c "[[ $rc != 0 ]]"
check "hostile runtime.env: pair untouched, nothing left" eval 'untouched_old && no_leftovers'
check "hostile runtime.env: its code ran, as the cPanel user only, never as root" \
  bash -c "[ -s '$sandbox/evil-uids' ] && ! grep -vqx '$uid' '$sandbox/evil-uids'"
cp -p "$sandbox/pms-env.bak" "$pms/runtime.env"

# Availability failure in the staged Booking: stops before the switch.
touch "$release/AVAILABILITY_FAIL"; reseal
expect_refused "staged Booking availability failure stops before the switch" "AVAILABILITY_FAILED\|availability" -- --skip-db-backup
rm -f "$release/AVAILABILITY_FAIL"; reseal

# A planted lock (another installation or rollback holds it): refused.
mkdir -p -m 700 "$state"
( exec 7>>"$state/corali.lock"; flock 7; exec sleep 60 ) & lockholder=$!
sleep 0.5
expect_refused "a running installation/rollback (lock held) is refused" "Another installation or rollback is running" -- --skip-db-backup
kill "$lockholder" 2>/dev/null || true; wait "$lockholder" 2>/dev/null || true; lockholder=""

# ── Injected failures during the switch: undone from the journal, pair back on old-1 ───────────────────────────────
for at in after-first-switch after-second-switch verify; do
  set +e; CORALI_INSTALL_FAIL_AT=$at install_ --skip-db-backup >"$sandbox/i-$at.log" 2>&1; rc=$?; set -e
  if [[ "$rc" == 1 ]] && grep -q "INJECTED_FAILURE $at" "$sandbox/i-$at.log" && grep -q "both on old-1 again" "$sandbox/i-$at.log" \
     && untouched_old && no_leftovers && ! compgen -G "$apps/corali-*-backup-*" >/dev/null; then
    echo "PASS installer failure at «$at»: switch undone, pair old-1, no stage/journal/backup left"
  else echo "ASSERTION FAILED: installer failure at $at (rc=$rc)" >&2; tail -20 "$sandbox/i-$at.log" >&2; exit 1; fi
done

# The database backup runs as the cPanel user; here its pg_dump is a stand-in the user configured (PG_DUMP_BIN).
cat >"$sandbox/fake-pg-dump.sh" <<'EOF'
#!/bin/sh
for a in "$@"; do case "$a" in --file=*) printf 'PGDMP stand-in\n' >"${a#--file=}" ;; esac; done
EOF
chmod 755 "$sandbox/fake-pg-dump.sh"
printf 'PG_DUMP_BIN=%s\n' "$sandbox/fake-pg-dump.sh" >>"$pms/runtime.env"
# Real signals in the middle of the switch (terminal closed = HUP, kill = TERM): undone, pair old-1, outcome recorded.
for sig in HUP TERM; do
  HTTP_PROXY="http://127.0.0.1:9" CORALI_INSTALL_PAUSE_AT=after-first-switch bash "$release/INSTALL-CPANEL.sh" --yes --user "$u" --backup-dir "$backups" \
    --pms-root "$pms" --booking-root "$booking" --pms-url "https://pms.invalid" --booking-url "https://booking.invalid" \
    --accept-uncertified-providers --skip-db-backup >"$sandbox/i-$sig.log" 2>&1 & ipid=$!
  for _ in $(seq 600); do grep -q "PAUSED after-first-switch" "$sandbox/i-$sig.log" 2>/dev/null && break; sleep 0.1; done
  kill -"$sig" "$ipid"; set +e; wait "$ipid"; rc=$?; set -e
  if [[ "$rc" == 1 ]] && grep -q "both on old-1 again" "$sandbox/i-$sig.log" && untouched_old && no_leftovers \
     && grep -qx 'exit=1' "$(ls -t "$state"/install-v206-*.result | head -1)"; then echo "PASS SIG$sig during the switch: undone, pair old-1, outcome recorded"
  else echo "ASSERTION FAILED: SIG$sig during the switch (rc=$rc)" >&2; tail -15 "$sandbox/i-$sig.log" >&2; exit 1; fi
done

# The machine dies in the MIDDLE of the automatic undo: ROLLBACK finishes it from the journal (steps already undone are
# not repeated), the pair is back on old-1, nothing is left.
set +e; CORALI_INSTALL_FAIL_AT=after-second-switch CORALI_INSTALL_KILL_IN_UNDO=1 install_ --skip-db-backup >"$sandbox/i-undo-kill.log" 2>&1; set -e
check "killed during the undo: an «undone» step recorded, journal kept" eval 'grep -q "^undone" "$state"/install-*.journal'
cut_manifest="$(grep -l '^status=pending$' "$state"/corali-deployment-v206-*.manifest | head -1)"
recover_copy="$sandbox/ROLLBACK-recover.sh"
sed "s#^APPS_RE=.*#APPS_RE='^$apps'#" "$state/ROLLBACK-CPANEL-v206.sh" >"$recover_copy"
set +e; bash "$recover_copy" "$cut_manifest" --yes --pms-url https://pms.invalid --booking-url https://booking.invalid --health-timeout 2 >"$sandbox/rb-undo-kill.log" 2>&1; rc=$?; set -e
check "ROLLBACK resumes the cut-off undo (exit 6: on disk, health not reachable here), pair old-1, nothing left" \
  eval '[[ $rc == 6 ]] && grep -q "RECOVERED ON DISK — PMS old-1, Booking old-1" "$sandbox/rb-undo-kill.log" && untouched_old && no_leftovers && ! compgen -G "$apps/corali-*-backup-*" >/dev/null'

# ── Success ────────────────────────────────────────────────────────────────────────────────────────────────────────
install_ >"$sandbox/i-ok.log" 2>&1 || { tail -40 "$sandbox/i-ok.log" >&2; echo "ASSERTION FAILED: install" >&2; exit 1; }
check "installation: both v206" pair_is v206
check "installation: secrets carried over" grep -q '^PMS_DOCUMENT_KEY=integration-test-key-that-is-never-production$' "$booking/runtime.env"
check "installation: no stage or journal left" no_leftovers
check "installation: nothing in the applications owned by root" bash -c "[[ -z \$(find '$apps' ! -user '$u' -print -quit) ]]"
check "installation: database backup written by the cPanel user" bash -c "[[ \$(stat -c %U '$backups') == '$u' ]] && compgen -G '$backups/corali-postgres-*.dump' >/dev/null"
manifest="$(grep -l '^status=installed$' "$state"/corali-deployment-v206-*.manifest | head -1)"
check "installation: root-only manifest (status=installed) and rollback script" bash -c "[[ -n '$manifest' && \$(stat -c %u '$manifest') == 0 && \$(stat -c %a '$state/ROLLBACK-CPANEL-v206.sh') == 700 ]]"

# A failure after the swap on a v206 → v206 reinstall: undone, pair v206 again.
touch "$apps/POST_SWAP_FAIL"; own "$apps/POST_SWAP_FAIL"
printf 'rollback-preservation-marker\n' >"$pms/rollback-marker"; printf 'rollback-preservation-marker\n' >"$booking/rollback-marker"; own "$pms/rollback-marker" "$booking/rollback-marker"
set +e; install_ --skip-db-backup >"$sandbox/i-post.log" 2>&1; rc=$?; set -e
rm -f "$apps/POST_SWAP_FAIL"
check "post-swap verification failure: undone (exit 1, cause logged, pair v206, markers kept)" \
  eval '[[ $rc == 1 ]] && grep -q "Simulated post-swap verification failure" "$sandbox/i-post.log" && grep -q "both on v206 again" "$sandbox/i-post.log" && pair_is v206 && grep -qx rollback-preservation-marker "$pms/rollback-marker" && grep -qx rollback-preservation-marker "$booking/rollback-marker" && no_leftovers'

# ── Manual rollback (ROLLBACK-CPANEL.sh): sandbox copy accepting the sandbox applications folder ─────────────────────
rollback_copy="$sandbox/ROLLBACK-sandbox.sh"
sed "s#^APPS_RE=.*#APPS_RE='^$apps'#" "$state/ROLLBACK-CPANEL-v206.sh" >"$rollback_copy"
grep -qx "APPS_RE='^$apps'" "$rollback_copy"
journal_left() { compgen -G "$state/*.journal" >/dev/null; }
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
for _ in $(seq 50); do [[ -s "$sandbox/pms.port" && -s "$sandbox/booking.port" ]] && break; sleep 0.1; done
urls=(--pms-url "http://127.0.0.1:$(cat "$sandbox/pms.port")" --booking-url "http://127.0.0.1:$(cat "$sandbox/booking.port")" --health-timeout 4)
rollback() { bash "$rollback_copy" "$manifest" --yes "${urls[@]}"; }
pb="$(grep '^pms_backup=' "$manifest" | cut -d= -f2-)"
bb="$(grep '^booking_backup=' "$manifest" | cut -d= -f2-)"
check "manifest names both backups" bash -c "[[ -d '$pb' && -d '$bb' ]]"
backups_intact() { [[ -d "$pb" && -d "$bb" ]]; }
rb_expect() {  # WHAT RC-TEST PATTERN — after `rollback` (or a custom command in RB) into rb.log
  local what="$1" want="$2" pattern="$3" rc; shift 3
  set +e; "${@:-rollback}" >"$sandbox/rb.log" 2>&1; rc=$?; set -e
  if eval "[[ $rc $want ]]" && grep -q -- "$pattern" "$sandbox/rb.log"; then echo "PASS $what"
  else echo "ASSERTION FAILED: $what (rc=$rc)" >&2; tail -20 "$sandbox/rb.log" >&2; exit 1; fi
}

printf 'NOPE\n' | bash "$rollback_copy" "$manifest" "${urls[@]}" >/dev/null 2>&1 && { echo "ASSERTION FAILED: rollback ran without confirmation" >&2; exit 1; }
check "rollback: nothing without confirmation" pair_is v206
printf 'old-0\n' >"$bb/DEPLOY_VERSION.txt"
rb_expect "rollback: incompatible backup pair refused" "!= 0" "not the same release"
check "rollback: refused → nothing moved" eval 'pair_is v206 && backups_intact'
printf 'old-1\n' >"$bb/DEPLOY_VERSION.txt"
( exec 7>>"$state/corali.lock"; flock 7; exec sleep 60 ) & lockholder=$!; sleep 0.5
rb_expect "rollback: refused while an installation/rollback holds the lock" "!= 0" "an installation or rollback is running"
kill "$lockholder"; wait "$lockholder" 2>/dev/null || true; lockholder=""
cp "$manifest" "$sandbox/user.manifest"; chown "$u" "$sandbox/user.manifest"
rb_expect "rollback: a manifest not written by root is refused" "!= 0" "the manifest must be root's own file" bash "$rollback_copy" "$sandbox/user.manifest" --yes "${urls[@]}"
cp "$manifest" "$sandbox/elsewhere.manifest"
rb_expect "rollback: a manifest outside root's state folder is refused" "!= 0" "the manifest must be one the installer wrote" bash "$rollback_copy" "$sandbox/elsewhere.manifest" --yes "${urls[@]}"
rm -f "$sandbox/elsewhere.manifest"
sed "s#^pms_backup=.*#pms_backup=$apps/../etc#" "$manifest" >"$state/evil.manifest"
rb_expect "rollback: a path outside the applications folder is refused" "!= 0" "unsafe path in manifest" bash "$rollback_copy" "$state/evil.manifest" --yes "${urls[@]}"
rm -f "$state/evil.manifest"
touch "$bb/root-owned-file"
rb_expect "rollback: a backup with a root-owned file is refused" "!= 0" "not owned by $u"
rm -f "$bb/root-owned-file"
rb_expect "rollback: the wrong service at the Booking URL is never «verified»" "!= 0" "ROLLBACK FAILED" bash "$rollback_copy" "$manifest" --yes --pms-url "${urls[1]}" --booking-url "${urls[1]}" --health-timeout 4
check "rollback: wrong service → pair v206, backups intact" eval 'pair_is v206 && backups_intact'
for at in before after-first-switch during-second-switch restart verify; do
  set +e; CORALI_ROLLBACK_FAIL_AT=$at rollback >"$sandbox/rb-$at.log" 2>&1; rc=$?; set -e
  if [[ "$rc" == 1 ]] && grep -q "ROLLBACK FAILED — nothing changed: PMS and Booking are both on v206 again and healthy" "$sandbox/rb-$at.log" \
     && ! grep -q "ROLLBACK VERIFIED" "$sandbox/rb-$at.log" && pair_is v206 && backups_intact && ! journal_left \
     && grep -qx 'rollback-preservation-marker' "$pms/rollback-marker"; then
    echo "Rollback failure injected at «$at»: pair restored to v206, verified healthy, reported FAILED: OK"
  else echo "ASSERTION FAILED: rollback failure at $at (rc=$rc)" >&2; tail -20 "$sandbox/rb-$at.log" >&2; exit 1; fi
done
touch "$bb/HEALTH_BROKEN"; own "$bb/HEALTH_BROKEN"
rb_expect "rollback: restored release failing its health check is undone" "== 1" "did not answer ok with old-1"
rm -f "$bb/HEALTH_BROKEN"
check "rollback: health failure → pair v206" eval 'pair_is v206 && backups_intact'
set +e; CORALI_ROLLBACK_KILL_AT=after-first-switch rollback >/dev/null 2>&1; set -e
check "rollback killed after the first switch: split pair + journal on disk" eval '[[ "$(cat "$pms/DEPLOY_VERSION.txt")" == old-1 && "$(cat "$booking/DEPLOY_VERSION.txt")" == v206 ]] && journal_left'
refused_while_pending() { set +e; install_ --skip-db-backup >"$sandbox/i.log" 2>&1; local rc=$?; set -e; [[ "$rc" != 0 ]] && grep -q "An earlier installation or rollback was interrupted" "$sandbox/i.log" && [[ "$(cat "$pms/DEPLOY_VERSION.txt")" == old-1 && "$(cat "$booking/DEPLOY_VERSION.txt")" == v206 ]]; }
check "an interrupted rollback blocks a new installation (nothing moved)" refused_while_pending
rb_expect "rollback: the next run restores the v206 pair (exit 4, verified)" "== 4" "RECOVERED — PMS and Booking are both on v206 again and healthy"
check "rollback: recovered pair v206, no journal" eval 'pair_is v206 && backups_intact && ! journal_left'
set +e; CORALI_ROLLBACK_KILL_AT=after-first-switch rollback >/dev/null 2>&1; set -e
mkdir "$pb"; own "$pb"
rb_expect "rollback: undo blocked by a folder in the way → exit 5, journal kept" "== 5" "UNDO INCOMPLETE"
check "rollback: journal kept after an incomplete undo" journal_left
rmdir "$pb"
rb_expect "rollback: recovered on the next run" "== 4" "RECOVERED"
check "rollback: recovered pair v206" eval 'pair_is v206 && backups_intact && ! journal_left'
echo "Undo blocked by a folder in the way: journal kept (exit 5), recovered on the next run: OK"
printf 'ROTATED_SECRET=after-install\n' >>"$pms/runtime.env"
rb_expect "rollback: success verified by health" "== 0" "ROLLBACK VERIFIED — PMS and Booking both answer ok with old-1"
check "rollback: old-1 pair, live secrets kept, runtime.env 600, v206 kept aside, result recorded" eval '
  pair_is old-1 && grep -qx "old application" "$pms/app.js" && grep -q "^ROTATED_SECRET=after-install$" "$pms/runtime.env" &&
  [[ "$(stat -c %a "$pms/runtime.env")" == 600 && -f "$pms/runtime.env.at-backup" && -f "$manifest.rollback-result" ]] && ! journal_left &&
  grep -qx v206 "$(ls -d "$pms".rolledback-* | head -1)/DEPLOY_VERSION.txt" && grep -qx v206 "$(ls -d "$booking".rolledback-* | head -1)/DEPLOY_VERSION.txt" &&
  [[ -z "$(find "$apps" ! -user "$u" -print -quit)" ]]'

# ── kill -9 in the middle of an installation's switch: the next install refuses, ROLLBACK finishes the undo ──────────
set +e; CORALI_INSTALL_KILL_AT=after-first-switch install_ --skip-db-backup >"$sandbox/i-kill.log" 2>&1; set -e
check "installer killed mid-switch: split pair + installer journal on disk" eval '[[ "$(cat "$pms/DEPLOY_VERSION.txt")" == v206 && "$(cat "$booking/DEPLOY_VERSION.txt")" == old-1 ]] && compgen -G "$state/install-*.journal" >/dev/null'
expect_killed_refusal() { set +e; install_ --skip-db-backup >"$sandbox/i.log" 2>&1; local rc=$?; set -e; [[ "$rc" != 0 ]] && grep -q "An earlier installation or rollback was interrupted" "$sandbox/i.log"; }
check "after the kill, a new installation is refused until it is undone" expect_killed_refusal
pending="$(grep -l '^status=pending$' "$state"/corali-deployment-v206-*.manifest | head -1)"
rb_expect "ROLLBACK with the interrupted installation's manifest restores the old pair (exit 4)" "== 4" "RECOVERED — PMS and Booking are both on old-1 again and healthy" bash "$rollback_copy" "$pending" --yes "${urls[@]}"
check "interrupted installation undone: old-1 pair, no stage/journal" eval 'pair_is old-1 && grep -qx "old application" "$pms/app.js" && no_leftovers'
rb_expect "the same manifest again: nothing left to undo (exit 0)" "== 0" "nothing of it is left to undo" bash "$rollback_copy" "$pending" --yes "${urls[@]}"

# A pair already split by hand (no journal): the installer refuses to start.
printf 'old-0\n' >"$booking/DEPLOY_VERSION.txt"
expect_split() { set +e; install_ --skip-db-backup >"$sandbox/i.log" 2>&1; local rc=$?; set -e; [[ "$rc" != 0 ]] && grep -q "are not on the same release" "$sandbox/i.log" && no_leftovers; }
check "a split live pair is refused before anything is touched" expect_split
printf 'old-1\n' >"$booking/DEPLOY_VERSION.txt"
echo "Installer success path, automatic rollback path and manual rollback: OK"
