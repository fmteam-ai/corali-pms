#!/usr/bin/env bash
# Corali PMS + Booking rollback to the release a deployment manifest replaced (Red Team RT-03).
#
#   export PATH=/opt/cpanel/ea-nodejs22/bin:$PATH
#   bash /var/lib/corali-rollback/ROLLBACK-CPANEL-v206.sh /var/lib/corali-rollback/corali-deployment-v206-….manifest
#        [--yes] [--pms-url URL --booking-url URL] [--health-timeout SECONDS] [--confirm-in-browser]
#
# Exit codes: 0 rolled back and verified · 1 refused, or failed and undone · 4 an interrupted run (rollback or
# installation) was undone and the pair verified healthy · 5 undo incomplete (journal kept: run again) · 6 an
# interrupted run was undone on disk but /api/health did not confirm it.
#
# • Everything is checked BEFORE anything moves: every path is canonical (realpath, no «..», no symlink, no tab or
#   newline) and sits directly in /home/USER/apps or /home/USER/apps-test; both backups are complete and the SAME
#   version (a compatible pair); the live pair is the one the manifest installed.
# • One installation or rollback at a time: the same root-only lock as INSTALL-CPANEL.sh (/var/lib/corali-rollback).
# • Everything inside the user's home (moves, permissions, restart.txt, reading DEPLOY_VERSION.txt) runs AS the cPanel
#   user without a terminal: a link or file the user planted can never make root read, write or run anything.
# • A manifest of an installation that was interrupted (status=pending) is recovered from the installer's journal.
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
set -euo pipefail
cd /   # never depend on (or be blocked by) the folder the operator is in

manifest="" assume_yes=0 pms_url_arg="" booking_url_arg="" health_timeout=180 browser_confirm=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes) assume_yes=1; shift ;;
    --pms-url) pms_url_arg="${2:-}"; shift 2 ;;
    --booking-url) booking_url_arg="${2:-}"; shift 2 ;;
    --health-timeout) health_timeout="${2:-180}"; shift 2 ;;
    --confirm-in-browser) browser_confirm=1; shift ;;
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

pms_root="$(value pms_root)"; booking_root="$(value booking_root)"
pms_backup="$(value pms_backup)"; booking_backup="$(value booking_backup)"
app_user="$(value app_user)"; installed_version="$(value version)"
pms_url="${pms_url_arg:-$(value pms_url)}"; booking_url="${booking_url_arg:-$(value booking_url)}"

[[ "$health_timeout" =~ ^[0-9]+$ ]] || fail "--health-timeout must be a number of seconds"
status_value="$(value status)"
[[ "$app_user" =~ ^[a-z_][a-z0-9_-]{0,31}$ && "$app_user" != root ]] && id "$app_user" >/dev/null 2>&1 || fail "unknown cPanel user: $app_user"
command -v setsid >/dev/null 2>&1 && command -v runuser >/dev/null 2>&1 && command -v flock >/dev/null 2>&1 || fail "setsid, runuser and flock (util-linux) are required"
# As the cPanel user: no terminal (setsid), a clean environment (root's PATH for node), a time limit (10 min), never
# root's lock (8>&-). Output through FIFOs read by root's own filters (valid UTF-8 only, no control or invisible
# characters, at most 4 KB per line and 4 MB in all), stopped after a short grace once the step has ended: nothing the
# user leaves behind (even in a session of its own, even via ptrace) can read or write root's terminal or keep root
# waiting. Root waits only for the step itself, in the background, so signals reach root at once.
CLEAN_PL='use strict; use warnings; use Encode ();
binmode STDIN; binmode STDOUT; $| = 1;
my ($buf, $in, $out, $cut, $MAXL, $MAXT) = ("", 0, 0, 0, 4096, 4 * 1048576);
my $root = $ENV{CLEAN_ROOT} || 0;
sub alive { return 1 unless $root; return kill(0, $root) ? 1 : 0; }
sub out { my $l = shift; return if $cut || !alive();
  my $s = Encode::decode("UTF-8", $l, Encode::FB_DEFAULT);
  $s =~ s/[\x00-\x08\x0b-\x1e\x7f-\x9f\x{ad}\x{61c}\x{200b}-\x{200f}\x{2028}-\x{202e}\x{2060}-\x{2064}\x{2066}-\x{2069}\x{feff}\x{e0000}-\x{e007f}]//g;
  my $b = Encode::encode("UTF-8", $s);
  if (($out += length $b) > $MAXT) { $cut = 1; print "[output cut]\n"; return; }
  print $b; }
my $rin = ""; vec($rin, fileno(STDIN), 1) = 1;
while (1) {
  my $n = select(my $r = $rin, undef, undef, 1);
  if (!alive()) { exit 0; }
  next if $n <= 0;
  my $got = sysread(STDIN, my $chunk, 65536);
  last unless $got;
  next if $cut;
  $in += $got; if ($in > 4 * $MAXT) { $cut = 1; print "[output cut]\n"; next; }
  $buf .= $chunk;
  while ($buf =~ s/\A([^\n]*\n)//) { out($1) }
  if (length $buf > $MAXL) { out(substr($buf, 0, $MAXL) . "\n"); $buf = ""; }
}
out("$buf\n") if length $buf;'
export CLEAN_ROOT=$$   # the filters stop (print nothing more) once this script has ended
clean() { perl -e "$CLEAN_PL"; }
command -v perl >/dev/null 2>&1 || fail "perl is required"
find /run -maxdepth 1 -name 'corali-rollback.*' -type d -mmin +1440 -exec rm -rf -- {} + 2>/dev/null || true
run_tmp="$(mktemp -d /run/corali-rollback.XXXXXX 2>/dev/null || mktemp -d)"; chmod 700 "$run_tmp"
trap 'rm -rf -- "$run_tmp"' EXIT
app_n=0 rb_pid="" rb_sid=""
# A step still running when root stops: stopped and waited for before the undo looks at the folders (a rename in
# flight has then either happened or not); every recorded session of the user is killed; root's jobs end (bounded).
rb_stop() {
  local f j t
  [[ -z "$rb_pid" ]] || { kill -TERM "$rb_pid" 2>/dev/null; wait "$rb_pid" 2>/dev/null; rb_pid=""; }
  for f in "$run_tmp"/s.*; do [[ -s "$f" ]] && pkill -KILL -u "$app_user" -s "$(tr -dc 0-9 <"$f" | head -c 10)" 2>/dev/null; done
  for j in $(jobs -p); do
    for t in $(seq 100); do kill -0 "$j" 2>/dev/null || break; sleep 0.1; done
    kill -KILL "$j" 2>/dev/null; wait "$j" 2>/dev/null
  done
  return 0
}
as_app() {
  local rc=0 fo fe sid r rd=() p
  app_n=$((app_n + 1)); fo="$run_tmp/o.$app_n.$BASHPID"; fe="$run_tmp/e.$app_n.$BASHPID"; sid="$run_tmp/s.$app_n.$BASHPID"
  mkfifo -m 600 "$fo" "$fe"
  perl -e "$CLEAN_PL" <"$fo" 8>&- & rd=($!)
  perl -e "$CLEAN_PL" <"$fe" >&2 8>&- & rd+=($!)
  timeout -k 5 600 setsid -w sh -c 'echo $$ >"$0"; shift; exec "$@"' "$sid" - runuser -u "$app_user" -- env -i "PATH=$PATH" "HOME=$(getent passwd "$app_user" | cut -d: -f6)" LANG=C.UTF-8 "$@" </dev/null >"$fo" 2>"$fe" 8>&- &
  p=$!; rb_pid=$p rb_sid=$sid; wait "$p" || rc=$?; rb_pid=""
  [[ ! -s "$sid" ]] || pkill -KILL -u "$app_user" -s "$(tr -dc 0-9 <"$sid" | head -c 10)" 2>/dev/null || true
  for r in "${rd[@]}"; do
    for _ in $(seq 50); do kill -0 "$r" 2>/dev/null || break; sleep 0.1; done
    kill -KILL "$r" 2>/dev/null || true; wait "$r" 2>/dev/null || true
  done
  rm -f -- "$fo" "$fe" "$sid"
  return "$rc"
}
version_of() { as_app cat -- "$1/DEPLOY_VERSION.txt" 2>/dev/null | tr -d '\r\n' | head -c 32 || true; }
exists() { [[ -e "$1" || -L "$1" ]]; }   # metadata only
# ── Paths: canonical, directly inside THE APP USER'S /home/USER/apps or apps-test, all four in the same folder ─────
APPS_RE="^/home[0-9]*/${app_user}/apps(-test)?"
safe_path() {
  local p="$1"
  [[ "$p" != *$'\t'* && "$p" != *$'\n'* && "$p" != *"/../"* && "$p" != *"/./"* && "$p" != */.. ]] || return 1
  [[ "$p" =~ ${APPS_RE}/[A-Za-z0-9._-]+$ ]] || return 1
  if [[ -e "$p" || -L "$p" ]]; then [[ ! -L "$p" && "$(realpath -e -- "$p")" == "$p" ]] || return 1; fi
}
pms_stage="$(value pms_stage)"; booking_stage="$(value booking_stage)"; install_journal="$(value install_journal)"
for path_value in "$pms_root" "$booking_root" "$pms_backup" "$booking_backup"; do
  safe_path "$path_value" || fail "unsafe path in manifest: $path_value"
done
stage_re="^${APPS_RE#^}/[.]corali-stage-[A-Za-z0-9._-]+/corali-(pms|booking)$"
for path_value in "$pms_stage" "$booking_stage"; do
  [[ -z "$path_value" || ( "$path_value" =~ $stage_re && "$path_value" != *"/../"* ) ]] || fail "unsafe stage path in manifest: $path_value"
done
apps_dir="$(dirname "$pms_root")"
for path_value in "$booking_root" "$pms_backup" "$booking_backup"; do [[ "$(dirname "$path_value")" == "$apps_dir" ]] || fail "paths are not in one applications folder: $path_value"; done
[[ "$(realpath -e -- "$apps_dir")" == "$apps_dir" ]] || fail "applications folder is not canonical: $apps_dir"

# ── State kept by root, outside the user's home; one rollback at a time; no installer meanwhile ───────────────────
state_dir="${CORALI_ROLLBACK_STATE_DIR:-/var/lib/corali-rollback}"
mkdir -p -m 700 "$state_dir"
root_chain() { local p="$1"; while :; do [[ -d "$p" && ! -L "$p" && -n "$(find "$p" -maxdepth 0 -user root \( ! -perm /022 -o -perm -1000 \) -print)" ]] || return 1; [[ "$p" == / ]] && return 0; p="$(dirname "$p")"; done; }
[[ -z "$(find "$state_dir" -maxdepth 0 \( ! -user root -o -perm /077 \) -print)" ]] && root_chain "$state_dir" || fail "$state_dir must be root's own folder (mode 700, every parent root's)"
[[ "$(dirname "$(realpath -e -- "$manifest")")" == "$(realpath -e -- "$state_dir")" ]] || fail "the manifest must be one the installer wrote in $state_dir"
journal="$state_dir/$(realpath -e -- "$manifest" | sha256sum | cut -c1-32).journal"
exec 8>>"$state_dir/corali.lock"
flock -n 8 || fail "an installation or rollback is running"
# An installation that completed but was cut off before deleting its journal: the journal is stale.
if [[ "$status_value" == installed && -n "$install_journal" && "$install_journal" == "$state_dir"/install-*.journal && -f "$install_journal" && ! -L "$install_journal" ]]; then
  rm -f -- "$install_journal"
  echo "This installation had completed (status=installed); a stale installer journal was removed. Nothing was moved. Run again only if you want to roll back."
  exit 0
fi
# No OTHER interrupted run (another manifest's rollback, another installation) may be pending.
for j in "$state_dir"/*.journal; do
  [[ -e "$j" && "$j" != "$journal" && "$j" != "$install_journal" ]] || continue
  fail "another interrupted installation or rollback is pending ($j): finish that one first (its manifest)"
done

# Only these paths may ever be moved by this manifest's journal.
allowed_move() {
  local p="$1"
  [[ "$p" == "$pms_root" || "$p" == "$pms_backup" || "$p" == "$booking_root" || "$p" == "$booking_backup" ]] && return 0
  [[ -n "$p" && ( "$p" == "$pms_stage" || "$p" == "$booking_stage" ) ]] && return 0
  local re_p re_b
  re_p="$(sed 's/[.]/[.]/g' <<<"$pms_root")"; re_b="$(sed 's/[.]/[.]/g' <<<"$booking_root")"
  [[ "$p" =~ ^($re_p|$re_b)[.]rolledback-[0-9]{8}T[0-9]{6}Z$ ]]
}
safe_mv() {  # FROM TO — a rename by the cPanel user (never into, never over a folder), then verified
  exists "$1" && ! exists "$2" || { echo "cannot move $1 → $2 (source missing or target exists)" >&2; return 1; }
  as_app mv -T -n -- "$1" "$2"
  exists "$2" && ! exists "$1" || { echo "move $1 → $2 did not complete" >&2; return 1; }
}
undo_journal() {  # idempotent: every reversed step is recorded («undone»); the journal is deleted only when all are
  local op from to failures=0 key
  local -A undone=() moved=()
  [[ -f "$journal" ]] || return 0
  while IFS=$'\t' read -r op from to; do
    case "$op" in undone) undone["$from|$to"]=1 ;; done) moved["$from|$to"]=1 ;; esac
  done <"$journal"
  while IFS=$'\t' read -r op from to; do
    key="$from|$to"
    [[ -z "${undone[$key]:-}" ]] || continue
    case "$op" in
      undone) ;;
      env)
        if [[ "$from" == "$pms_root" || "$from" == "$booking_root" ]] && as_app test -f "$from/runtime.env.at-backup" -a ! -L "$from/runtime.env.at-backup"; then
          if as_app mv -f -- "$from/runtime.env.at-backup" "$from/runtime.env"; then printf 'undone\t%s\t%s\n' "$from" "$to" >>"$journal"; sync "$journal" 2>/dev/null; else failures=$((failures + 1)); fi
        fi ;;
      done|start)
        [[ "$op" == done || -z "${moved[$key]:-}" ]] || continue
        if ! allowed_move "$from" || ! allowed_move "$to"; then echo "journal names a path outside this manifest: $from → $to" >&2; failures=$((failures + 1)); continue; fi
        # TO exists, FROM does not → move back. FROM exists and TO does not, or a start without done (the move never
        # happened, whatever is at TO) → nothing to do. Anything else is a conflict: never guessed, counted.
        if exists "$to" && ! exists "$from"; then
          if safe_mv "$to" "$from"; then
            printf 'undone\t%s\t%s\n' "$from" "$to" >>"$journal"; sync "$journal" 2>/dev/null; undone["$key"]=1
            echo "  undone: $(basename "$to") → $(basename "$from")"
          else failures=$((failures + 1)); fi
        elif exists "$from" && { ! exists "$to" || [[ "$op" == start ]]; }; then :
        else echo "  conflict: $(basename "$from") and $(basename "$to") $(exists "$from" && echo both exist || echo are both missing) — do not move folders by hand; send this output" >&2; failures=$((failures + 1))
        fi ;;
      *) echo "unknown journal line" >&2; failures=$((failures + 1)) ;;
    esac
  done < <(tac "$journal")
  if (( failures )); then echo "UNDO INCOMPLETE: $failures step(s) could not be undone — journal kept at $journal" >&2; return 1; fi
  rm -f "$journal"
}
fix_perms() {  # what scripts/fix-cpanel-permissions.sh does, as the user, without running code from the folder
  local dir="$1"
  exists "$dir" && [[ ! -L "$dir" ]] && as_app test -f "$dir/app.js" && as_app test -f "$dir/server.js" || return 1
  as_app find "$dir" -type d -exec chmod 755 {} +
  as_app find "$dir" -type f -exec chmod 644 {} +
  if [[ -d "$dir/scripts" ]]; then as_app find "$dir/scripts" -type f \( -name '*.sh' -o -name '*.mjs' \) -exec chmod 750 {} +; fi
  # Video editor: bundled ffmpeg / ffprobe stay executable.
  local ffdir; for ffdir in "$dir/node_modules/ffmpeg-static" "$dir/node_modules/ffprobe-static/bin"; do
    if [[ -d "$ffdir" && ! -L "$ffdir" ]]; then as_app find "$ffdir" -type f \( -name ffmpeg -o -name ffprobe \) -exec chmod 755 {} +; fi
  done
  as_app sh -c 'f="$1/runtime.env"; [ ! -f "$f" ] || [ -L "$f" ] || chmod 600 "$f"; mkdir -p "$1/tmp"; [ ! -L "$1/tmp/restart.txt" ] || rm -f "$1/tmp/restart.txt"; touch "$1/tmp/restart.txt"' _ "$dir"
}
restart_both() {
  local d rc=0
  for d in "$pms_root" "$booking_root"; do
    if exists "$d" && [[ ! -L "$d" ]]; then
      as_app sh -c 'mkdir -p "$1/tmp" && { [ ! -L "$1/tmp/restart.txt" ] || rm -f "$1/tmp/restart.txt"; } && touch "$1/tmp/restart.txt"' _ "$d" || rc=1
    else rc=1; fi
  done
  return "$rc"
}
healthy() {  # URL SERVICE VERSION → 0 when /api/health says ok with that service and version
  node -e '
    const [url, service, want] = process.argv.slice(1);
    fetch(url.replace(/\/$/, "") + "/api/health", { headers: { "User-Agent": "Mozilla/5.0 (Corali rollback check)" }, signal: AbortSignal.timeout(10_000) })
      .then((r) => r.json()).then((j) => process.exit(j.ok === true && j.service === service && j.version === want ? 0 : 1)).catch(() => process.exit(1));' "$1" "$2" "$3"
}
verify_pair() {  # VERSION → waits until both answer with it (or the operator confirms it in a browser)
  local want="$1" deadline=$((SECONDS + health_timeout)) answer=""
  if [[ "$browser_confirm" == 1 ]]; then
    [[ -t 2 ]] || return 1
    echo "Open in a browser:  $pms_url/api/health   and   $booking_url/api/health" >&2
    echo "Both must show ok, the right service (corali-pms / corali-booking) and version $want." >&2
    read -r -p "Type OK if both are correct, anything else if not: " answer </dev/tty || return 1
    [[ "$answer" == OK ]]; return
  fi
  [[ -n "$pms_url" && -n "$booking_url" ]] || return 1
  while (( SECONDS < deadline )); do
    if healthy "$pms_url" corali-pms "$want" && healthy "$booking_url" corali-booking "$want"; then return 0; fi
    sleep 3
  done
  return 1
}

# ── Interrupted earlier run (this rollback, or the installation itself): restore the pair, then stop ─────────────
recover() {  # JOURNAL WHAT
  journal="$1"
  echo "An earlier $2 with this manifest was interrupted. Restoring the pair that was live before it..."
  undo_journal || { echo "RECOVERY INCOMPLETE — do not move folders by hand; send the output above." >&2; exit 5; }
  if [[ "$2" == installation ]]; then sed -i 's/^status=.*/status=recovered/' "$manifest"; fi
  # An interrupted installation: its stage (the new release, moved back by the undo) is removed, as the user.
  if [[ "$2" == installation && -n "$pms_stage" && "$(dirname "$pms_stage")" == "$(dirname "$booking_stage")" ]]; then
    as_app rm -rf -- "$(dirname "$pms_stage")" || echo "WARN could not remove $(dirname "$pms_stage")" >&2
  fi
  for d in "$pms_root" "$booking_root"; do fix_perms "$d" >/dev/null 2>&1 || true; done
  restart_both || echo "WARN restart.txt could not be written for both applications" >&2
  now_pms="$(version_of "$pms_root")"; now_booking="$(version_of "$booking_root")"
  [[ -n "$now_pms" && "$now_pms" == "$now_booking" ]] || { echo "RECOVERY INCOMPLETE — PMS «$now_pms» and Booking «$now_booking» differ." >&2; exit 5; }
  if [[ -n "$pms_url" && -n "$booking_url" ]] && command -v node >/dev/null 2>&1 && verify_pair "$now_pms"; then
    echo "RECOVERED — PMS and Booking are both on $now_pms again and healthy."
    exit 4
  fi
  echo "RECOVERED ON DISK — PMS $now_pms, Booking $now_booking; /api/health did not confirm it: check the sites." >&2
  exit 6
}
command -v node >/dev/null 2>&1 || fail "node is needed for the health check (export PATH=/opt/cpanel/ea-nodejs22/bin:\$PATH)"
node_bin="$(readlink -f "$(command -v node)")"
[[ -n "$(find "$node_bin" -maxdepth 0 -user root ! -perm /022 -print)" ]] && root_chain "$(dirname "$node_bin")" || fail "node ($node_bin) and its folders must be root's"
[[ ! -f "$journal" ]] || recover "$journal" rollback
case "$status_value" in
  pending|not-switched|rolled-back-by-installer|recovered)
    if [[ -n "$install_journal" ]]; then
      [[ "$install_journal" == "$state_dir"/install-*.journal && ! -L "$install_journal" ]] || fail "unexpected installer journal: $install_journal"
      [[ ! -f "$install_journal" ]] || recover "$install_journal" installation
    fi
    now_pms="$(version_of "$pms_root")"; now_booking="$(version_of "$booking_root")"
    if [[ -n "$now_pms" && "$now_pms" == "$now_booking" ]]; then
      echo "This installation did not complete ($status_value) and nothing of it is left to undo: PMS and Booking are both on $now_pms."
      exit 0
    fi
    echo "This installation did not complete ($status_value), but PMS «$now_pms» and Booking «$now_booking» differ — do not move folders by hand; send this output." >&2
    exit 5 ;;
  ""|installed) ;;
  *) fail "unknown manifest status: $status_value" ;;
esac

# ── Prevalidation: nothing moves until all of this holds ──────────────────────────────────────────────────────────
[[ -n "$pms_url" && -n "$booking_url" ]] || fail "health URLs unknown (old manifest): pass --pms-url and --booking-url"
for d in "$pms_root" "$booking_root"; do [[ -d "$d" ]] || fail "current application missing: $d"; done
for d in "$pms_backup" "$booking_backup"; do
  [[ -d "$d" ]] || fail "backup missing: $d"
  for f in app.js server.js DEPLOY_VERSION.txt runtime.env; do as_app test -s "$d/$f" -a ! -L "$d/$f" || fail "backup incomplete: $d/$f"; done
  foreign="$(timeout 300 find "$d" -xdev ! -user "$app_user" -print -quit 2>/dev/null || true)"
  [[ -z "$foreign" ]] || fail "backup has a file not owned by $app_user (fix it first): $(printf '%s' "$foreign" | clean | head -c 300)"
done
target="$(version_of "$pms_backup")"
[[ -n "$target" && "$target" == "$(version_of "$booking_backup")" ]] || fail "PMS backup ($target) and Booking backup ($(version_of "$booking_backup")) are not the same release"
[[ "$(version_of "$pms_root")" == "$installed_version" && "$(version_of "$booking_root")" == "$installed_version" ]] \
  || fail "the live pair (PMS $(version_of "$pms_root"), Booking $(version_of "$booking_root")) is not the $installed_version this manifest installed"
for d in "$pms_root" "$booking_root"; do as_app test -s "$d/runtime.env" || fail "live runtime.env missing: $d"; done

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
pms_out="$pms_root.rolledback-$timestamp"; booking_out="$booking_root.rolledback-$timestamp"
! exists "$pms_out" && ! exists "$booking_out" || fail "target folder for the replaced release already exists"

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
  set +e   # the undo must run to the end even if the terminal is gone
  trap - EXIT INT TERM HUP QUIT
  trap '' INT TERM HUP QUIT PIPE   # nothing interrupts the undo
  rb_stop
  (( rc != 0 )) || rc=1
  echo >&2
  echo "Rollback step failed (exit $rc). Restoring the pair that was live before..." >&2
  if ! undo_journal >&2; then
    echo "ROLLBACK FAILED AND THE UNDO IS INCOMPLETE — run this script again with the same manifest; if it says UNDO INCOMPLETE again, do not move folders by hand: send the output." >&2
    rm -rf -- "$run_tmp"; exit 5
  fi
  now_pms="$(version_of "$pms_root")"; now_booking="$(version_of "$booking_root")"
  if [[ -z "$now_pms" || "$now_pms" != "$now_booking" ]]; then
    echo "ROLLBACK FAILED AND THE PAIR DIFFERS — PMS «$now_pms», Booking «$now_booking»: do not move folders by hand; send this output." >&2
    rm -rf -- "$run_tmp"; exit 5
  fi
  fix_perms "$pms_root" >/dev/null 2>&1 || true
  fix_perms "$booking_root" >/dev/null 2>&1 || true
  restart_both 2>/dev/null || true
  if verify_pair "$installed_version"; then
    echo "ROLLBACK FAILED — nothing changed: PMS and Booking are both on $installed_version again and healthy." >&2
  else
    echo "ROLLBACK FAILED — PMS and Booking are both on $(version_of "$pms_root")/$(version_of "$booking_root") again, but /api/health did not confirm it: check the sites now." >&2
  fi
  rm -rf -- "$run_tmp"; exit 1
}
trap undo_and_report EXIT
trap 'echo "Interrupted" >&2; exit 130' INT TERM HUP QUIT
: >"$journal"; chmod 600 "$journal"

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
  ! as_app test -L "$live" && ! as_app test -L "$restored/runtime.env" || { echo "runtime.env is a link — refused" >&2; false; }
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

trap '' INT TERM HUP QUIT   # the end: the rollback is verified; only bookkeeping is left
rm -f "$journal"
trap - EXIT
rm -rf -- "$run_tmp"
printf 'rolled_back_at_utc=%s\nrestored_version=%s\nreplaced_kept_at=%s %s\n' "$timestamp" "$target" "$pms_out" "$booking_out" >"$state_dir/$(basename "$manifest").rollback-result"
echo
echo "ROLLBACK VERIFIED — PMS and Booking both answer ok with $target."
echo "The $installed_version release is kept at:"
echo "  $pms_out"
echo "  $booking_out"
echo "The additive database schema was not reverted, preventing loss of newer data (the $target code runs on it)."
