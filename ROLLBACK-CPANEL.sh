#!/usr/bin/env bash
# Corali PMS + Booking rollback to the release a deployment manifest replaced (Red Team RT-03).
#
#   bash ROLLBACK-CPANEL.sh /home/corali/backups/corali-deployment-v206-….manifest [--yes]
#        [--pms-url URL --booking-url URL] [--health-timeout SECONDS]
#
# • Everything is checked BEFORE anything moves: the manifest, both backups (app, server, runtime.env, version,
#   scripts), that PMS and Booking backups are the SAME version (a compatible pair) and that the live pair is the one
#   the manifest installed.
# • Every filesystem step is written to a journal before and after it runs. Any error, Ctrl-C or kill → the steps
#   done so far are undone in reverse order, so PMS and Booking always end on the same release. If the machine dies
#   mid-way, running this script again with the same manifest finds the journal, restores the original pair first and
#   stops (then run it again for the rollback).
# • The live runtime.env (secrets as they are now) is kept: the restored release gets the current file; the file it
#   had at install time is kept beside it as runtime.env.at-backup.
# • Success is reported ONLY after both /api/health answer ok with the restored version. A failed verification
#   undoes the rollback (the pair that was live before stays live) and reports FAILED.
# • The database is not touched: v206 migrations are additive and the v204 code runs on the v206 schema (tested).
# Test-only failure injection: CORALI_ROLLBACK_FAIL_AT=before|after-first-switch|during-second-switch|restart|verify,
# CORALI_ROLLBACK_KILL_AT=<same> (simulates the machine dying: no cleanup runs).
set -Eeuo pipefail

manifest="" assume_yes=0 pms_url_arg="" booking_url_arg="" health_timeout=180
while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes) assume_yes=1; shift ;;
    --pms-url) pms_url_arg="${2:-}"; shift 2 ;;
    --booking-url) booking_url_arg="${2:-}"; shift 2 ;;
    --health-timeout) health_timeout="${2:-180}"; shift 2 ;;
    -*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) manifest="$1"; shift ;;
  esac
done
[[ -n "$manifest" && -f "$manifest" ]] || { echo "Usage: bash ROLLBACK-CPANEL.sh /absolute/deployment.manifest [--yes]" >&2; exit 2; }
[[ "$manifest" == /* ]] || { echo "Manifest path must be absolute" >&2; exit 2; }
fail() { echo "ROLLBACK REFUSED: $*" >&2; exit 1; }
value() { awk -F= -v wanted="$1" '$1==wanted { sub("^[^=]*=", ""); print; exit }' "$manifest"; }
version_of() { tr -d '\r\n' <"$1/DEPLOY_VERSION.txt" 2>/dev/null || true; }

pms_root="$(value pms_root)"; booking_root="$(value booking_root)"
pms_backup="$(value pms_backup)"; booking_backup="$(value booking_backup)"
app_user="$(value app_user)"; installed_version="$(value version)"
pms_url="${pms_url_arg:-$(value pms_url)}"; booking_url="${booking_url_arg:-$(value booking_url)}"
journal="$manifest.rollback-journal"

# ── Interrupted earlier run: restore the pair that was live before it, then stop ───────────────────────────────────
undo_journal() {
  local line op from to
  [[ -f "$journal" ]] || return 0
  # Undo completed moves in reverse order («done mv FROM TO» → move TO back to FROM); a move only «started» is undone
  # if its destination exists and its source does not.
  tac "$journal" | while IFS=$'\t' read -r op from to; do
    case "$op" in
      done|start)
        if [[ -e "$to" && ! -e "$from" ]]; then mv "$to" "$from"; echo "  undone: $(basename "$to") → $(basename "$from")"; fi ;;
      env)
        # «env DIR» — the live runtime.env was put into DIR; put back the file it had.
        [[ -f "$from/runtime.env.at-backup" ]] && mv -f "$from/runtime.env.at-backup" "$from/runtime.env" ;;
    esac
  done
  rm -f "$journal"
}

if [[ -f "$journal" ]]; then
  echo "An earlier rollback with this manifest was interrupted. Restoring the pair that was live before it..."
  undo_journal
  for root in "$pms_root" "$booking_root"; do touch "$root/tmp/restart.txt" 2>/dev/null || true; done
  echo "RECOVERED — PMS $(version_of "$pms_root"), Booking $(version_of "$booking_root") are live again. Run the rollback again if still needed."
  exit 4
fi

# ── Prevalidation: nothing moves until all of this holds ──────────────────────────────────────────────────────────
for path_value in "$pms_root" "$booking_root" "$pms_backup" "$booking_backup"; do
  # The isolated test environment (/home/USER/apps-test/…) can be rolled back too, for a rollback drill.
  [[ "$path_value" == /home/*/apps/* || "$path_value" == /home/*/apps-test/* ]] || fail "unsafe path in manifest: $path_value"
done
id "$app_user" >/dev/null 2>&1 || fail "unknown cPanel user: $app_user"
[[ -n "$pms_url" && -n "$booking_url" ]] || fail "health URLs unknown (old manifest): pass --pms-url and --booking-url"
for d in "$pms_root" "$booking_root"; do [[ -d "$d" ]] || fail "current application missing: $d"; done
for d in "$pms_backup" "$booking_backup"; do
  [[ -d "$d" ]] || fail "backup missing: $d"
  for f in app.js server.js DEPLOY_VERSION.txt scripts/fix-cpanel-permissions.sh; do [[ -s "$d/$f" ]] || fail "backup incomplete: $d/$f"; done
  [[ -s "$d/runtime.env" ]] || fail "backup runtime.env missing: $d"
done
target="$(version_of "$pms_backup")"
[[ -n "$target" && "$target" == "$(version_of "$booking_backup")" ]] || fail "PMS backup ($target) and Booking backup ($(version_of "$booking_backup")) are not the same release"
[[ "$(version_of "$pms_root")" == "$installed_version" && "$(version_of "$booking_root")" == "$installed_version" ]] \
  || fail "the live pair (PMS $(version_of "$pms_root"), Booking $(version_of "$booking_root")) is not the $installed_version this manifest installed"
for d in "$pms_root" "$booking_root"; do [[ -s "$d/runtime.env" ]] || fail "live runtime.env missing: $d"; done
command -v node >/dev/null 2>&1 || fail "node is needed for the health check (export PATH=/opt/cpanel/ea-nodejs22/bin:\$PATH)"

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
pms_out="$pms_root.rolledback-$timestamp"; booking_out="$booking_root.rolledback-$timestamp"
[[ ! -e "$pms_out" && ! -e "$booking_out" ]] || fail "target folder for the replaced release already exists"

echo "Rollback of PMS + Booking: $installed_version → $target"
echo "  PMS:     $pms_root  ←  $pms_backup"
echo "  Booking: $booking_root  ←  $booking_backup"
echo "  The $installed_version release is kept aside as *.rolledback-$timestamp. The database is not changed."
if [[ "$assume_yes" != 1 ]]; then
  read -r -p "Type ROLLBACK to continue: " confirmation
  [[ "$confirmation" == "ROLLBACK" ]] || { echo "Rollback cancelled"; exit 1; }
fi

# ── Journaled switch, undone on any failure ───────────────────────────────────────────────────────────────────────
inject() {
  [[ "${CORALI_ROLLBACK_KILL_AT:-}" != "$1" ]] || kill -9 $$
  [[ "${CORALI_ROLLBACK_FAIL_AT:-}" != "$1" ]] || { echo "INJECTED_FAILURE $1" >&2; return 1; }
}
jmv() { printf 'start\t%s\t%s\n' "$1" "$2" >>"$journal"; sync "$journal" 2>/dev/null || true; mv "$1" "$2"; printf 'done\t%s\t%s\n' "$1" "$2" >>"$journal"; }
restart_both() { mkdir -p "$pms_root/tmp" "$booking_root/tmp"; touch "$pms_root/tmp/restart.txt" "$booking_root/tmp/restart.txt"; }
healthy() {  # URL VERSION → 0 when /api/health says ok with that version (browser-like agent: ModSecurity blocks curl)
  node -e '
    const [url, want] = process.argv.slice(1);
    fetch(url.replace(/\/$/, "") + "/api/health", { headers: { "User-Agent": "Mozilla/5.0 (Corali rollback check)" }, signal: AbortSignal.timeout(10_000) })
      .then((r) => r.json()).then((j) => process.exit(j.ok === true && j.version === want ? 0 : 1)).catch(() => process.exit(1));' "$1" "$2"
}
verify_pair() {  # VERSION → waits until both answer with it
  local want="$1" deadline=$((SECONDS + health_timeout))
  while (( SECONDS < deadline )); do
    if healthy "$pms_url" "$want" && healthy "$booking_url" "$want"; then return 0; fi
    sleep 3
  done
  return 1
}
undo_and_report() {
  local rc=$?
  trap - ERR INT TERM HUP
  echo >&2
  echo "Rollback step failed (exit $rc). Restoring the pair that was live before..." >&2
  undo_journal >&2 || true
  bash "$pms_root/scripts/fix-cpanel-permissions.sh" "$pms_root" "$app_user" >/dev/null 2>&1 || true
  bash "$booking_root/scripts/fix-cpanel-permissions.sh" "$booking_root" "$app_user" >/dev/null 2>&1 || true
  restart_both 2>/dev/null || true
  if verify_pair "$installed_version"; then
    echo "ROLLBACK FAILED — nothing changed: PMS and Booking are both on $installed_version again and healthy." >&2
  else
    echo "ROLLBACK FAILED — PMS and Booking are both on $(version_of "$pms_root")/$(version_of "$booking_root") again, but /api/health did not confirm it: check the sites now." >&2
  fi
  exit 1
}
trap undo_and_report ERR INT TERM HUP
: >"$journal"

inject before
jmv "$pms_root" "$pms_out"
jmv "$pms_backup" "$pms_root"
inject after-first-switch
jmv "$booking_root" "$booking_out"
inject during-second-switch
jmv "$booking_backup" "$booking_root"
# Keep the secrets as they are now: the live runtime.env goes into the restored release.
for pair in "$pms_out:$pms_root" "$booking_out:$booking_root"; do
  live="${pair%%:*}/runtime.env"; restored="${pair#*:}"
  if ! cmp -s "$live" "$restored/runtime.env"; then
    printf 'env\t%s\t-\n' "$restored" >>"$journal"
    cp -p "$restored/runtime.env" "$restored/runtime.env.at-backup"
    install -m 600 "$live" "$restored/runtime.env"
  fi
done
bash "$pms_root/scripts/fix-cpanel-permissions.sh" "$pms_root" "$app_user" >/dev/null
bash "$booking_root/scripts/fix-cpanel-permissions.sh" "$booking_root" "$app_user" >/dev/null
inject restart
restart_both
echo "Waiting for PMS and Booking to answer with $target (up to ${health_timeout}s)..."
inject verify
verify_pair "$target" || { echo "Health check: PMS or Booking did not answer ok with $target" >&2; false; }

trap - ERR INT TERM HUP
rm -f "$journal"
printf 'rolled_back_at_utc=%s\nrestored_version=%s\nreplaced_kept_at=%s %s\n' "$timestamp" "$target" "$pms_out" "$booking_out" >"$manifest.rollback-result"
echo
echo "ROLLBACK VERIFIED — PMS and Booking both answer ok with $target."
echo "The $installed_version release is kept at:"
echo "  $pms_out"
echo "  $booking_out"
echo "The additive database schema was not reverted, preventing loss of newer data (the $target code runs on it)."
