#!/usr/bin/env bash
# Hotel Corali v207 — cPanel installer (PMS + Booking as one pair). Run as root from the release folder that root
# extracted (e.g. /opt/corali-release/v207-<sha8>); see DEPLOY-CPANEL.md.
#
# Trust model (v206 review round 3):
# • Root runs ONLY this release's own code, from a folder whose every parent up to / is root's and not writable by
#   others, and whose files are exactly the QA-tested ones (RELEASE-EVIDENCE.json, nothing added).
# • Everything that touches the cPanel user's folders, files or settings (runtime.env, the database, the stages, the
#   swap, restart.txt, backups) runs AS that user, without a terminal (setsid) and with a clean environment: the
#   user's own files can never make root run code, follow a link or write somewhere.
# • The stages are prepared next to the applications (same filesystem → every switch is a rename, never a copy).
# • Every switch is written to a journal kept by root before it happens; any failure, Ctrl-C or kill undoes them in
#   reverse order, so PMS and Booking always end on the same release. After a crash, ROLLBACK-CPANEL-v206.sh (kept
#   by root in /var/lib/corali-rollback) finishes the undo from the same journal.
# Test-only: CORALI_INSTALL_FAIL_AT / CORALI_INSTALL_KILL_AT / CORALI_INSTALL_PAUSE_AT (waits 60 s, for a signal) =
# after-first-switch | after-second-switch | verify; CORALI_INSTALL_KILL_IN_UNDO=1 (dies after the first undone step).
set -euo pipefail

VERSION="v207"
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
Hotel Corali v207 — automatic cPanel installer (run as root)

Usage:
  bash /opt/corali-release/v207-XXXXXXXX/INSTALL-CPANEL.sh [options]

Options:
  --pms-root PATH       Active PMS root (default /home/corali/apps/corali-pms)
  --booking-root PATH   Active booking root (default /home/corali/apps/corali-booking)
  --user USER           cPanel Unix user (default corali)
  --pms-url URL         PMS public origin
  --booking-url URL     Booking public origin
  --backup-dir PATH     Database backup folder, written by the cPanel user (default /home/USER/backups)
  --yes                 Non-interactive confirmation
  --skip-db-backup      Skip pg_dump only when an external DB backup already exists
  --accept-uncertified-providers  Install although the package's external providers were not certified in sandbox
  --help                Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in --pms-root|--booking-root|--user|--pms-url|--booking-url|--backup-dir) [[ $# -ge 2 && -n "$2" ]] || { echo "Option $1 needs a value" >&2; usage >&2; exit 2; } ;; esac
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
[[ "$(id -u)" == 0 ]] || fail "Run as root"
command -v setsid >/dev/null 2>&1 && command -v runuser >/dev/null 2>&1 && command -v flock >/dev/null 2>&1 || fail "setsid, runuser and flock (util-linux) are required"
command -v node >/dev/null 2>&1 || fail "Node.js is not available (export PATH=/opt/cpanel/ea-nodejs22/bin:\$PATH)"
command -v tar >/dev/null 2>&1 || fail "tar is not available"

# ── The release: root's own, every parent too, exactly the QA-tested files ───────────────────────────────────────
release_dir="$(cd "$(dirname "$0")" && pwd -P)"
cd /   # never depend on (or be blocked by) the folder the operator is in
root_chain() {  # DIR → every folder from DIR up to / is root's and not writable by others (sticky root folders ok)
  local p="$1"
  while :; do
    [[ -d "$p" && ! -L "$p" ]] || return 1
    [[ -n "$(find "$p" -maxdepth 0 -user root \( ! -perm /022 -o -perm -1000 \) -print)" ]] || { echo "$p" >&2; return 1; }
    [[ "$p" == / ]] && return 0
    p="$(dirname "$p")"
  done
}
root_chain "$release_dir" 2>/dev/null || fail "The release folder and every folder above it must be owned by root and not writable by others: extract it as root into e.g. /opt/corali-release/$VERSION-<sha8>"
[[ -z "$(find "$release_dir" -maxdepth 0 -perm /022 -print)" ]] || fail "The release folder must not be writable by others"
bad_file="$(find "$release_dir" \( ! -user root -o -perm /022 \) -not -type l -print -quit)"
[[ -z "$bad_file" ]] || fail "Release file not owned by root or writable by others: $bad_file"
[[ -f "$release_dir/DEPLOY_VERSION.txt" && "$(tr -d '\r\n' < "$release_dir/DEPLOY_VERSION.txt")" == "$VERSION" ]] || fail "This installer requires the extracted $VERSION release"
node_bin="$(readlink -f "$(command -v node)")"
node_dir="$(dirname "$node_bin")"
[[ -n "$(find "$node_bin" -maxdepth 0 -user root ! -perm /022 -print)" ]] && root_chain "$node_dir" 2>/dev/null || fail "node ($node_bin) and its folders must be root's and not writable by others"
node_major="$("$node_bin" -p 'Number(process.versions.node.split(".")[0])')"
[[ "$node_major" =~ ^[0-9]+$ ]] && (( node_major >= 22 )) || fail "Node.js 22 or newer is required"
"$node_bin" "$release_dir/scripts/post-install-check.mjs" "$release_dir" "$VERSION" --require-evidence --strict-release --no-db --skip-acceptance >/dev/null \
  || fail "The release files are not exactly the ones the release QA tested (RELEASE-EVIDENCE.json): changed, missing or added files"

# ── The cPanel user and its applications ──────────────────────────────────────────────────────────────────────────
[[ "$app_user" =~ ^[a-z_][a-z0-9_-]{0,31}$ && "$app_user" != root ]] && id "$app_user" >/dev/null 2>&1 || fail "Unknown or invalid cPanel user: $app_user"
app_group="$(id -gn "$app_user")"
app_home="$(getent passwd "$app_user" | cut -d: -f6)"
[[ -n "$app_home" && -d "$app_home" ]] || fail "No home folder for $app_user"
for p in "$pms_root" "$booking_root"; do
  [[ "$p" == /* && "$p" != *$'\n'* && "$p" != *$'\t'* ]] || fail "Application roots must be absolute paths"
  [[ -d "$p" && ! -L "$p" && "$(realpath -e -- "$p")" == "$p" ]] || fail "Application root missing, a link, or not canonical: $p"
  [[ "$(stat -c %U "$p")" == "$app_user" ]] || fail "Application root not owned by $app_user: $p"
done
[[ "$pms_root" != "$booking_root" ]] || fail "PMS and booking roots must be different"
apps_dir="$(dirname "$pms_root")"
[[ "$(dirname "$booking_root")" == "$apps_dir" ]] || fail "Both application roots must have the same parent directory"
# The same rule as ROLLBACK-CPANEL.sh, so every installation can be rolled back.
APPS_RE="^/home[0-9]*/${app_user}/apps(-test)?"
[[ "$apps_dir" =~ ${APPS_RE}$ ]] || fail "The applications folder must be /home/$app_user/apps or /home/$app_user/apps-test (canonical): $apps_dir"
[[ "$(stat -c %U "$apps_dir")" == "$app_user" ]] || fail "The applications folder must belong to $app_user: $apps_dir"
case "$release_dir/" in "$apps_dir"/*|"$app_home"/*) fail "Extract the release outside the cPanel user's home (e.g. /opt/corali-release)" ;; esac
backup_dir="${backup_dir:-$app_home/backups}"
[[ "$backup_dir" == /* ]] || fail "Backup directory must be an absolute path"

# As the cPanel user: no terminal (setsid → nothing can type into root's), a clean environment, root's node first.
APP_ENV=(env -i "PATH=$node_dir:$PATH" "HOME=$app_home" LANG=C.UTF-8)
# The user's processes:
# • never get root's terminal: no controlling terminal (setsid), stdin /dev/null or a pipe, output through FIFOs read by
#   root's own filters (terminal control characters, C0 and UTF-8 C1, removed), and those readers are stopped after a
#   short grace once the step has ended: nothing a step leaves behind (even in a session of its own) can read what
#   root types, write to root's screen, or keep root waiting;
# • never hold root's lock (9>&-);
# • have a time limit (APP_T seconds, default 600; timeout kills them); root waits only for the step itself, in the
#   background, so Ctrl-C / SIGTERM reach root at once; whatever remains of the step's session is killed afterwards.
# Output of user processes / database text for root's terminal: valid UTF-8 only, no control characters (C0, C1, DEL),
# no invisible direction/zero-width characters, streamed line by line, at most 4 KB per line and 4 MB in all.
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
command -v perl >/dev/null 2>&1 || { echo "perl is required" >&2; exit 2; }
find /run -maxdepth 1 -name 'corali-install.*' -type d -mmin +1440 -exec rm -rf -- {} + 2>/dev/null || true
run_tmp="$(mktemp -d /run/corali-install.XXXXXX 2>/dev/null || mktemp -d)"; chmod 700 "$run_tmp"
trap 'rm -rf -- "$run_tmp"' EXIT   # replaced by the full handler once the installation starts
app_n=0 app_pid="" app_sid=""
_app_end() {  # stop what is left of the current step: its session (only the app user's processes), then the readers
  local r
  if [[ -n "$app_sid" && -s "$app_sid" ]]; then pkill -KILL -u "$app_user" -s "$(tr -dc 0-9 <"$app_sid" | head -c 10)" 2>/dev/null || true; fi
  [[ -z "$app_sid" ]] || rm -f -- "$app_sid"
  for r in "${app_readers[@]:-}"; do
    [[ -n "$r" ]] || continue
    for _ in $(seq 50); do kill -0 "$r" 2>/dev/null || break; sleep 0.1; done   # up to 5 s to print the last lines
    kill -KILL "$r" 2>/dev/null || true; wait "$r" 2>/dev/null || true
  done
  app_readers=() app_pid="" app_sid=""
}
_app() {  # KEEP_STDIN CMD... (as the cPanel user)
  local keep="$1" t="${APP_T:-600}" rc=0 fo fe; shift
  app_n=$((app_n + 1)); fo="$run_tmp/o.$app_n"; fe="$run_tmp/e.$app_n"; app_sid="$run_tmp/s.$app_n"
  mkfifo -m 600 "$fo" "$fe"
  perl -e "$CLEAN_PL" <"$fo" 9>&- & app_readers=($!)
  perl -e "$CLEAN_PL" <"$fe" >&2 9>&- & app_readers+=($!)
  if [[ "$keep" == 1 ]]; then
    timeout -k 5 "$t" setsid -w sh -c 'echo $$ >"$0"; shift; exec "$@"' "$app_sid" - runuser -u "$app_user" -- "${APP_ENV[@]}" "$@" <&0 >"$fo" 2>"$fe" 9>&- &
  else
    timeout -k 5 "$t" setsid -w sh -c 'echo $$ >"$0"; shift; exec "$@"' "$app_sid" - runuser -u "$app_user" -- "${APP_ENV[@]}" "$@" </dev/null >"$fo" 2>"$fe" 9>&- &
  fi
  app_pid=$!; wait "$app_pid" || rc=$?; app_pid=""
  rm -f -- "$fo" "$fe"
  _app_end
  return "$rc"
}
app_readers=()
as_app() { _app 0 "$@"; }
as_app_in() { _app 1 "$@"; }   # keeps stdin (a pipe from root)
# A step still running when root stops (signal): stopped and waited for before anything else (e.g. an undo) looks at
# the folders — a rename in flight has then either happened or not.
stop_step() {
  local f
  [[ -z "$app_pid" ]] || { kill -TERM "$app_pid" 2>/dev/null; wait "$app_pid" 2>/dev/null; app_pid=""; }
  _app_end
  # Steps started from a subshell (a pipeline, «$(…)»), or in the instant before their PID was known: their sessions are
  # recorded too — killed, then every remaining job of root is waited for (a rename in flight has then ended).
  for f in "$run_tmp"/s.*; do [[ -s "$f" ]] && pkill -KILL -u "$app_user" -s "$(tr -dc 0-9 <"$f" | head -c 10)" 2>/dev/null; done
  local j t
  for j in $(jobs -p); do   # bounded: a job that does not end within 10 s is killed
    for t in $(seq 100); do kill -0 "$j" 2>/dev/null || break; sleep 0.1; done
    kill -KILL "$j" 2>/dev/null; wait "$j" 2>/dev/null
  done
  return 0
}
version_of() { APP_T=30 as_app cat -- "$1/DEPLOY_VERSION.txt" 2>/dev/null | tr -d '\r\n' | head -c 32 || true; }

as_app test -s "$pms_root/app.js" || fail "Active PMS application not found: $pms_root"
as_app test -s "$booking_root/app.js" || fail "Active booking application not found: $booking_root"
as_app test -s "$pms_root/runtime.env" || fail "PMS runtime.env is missing or empty"
as_app test -s "$booking_root/runtime.env" || fail "Booking runtime.env is missing or empty"
# Every file of the live applications must be the user's: they become the backups, and the rollback refuses a backup
# with a file of another owner (checked now, not discovered when a rollback is needed).
foreign="$(timeout 300 find "$pms_root" "$booking_root" -xdev ! -user "$app_user" -print -quit 2>/dev/null || true)"
[[ -z "$foreign" ]] || fail "A file of the live applications is not owned by $app_user (a rollback would refuse it later) — nothing was changed; send this message: $(printf '%s' "$foreign" | clean | head -c 300)"
# PMS_DOCUMENT_KEY must be the same in both (read as the user; only compared, never printed).
key_of() { APP_T=30 as_app awk '{ sub(/\r$/, "") } /^[[:space:]]*PMS_DOCUMENT_KEY=/ { sub(/^[[:space:]]*PMS_DOCUMENT_KEY=/, ""); print; exit }' "$1/runtime.env" | sha256sum | cut -c1-64; }
empty_hash="$(printf '' | sha256sum | cut -c1-64)"
pms_key="$(key_of "$pms_root")"; booking_key="$(key_of "$booking_root")"
[[ "$pms_key" != "$empty_hash" ]] || fail "PMS_DOCUMENT_KEY is missing from PMS runtime.env"
[[ "$booking_key" != "$empty_hash" ]] || fail "PMS_DOCUMENT_KEY is missing from booking runtime.env"
[[ "$pms_key" == "$booking_key" ]] || fail "PMS and booking PMS_DOCUMENT_KEY values do not match"
unset pms_key booking_key

# ── Root's state: lock, journals, manifests, the rollback script (never in the user's home) ──────────────────────
state_dir="${CORALI_ROLLBACK_STATE_DIR:-/var/lib/corali-rollback}"
mkdir -p -m 700 -- "$state_dir"
root_chain "$state_dir" 2>/dev/null && [[ -z "$(find "$state_dir" -maxdepth 0 -perm /077 -print)" ]] || fail "$state_dir must be root's own folder (mode 700)"

timestamp="$(date -u +%Y%m%dT%H%M%SZ)-$$"
stage_dir="$apps_dir/.corali-stage-$VERSION-$timestamp"
pms_stage="$stage_dir/corali-pms"
booking_stage="$stage_dir/corali-booking"
pms_backup="$apps_dir/corali-pms-backup-$timestamp"
booking_backup="$apps_dir/corali-booking-backup-$timestamp"
database_backup="$backup_dir/corali-postgres-$timestamp.dump"
manifest="$state_dir/corali-deployment-$VERSION-$timestamp.manifest"
journal="$state_dir/install-$VERSION-$timestamp.journal"
rollback_script="$state_dir/ROLLBACK-CPANEL-$VERSION.sh"

echo
echo "Hotel Corali automatic cPanel installation — $VERSION"
echo "Release:       $release_dir"
echo "PMS root:      $pms_root"
echo "Booking root:  $booking_root"
echo "cPanel user:   $app_user"
echo "PMS URL:       $pms_url"
echo "Booking URL:   $booking_url"
echo "Backup path:   $backup_dir"
echo "DB backup:     $([[ "$skip_db_backup" == 1 ]] && echo 'external backup confirmed' || echo 'automatic pg_dump')"
echo

if [[ "$assume_yes" != 1 ]]; then
  [[ -t 0 ]] || fail "Use --yes for non-interactive installation"
  read -r -p "Type INSTALL to continue: " confirmation
  [[ "$confirmation" == "INSTALL" ]] || fail "Installation cancelled"
fi

# ── Journal (root's) + undo; the moves themselves run as the user ─────────────────────────────────────────────────
finished=0 lock_held=0 stage_made=0
allowed_move() {
  case "$1" in "$pms_root"|"$booking_root"|"$pms_backup"|"$booking_backup"|"$pms_stage"|"$booking_stage") return 0 ;; esac
  return 1
}
exists() { [[ -e "$1" || -L "$1" ]]; }   # metadata only (never reads or follows into the target)
user_mv() {  # FROM TO — a rename by the user (never into, never over), verified
  exists "$1" && ! exists "$2" || { echo "cannot move $1 → $2 (source missing or target exists)" >&2; return 1; }
  as_app mv -T -n -- "$1" "$2"
  exists "$2" && ! exists "$1" || { echo "move $1 → $2 did not complete" >&2; return 1; }
}
inject() {
  [[ "${CORALI_INSTALL_KILL_AT:-}" != "$1" ]] || kill -9 $$
  [[ "${CORALI_INSTALL_FAIL_AT:-}" != "$1" ]] || fail "INJECTED_FAILURE $1"
  if [[ "${CORALI_INSTALL_PAUSE_AT:-}" == "$1" ]]; then echo "PAUSED $1"; sleep 60 9>&- & pause_pid=$!; wait "$pause_pid"; fi
}
jmv() { printf 'start\t%s\t%s\n' "$1" "$2" >>"$journal"; sync "$journal" 2>/dev/null || true; user_mv "$1" "$2"; printf 'done\t%s\t%s\n' "$1" "$2" >>"$journal"; }
undo_journal() {  # idempotent: every reversed step is recorded («undone»), so a run cut off mid-way resumes cleanly
  local op from to failures=0 key
  local -A undone=() moved=()
  [[ -f "$journal" ]] || return 0
  while IFS=$'\t' read -r op from to; do
    case "$op" in undone) undone["$from|$to"]=1 ;; done) moved["$from|$to"]=1 ;; esac
  done <"$journal"
  while IFS=$'\t' read -r op from to; do
    key="$from|$to"
    [[ "$op" == done || ( "$op" == start && -z "${moved[$key]:-}" ) ]] || continue
    [[ -z "${undone[$key]:-}" ]] || continue
    if ! allowed_move "$from" || ! allowed_move "$to"; then echo "journal names a path outside this installation: $from → $to" >&2; failures=$((failures + 1)); continue; fi
    if exists "$to" && ! exists "$from"; then
      if user_mv "$to" "$from"; then
        printf 'undone\t%s\t%s\n' "$from" "$to" >>"$journal"; sync "$journal" 2>/dev/null; undone["$key"]=1
        [[ "${CORALI_INSTALL_KILL_IN_UNDO:-}" != 1 ]] || kill -9 $$   # test only: the machine dies in the middle of the undo
        echo "  undone: $(basename "$to") → $(basename "$from")" >&2
      else failures=$((failures + 1)); fi
    elif exists "$from" && { ! exists "$to" || [[ "$op" == start ]]; }; then
      :   # never moved (a start without done: the target may be anything), or already back
    else echo "  conflict: $(basename "$from") / $(basename "$to") — do not move folders by hand; send this output" >&2; failures=$((failures + 1)); fi
  done < <(tac "$journal")
  if (( failures )); then echo "UNDO INCOMPLETE: $failures step(s) — journal kept at $journal" >&2; return 1; fi
  rm -f -- "$journal"
}
restart_app() { as_app sh -c 'mkdir -p "$1/tmp" && { [ ! -L "$1/tmp/restart.txt" ] || rm -f "$1/tmp/restart.txt"; } && touch "$1/tmp/restart.txt"' _ "$1"; }
write_manifest() {  # STATUS
  local tmp="$manifest.tmp"
  cat >"$tmp" <<EOF
version=$VERSION
status=$1
installed_at_utc=$timestamp
pms_root=$pms_root
booking_root=$booking_root
pms_backup=$pms_backup
booking_backup=$booking_backup
pms_stage=$pms_stage
booking_stage=$booking_stage
install_journal=$journal
database_backup=$([[ "$skip_db_backup" == 1 ]] && echo external || echo "$database_backup")
app_user=$app_user
pms_url=$pms_url
booking_url=$booking_url
EOF
  chmod 600 "$tmp"; mv -f -- "$tmp" "$manifest"
}
on_exit() {
  local status=$?
  set +e   # the undo must run to the end even if the terminal is gone (writes then fail)
  trap - EXIT INT TERM HUP QUIT
  trap '' INT TERM HUP QUIT PIPE   # nothing interrupts the undo
  [[ -z "${pause_pid:-}" ]] || kill "$pause_pid" 2>/dev/null
  stop_step
  if [[ "$finished" != 1 ]]; then
    (( status != 0 )) || status=1
    if [[ -f "$journal" ]]; then
      echo "Installation failed. Undoing the switch (journal)..." >&2
      if undo_journal; then
        restart_app "$pms_root" || true; restart_app "$booking_root" || true
        now_pms="$(version_of "$pms_root")"; now_booking="$(version_of "$booking_root")"
        if [[ -n "$now_pms" && "$now_pms" == "$now_booking" ]]; then
          write_manifest rolled-back-by-installer
          status=1
          echo "INSTALLATION FAILED — PMS and Booking are both on $now_pms again (nothing switched)." >&2
        else
          echo "INSTALLATION FAILED AND THE PAIR DIFFERS — PMS «$now_pms», Booking «$now_booking»: run: export PATH=/opt/cpanel/ea-nodejs22/bin:\$PATH && bash $rollback_script $manifest --confirm-in-browser" >&2
          status=5
        fi
      else
        echo "INSTALLATION FAILED AND THE UNDO IS INCOMPLETE — do not move folders by hand; run: export PATH=/opt/cpanel/ea-nodejs22/bin:\$PATH && bash $rollback_script $manifest --confirm-in-browser" >&2
        status=5; stage_made=0   # the stage may hold a half of the pair: kept for the recovery
      fi
    elif [[ "$lock_held" == 1 ]]; then
      [[ "$status" == 130 ]] || status=1
      echo "INSTALLATION FAILED before anything was switched — the live applications were not touched." >&2
      [[ ! -f "$manifest" ]] || write_manifest not-switched
    fi
  fi
  if [[ "$stage_made" == 1 ]] && exists "$stage_dir"; then as_app rm -rf -- "$stage_dir" 2>/dev/null || echo "WARN could not remove $stage_dir" >&2; fi
  # The outcome, also when nobody could read it (closed terminal): root's state folder.
  [[ "$lock_held" != 1 ]] || printf 'exit=%s\nfinished=%s\npms=%s\nbooking=%s\n' "$status" "$finished" "$(version_of "$pms_root")" "$(version_of "$booking_root")" >"$state_dir/install-$VERSION-$timestamp.result" 2>/dev/null
  rm -rf -- "$run_tmp"
  exit "$status"
}
trap on_exit EXIT
trap 'echo "Interrupted" >&2; exit 130' INT TERM HUP QUIT

# One installation or rollback (any version) at a time: the same root-only lock as ROLLBACK-CPANEL.sh.
exec 9>>"$state_dir/corali.lock"
flock -n 9 || fail "Another installation or rollback is running"
lock_held=1
# Nothing interrupted may be pending (an installation or a rollback), and the live pair must be one release.
for j in "$state_dir"/*.journal; do
  [[ -e "$j" ]] || continue
  m="$(grep -l -F "install_journal=$j" "$state_dir"/*.manifest 2>/dev/null | head -1 || true)"
  fail "An earlier installation or rollback was interrupted and is not undone yet ($j): run bash $state_dir/ROLLBACK-CPANEL-<version>.sh ${m:-<its manifest>} first"
done
live_pms="$(version_of "$pms_root")"; live_booking="$(version_of "$booking_root")"
[[ -n "$live_pms" && "$live_pms" == "$live_booking" ]] || fail "PMS ($live_pms) and Booking ($live_booking) are not on the same release now — fix that first"

# ── 1. Stages next to the applications, written by the user from root's release (root reads, the user writes) ────
echo "[1/9] Preparing isolated PMS and booking stages..."
as_app mkdir -m 700 -- "$stage_dir"
stage_made=1
[[ "$(stat -c %d "$stage_dir")" == "$(stat -c %d "$apps_dir")" && "$(stat -c %d "$stage_dir")" == "$(stat -c %d "$pms_root")" && "$(stat -c %d "$stage_dir")" == "$(stat -c %d "$booking_root")" ]] \
  || fail "The stage and the applications are not on one filesystem (the switch must be a rename)"
need_kb=$(( $(du -sk --apparent-size "$release_dir" | cut -f1) * 2 + 262144 ))
free_kb="$(df -Pk "$apps_dir" | awk 'NR==2 {print $4}')"
[[ "$free_kb" =~ ^[0-9]+$ ]] && (( free_kb >= need_kb )) || fail "Not enough free space in $apps_dir: need about $((need_kb / 1024)) MB"
for st in "$pms_stage" "$booking_stage"; do
  as_app mkdir -m 755 -- "$st"
  tar -C "$release_dir" --anchored --no-wildcards-match-slash --exclude='./*.tar.gz' --exclude='./*.tar.gz.sha256' -cf - . \
    | as_app_in tar -C "$st" --no-same-owner -xf -
done
as_app sh -c 'cp -- "$1" "$2" && chmod 600 "$2"' _ "$pms_root/runtime.env" "$pms_stage/runtime.env"
as_app sh -c 'cp -- "$1" "$2" && chmod 600 "$2"' _ "$booking_root/runtime.env" "$booking_stage/runtime.env"
as_app node "$pms_stage/scripts/prepare-runtime-env.mjs" "$pms_stage/runtime.env" "$booking_stage/runtime.env" "$pms_url" "$booking_url"

echo "[2/9] Verifying installed-file layout and protected settings..."
as_app bash "$pms_stage/scripts/verify-package.sh" "$pms_stage" installed
as_app bash "$booking_stage/scripts/verify-package.sh" "$booking_stage" installed

if [[ "$skip_db_backup" != 1 ]]; then
  echo "[3/9] Creating PostgreSQL backup (as $app_user)..."
  as_app mkdir -p -m 700 -- "$backup_dir"
  APP_T=7200 as_app node --env-file="$pms_stage/runtime.env" "$pms_stage/scripts/backup-postgres.mjs" "$database_backup"
else
  echo "[3/9] PostgreSQL backup skipped by explicit operator choice."
fi

echo "[4/9] Applying additive, idempotent database migrations (as $app_user)..."
APP_T=7200 as_app node --env-file="$pms_stage/runtime.env" "$pms_stage/scripts/init-postgres.mjs"
# The staged files are the QA-tested ones, every ON CONFLICT of the code is planned on this production database,
# every table exists. Any failure stops here (nothing switched yet).
echo "      Post-install check..."
accept_flag=()
[[ "$accept_uncertified" == 1 ]] && accept_flag=(--accept-uncertified-providers)
APP_T=7200 as_app node --env-file="$pms_stage/runtime.env" "$pms_stage/scripts/post-install-check.mjs" "$pms_stage" "$VERSION" --require-evidence ${accept_flag[@]+"${accept_flag[@]}"}
as_app node "$booking_stage/scripts/post-install-check.mjs" "$booking_stage" "$VERSION" --require-evidence --no-db ${accept_flag[@]+"${accept_flag[@]}"}

echo "[5/9] Running isolated runtime health tests (as $app_user)..."
as_app bash "$pms_stage/scripts/smoke-runtime.sh" "$pms_stage" "$VERSION"
as_app bash "$booking_stage/scripts/smoke-runtime.sh" "$booking_stage" "$VERSION"

echo "[6/9] Applying ownership-preserving permissions (as $app_user)..."
as_app bash "$pms_stage/scripts/fix-cpanel-permissions.sh" "$pms_stage" "$app_user"
as_app bash "$booking_stage/scripts/fix-cpanel-permissions.sh" "$booking_stage" "$app_user"

# ── 7. The switch: rollback script and pending manifest first, then journaled renames ─────────────────────────────
echo "[7/9] Performing atomic application swap..."
install -o root -g root -m 700 -- "$release_dir/ROLLBACK-CPANEL.sh" "$rollback_script"
write_manifest pending
: >"$journal"; chmod 600 "$journal"
jmv "$pms_root" "$pms_backup"
jmv "$pms_stage" "$pms_root"
inject after-first-switch
jmv "$booking_root" "$booking_backup"
inject after-second-switch
jmv "$booking_stage" "$booking_root"

echo "[8/9] Restarting Passenger applications..."
restart_app "$pms_root"
restart_app "$booking_root"

echo "[9/9] Verifying active directories..."
inject verify
as_app bash "$pms_root/scripts/verify-package.sh" "$pms_root" installed
as_app bash "$booking_root/scripts/verify-package.sh" "$booking_root" installed
[[ "$(version_of "$pms_root")" == "$VERSION" && "$(version_of "$booking_root")" == "$VERSION" ]] || fail "The active pair does not report $VERSION"

trap '' INT TERM HUP QUIT   # the end: recorded as installed, nothing to undo any more
finished=1
write_manifest installed
rm -f -- "$journal"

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
echo "  export PATH=/opt/cpanel/ea-nodejs22/bin:\$PATH && bash $rollback_script $manifest --confirm-in-browser"
