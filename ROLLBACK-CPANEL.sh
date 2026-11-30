#!/usr/bin/env bash
# Corali PMS + Booking rollback to the release a deployment manifest replaced (Red Team RT-03).
#
#   export PATH=/opt/cpanel/ea-nodejs22/bin:$PATH
#   bash ROLLBACK-CPANEL.sh /home/corali/backups/corali-deployment-v206-….manifest [--yes]
#        [--pms-url URL --booking-url URL] [--health-timeout SECONDS]
#
# • Everything is checked BEFORE anything moves: every path is canonical (realpath, no «..», no symlink, no tab or
#   newline) and sits directly in /home/USER/apps or /home/USER/apps-test; both backups are complete and the SAME
#   version (a compatible pair); the live pair is the one the manifest installed.
# • One rollback at a time (flock), and no installer may run meanwhile (the installer's lock folder is held).
# • Every move is `mv -T -n` (never into an existing folder, never over one) and written to a journal kept by root in
#   /var/lib/corali-rollback (not in the user's home). Any error, Ctrl-C or kill → the moves done so far are undone in
#   reverse order, so PMS and Booking always end on the same release. The journal is deleted only when every step was
#   undone. If the machine dies mid-way, running this script again with the same manifest restores the original pair
#   first (only paths of this manifest are ever moved) and stops.
# • Permissions are set by this script itself (it never runs scripts from the user-writable application folders).
# • The live runtime.env (secrets as they are now) is kept; the file the backup had is kept as runtime.env.at-backup.
# • Success is reported ONLY after PMS and Booking /api/health answer ok, with the right service name and the
#   restored version. A failed verification undoes the rollback and reports FAILED.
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
[[ "$(id -u)" == 0 ]] || fail "run as root"
# v206 full review: only a manifest root wrote can be trusted (the installer keeps it in /var/lib/corali-rollback).
[[ ! -L "$manifest" && "$(stat -c %u "$manifest")" == 0 && -z "$(find "$manifest" -perm /022)" ]] || fail "the manifest must be root's own file (not a link, not writable by others): $manifest"
value() { awk -F= -v wanted="$1" '$1==wanted { sub("^[^=]*=", ""); print; exit }' "$manifest"; }
version_of() { tr -d '\r\n' <"$1/DEPLOY_VERSION.txt" 2>/dev/null || true; }

pms_root="$(value pms_root)"; booking_root="$(value booking_root)"
pms_backup="$(value pms_backup)"; booking_backup="$(value booking_backup)"
app_user="$(value app_user)"; installed_version="$(value version)"
pms_url="${pms_url_arg:-$(value pms_url)}"; booking_url="${booking_url_arg:-$(value booking_url)}"

[[ "$app_user" =~ ^[a-z_][a-z0-9_-]*$ ]] && id "$app_user" >/dev/null 2>&1 || fail "unknown cPanel user: $app_user"
# ── Paths: canonical, directly inside THE APP USER'S /home/USER/apps or apps-test, all four in the same folder ─────
APPS_RE="^/home/${app_user}/apps(-test)?"
safe_path() {
  local p="$1"
  [[ "$p" != *$'\t'* && "$p" != *$'\n'* && "$p" != *"/../"* && "$p" != *"/./"* && "$p" != */.. ]] || return 1
  [[ "$p" =~ ${APPS_RE}/[A-Za-z0-9._-]+$ ]] || return 1
  if [[ -e "$p" || -L "$p" ]]; then [[ ! -L "$p" && "$(realpath -e -- "$p")" == "$p" ]] || return 1; fi
}
for path_value in "$pms_root" "$booking_root" "$pms_backup" "$booking_backup"; do
  safe_path "$path_value" || fail "unsafe path in manifest: $path_value"
done
apps_dir="$(dirname "$pms_root")"
for path_value in "$booking_root" "$pms_backup" "$booking_backup"; do [[ "$(dirname "$path_value")" == "$apps_dir" ]] || fail "paths are not in one applications folder: $path_value"; done
[[ "$(realpath -e -- "$apps_dir")" == "$apps_dir" ]] || fail "applications folder is not canonical: $apps_dir"

# ── State kept by root, outside the user's home; one rollback at a time; no installer meanwhile ───────────────────
state_dir="${CORALI_ROLLBACK_STATE_DIR:-/var/lib/corali-rollback}"
mkdir -p -m 700 "$state_dir"
journal="$state_dir/$(realpath -e -- "$manifest" | sha256sum | cut -c1-32).journal"
exec 8>"$state_dir/rollback.lock"
flock -n 8 || fail "another rollback is running"
install_lock="$apps_dir/.corali-v206-install.lock"
held_install_lock=0
release_install_lock() { [[ "$held_install_lock" != 1 ]] || rmdir "$install_lock" 2>/dev/null || true; }
for other in "$apps_dir"/.corali-*-install.lock; do [[ -e "$other" && "$other" != "$install_lock" ]] && fail "an installation is running (or left its lock): $other"; done
if mkdir "$install_lock" 2>/dev/null; then
  held_install_lock=1
elif [[ -f "$journal" ]]; then
  held_install_lock=1   # this manifest's own interrupted rollback (its journal is root's): taken over for the recovery
else
  fail "an installation is running (or left its lock): $install_lock"
fi
trap release_install_lock EXIT

# Only these paths may ever be moved by this manifest's journal.
allowed_move() {
  local p="$1"
  [[ "$p" == "$pms_root" || "$p" == "$pms_backup" || "$p" == "$booking_root" || "$p" == "$booking_backup" ]] && return 0
  local re_p re_b
  re_p="$(sed 's/[.]/[.]/g' <<<"$pms_root")"; re_b="$(sed 's/[.]/[.]/g' <<<"$booking_root")"
  [[ "$p" =~ ^($re_p|$re_b)[.]rolledback-[0-9]{8}T[0-9]{6}Z$ ]]
}
safe_mv() {  # FROM TO — rename only (never into, never over a folder), then verify
  [[ -e "$1" && ! -e "$2" ]] || { echo "cannot move $1 → $2 (source missing or target exists)" >&2; return 1; }
  mv -T -n -- "$1" "$2"
  [[ -e "$2" && ! -e "$1" ]] || { echo "move $1 → $2 did not complete" >&2; return 1; }
}
undo_journal() {  # in this shell; the journal is deleted only when every step was undone
  local op from to failures=0
  [[ -f "$journal" ]] || return 0
  while IFS=$'\t' read -r op from to; do
    case "$op" in
      env)
        if [[ "$from" == "$pms_root" || "$from" == "$booking_root" ]] && [[ -f "$from/runtime.env.at-backup" && ! -L "$from/runtime.env.at-backup" ]]; then
          as_app mv -f -- "$from/runtime.env.at-backup" "$from/runtime.env" || failures=$((failures + 1))
        fi ;;
      done|start)
        if ! allowed_move "$from" || ! allowed_move "$to"; then echo "journal names a path outside this manifest: $from → $to" >&2; failures=$((failures + 1)); continue; fi
        # Expected before the undo: TO exists, FROM does not → move back. FROM exists, TO does not → that move never
        # happened or is already undone. Anything else (both / neither) is a conflict: never guessed, counted.
        if [[ -e "$to" && ! -e "$from" ]]; then
          if safe_mv "$to" "$from"; then echo "  undone: $(basename "$to") → $(basename "$from")"; else failures=$((failures + 1)); fi
        elif [[ -e "$from" && ! -e "$to" ]]; then :
        else echo "  conflict: $(basename "$from") and $(basename "$to") $([[ -e "$from" ]] && echo both exist || echo are both missing)" >&2; failures=$((failures + 1))
        fi ;;
      *) echo "unknown journal line" >&2; failures=$((failures + 1)) ;;
    esac
  done < <(tac "$journal")
  if (( failures )); then echo "UNDO INCOMPLETE: $failures step(s) could not be undone — journal kept at $journal" >&2; return 1; fi
  rm -f "$journal"
}
# File work inside the application folders is done AS the cPanel user (who owns them): a link the user planted can
# only ever reach what the user can already reach — root never chmods, copies or touches through it.
as_app() { runuser -u "$app_user" -- "$@"; }
fix_perms() {  # what scripts/fix-cpanel-permissions.sh does, without running code from the application folder
  local dir="$1" group
  [[ ! -L "$dir" && -f "$dir/app.js" && -f "$dir/server.js" ]] || return 1
  group="$(id -gn "$app_user")"
  chown -R -P "$app_user:$group" "$dir"   # -P: links themselves, never their targets
  as_app find "$dir" -type d -exec chmod 755 {} +
  as_app find "$dir" -type f -exec chmod 644 {} +
  if [[ -d "$dir/scripts" ]]; then as_app find "$dir/scripts" -type f \( -name '*.sh' -o -name '*.mjs' \) -exec chmod 750 {} +; fi
  as_app sh -c 'f="$1/runtime.env"; [ ! -f "$f" ] || [ -L "$f" ] || chmod 600 "$f"; mkdir -p "$1/tmp"; [ ! -L "$1/tmp/restart.txt" ] || rm -f "$1/tmp/restart.txt"; touch "$1/tmp/restart.txt"' _ "$dir"
}
restart_both() { for d in "$pms_root" "$booking_root"; do [[ -d "$d" && ! -L "$d" ]] && as_app sh -c 'mkdir -p "$1/tmp" && { [ ! -L "$1/tmp/restart.txt" ] || rm -f "$1/tmp/restart.txt"; } && touch "$1/tmp/restart.txt"' _ "$d"; done; }
healthy() {  # URL SERVICE VERSION → 0 when /api/health says ok with that service and version
  node -e '
    const [url, service, want] = process.argv.slice(1);
    fetch(url.replace(/\/$/, "") + "/api/health", { headers: { "User-Agent": "Mozilla/5.0 (Corali rollback check)" }, signal: AbortSignal.timeout(10_000) })
      .then((r) => r.json()).then((j) => process.exit(j.ok === true && j.service === service && j.version === want ? 0 : 1)).catch(() => process.exit(1));' "$1" "$2" "$3"
}
verify_pair() {  # VERSION → waits until both answer with it
  local want="$1" deadline=$((SECONDS + health_timeout))
  [[ -n "$pms_url" && -n "$booking_url" ]] || return 1
  while (( SECONDS < deadline )); do
    if healthy "$pms_url" corali-pms "$want" && healthy "$booking_url" corali-booking "$want"; then return 0; fi
    sleep 3
  done
  return 1
}

# ── Interrupted earlier run: restore the pair that was live before it, then stop ───────────────────────────────────
if [[ -f "$journal" ]]; then
  echo "An earlier rollback with this manifest was interrupted. Restoring the pair that was live before it..."
  undo_journal || { echo "RECOVERY INCOMPLETE — fix the folders listed above, then run again." >&2; exit 5; }
  for d in "$pms_root" "$booking_root"; do [[ -d "$d" ]] && fix_perms "$d" >/dev/null 2>&1 || true; done
  restart_both
  now_pms="$(version_of "$pms_root")"; now_booking="$(version_of "$booking_root")"
  [[ -n "$now_pms" && "$now_pms" == "$now_booking" ]] || { echo "RECOVERY INCOMPLETE — PMS «$now_pms» and Booking «$now_booking» differ." >&2; exit 5; }
  if command -v node >/dev/null 2>&1 && verify_pair "$now_pms"; then
    echo "RECOVERED — PMS and Booking are both on $now_pms again and healthy. Run the rollback again if still needed."
  else
    echo "RECOVERED ON DISK — PMS $now_pms, Booking $now_booking; /api/health did not confirm it: check the sites." >&2
  fi
  exit 4
fi

# ── Prevalidation: nothing moves until all of this holds ──────────────────────────────────────────────────────────
[[ -n "$pms_url" && -n "$booking_url" ]] || fail "health URLs unknown (old manifest): pass --pms-url and --booking-url"
command -v node >/dev/null 2>&1 || fail "node is needed for the health check (export PATH=/opt/cpanel/ea-nodejs22/bin:\$PATH)"
for d in "$pms_root" "$booking_root"; do [[ -d "$d" ]] || fail "current application missing: $d"; done
for d in "$pms_backup" "$booking_backup"; do
  [[ -d "$d" ]] || fail "backup missing: $d"
  for f in app.js server.js DEPLOY_VERSION.txt; do [[ -s "$d/$f" ]] || fail "backup incomplete: $d/$f"; done
  [[ -s "$d/runtime.env" ]] || fail "backup runtime.env missing: $d"
done
target="$(version_of "$pms_backup")"
[[ -n "$target" && "$target" == "$(version_of "$booking_backup")" ]] || fail "PMS backup ($target) and Booking backup ($(version_of "$booking_backup")) are not the same release"
[[ "$(version_of "$pms_root")" == "$installed_version" && "$(version_of "$booking_root")" == "$installed_version" ]] \
  || fail "the live pair (PMS $(version_of "$pms_root"), Booking $(version_of "$booking_root")) is not the $installed_version this manifest installed"
for d in "$pms_root" "$booking_root"; do [[ -s "$d/runtime.env" ]] || fail "live runtime.env missing: $d"; done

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
jmv() { printf 'start\t%s\t%s\n' "$1" "$2" >>"$journal"; sync "$journal" 2>/dev/null || true; safe_mv "$1" "$2"; printf 'done\t%s\t%s\n' "$1" "$2" >>"$journal"; }
undo_and_report() {
  local rc=$?
  trap - ERR INT TERM HUP
  echo >&2
  echo "Rollback step failed (exit $rc). Restoring the pair that was live before..." >&2
  if ! undo_journal >&2; then
    echo "ROLLBACK FAILED AND THE UNDO IS INCOMPLETE — run this script again with the same manifest to finish it." >&2
    exit 5
  fi
  fix_perms "$pms_root" >/dev/null 2>&1 || true
  fix_perms "$booking_root" >/dev/null 2>&1 || true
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
  [[ ! -L "$live" && ! -L "$restored/runtime.env" ]] || { echo "runtime.env is a link — refused" >&2; false; }
  if ! as_app cmp -s "$live" "$restored/runtime.env"; then
    printf 'env\t%s\t-\n' "$restored" >>"$journal"
    as_app cp -p -- "$restored/runtime.env" "$restored/runtime.env.at-backup"
    as_app sh -c 'cp -- "$1" "$2.tmp" && chmod 600 "$2.tmp" && mv -f -- "$2.tmp" "$2"' _ "$live" "$restored/runtime.env"
  fi
done
fix_perms "$pms_root"
fix_perms "$booking_root"
inject restart
restart_both
echo "Waiting for PMS and Booking to answer with $target (up to ${health_timeout}s)..."
inject verify
verify_pair "$target" || { echo "Health check: PMS or Booking did not answer ok with $target" >&2; false; }

trap - ERR INT TERM HUP
rm -f "$journal"
printf 'rolled_back_at_utc=%s\nrestored_version=%s\nreplaced_kept_at=%s %s\n' "$timestamp" "$target" "$pms_out" "$booking_out" >"$state_dir/$(basename "$manifest").rollback-result"
echo
echo "ROLLBACK VERIFIED — PMS and Booking both answer ok with $target."
echo "The $installed_version release is kept at:"
echo "  $pms_out"
echo "  $booking_out"
echo "The additive database schema was not reverted, preventing loss of newer data (the $target code runs on it)."
