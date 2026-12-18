#!/usr/bin/env bash
# v206: rehearse the upgrade on a COPY of the production database, before the real one.
#
#   bash scripts/rehearse-upgrade.sh --prod-env /home/corali/apps/corali-pms/runtime.env --expect-sha256 HEX
#
# Run as root from the folder root extracted the release into (every parent root's, e.g. /opt/corali-release/…), with
# the release archive and its .sha256 beside the extracted files.
#
# Safety (Red Team RT-01, full review, review round 3):
#   • Production is only READ: one pg_dump (data) plus catalogue reads, with the application's own login from
#     runtime.env, in sessions forced read-only (default_transaction_read_only=on, checked) and with a fixed
#     search_path (pg_catalog first: nothing the login defines can stand in for a built-in function or operator).
#     Every value read from production is checked before use (numbers are numbers) and never evaluated by the shell.
#     At the end the script proves the production schema and runtime.env did not change. Nothing is created there.
#   • The copy lives in a PRIVATE, throw-away PostgreSQL cluster of the SAME major version as production, started for
#     this run only, owned by a throw-away system user corali_rh… (never root, never the cPanel account), in
#     /home/.corali-rehearsal-…, on a socket only (no TCP); as in production, the data belongs to a NOLOGIN owner role
#     and the migration and all comparisons run as a login that is a member of it (not a superuser). Everything of that
#     user runs without a terminal (setsid), with a clean environment, output filtered; its files are written BY it; it
#     is deleted at the end with all its processes. root never connects to the copy.
#   • Before anything runs: the release folder and every parent are root's and not writable by others; every file is
#     the QA-tested one and nothing is added (RELEASE-EVIDENCE.json, --strict-release); the evidence is the one inside
#     the archive; the archive is the expected one (--expect-sha256, required).
#   • One rehearsal at a time (root-only lock). Free disk space is checked first. Leftovers of a killed earlier run are
#     removed first. Cleanup on success, failure and interruption (long steps are interrupted, not waited for).
#
# Steps: 1. pg_dump of production → pg_restore into the private cluster (also a restore drill).
#        2. The release's own migration (init-postgres.mjs), twice (timed), then its post-install check.
#        3. No row lost, no existing value changed or row replaced (only empty values filled), schema = clean install
#           (object by object), 0 repeated CHECKs, every production object owned by (a role of) the application login.
#        4. The room TVs as this release will see them and what the PMS will flag for them.
#        5. Production schema and runtime.env unchanged.
# Options: --pg-bin DIR (server binaries of production's major version; found automatically otherwise).
# The private cluster runs as the owner of runtime.env, in that user's home.
# Test-only: CORALI_REHEARSAL_FAIL_AT=after-restore|after-migrate|before-compare,
#            CORALI_REHEARSAL_TAMPER=value|row|schema (a change on the copy that the checks must catch).
set -euo pipefail

release="$(cd "$(dirname "$0")/.." && pwd -P)"
cd /   # a working folder every user can enter (PostgreSQL 10's tools return to it)
prod_env="" expect_sha="" pg_bin="" cleanup_only=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --cleanup) cleanup_only=1; shift ;;
    --prod-env) prod_env="${2:-}"; shift 2 ;;
    --expect-sha256) expect_sha="${2:-}"; shift 2 ;;
    --pg-bin) pg_bin="${2:-}"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
[[ "$cleanup_only" == 1 || ( -n "$prod_env" && -n "$expect_sha" ) ]] || { echo "Usage: bash scripts/rehearse-upgrade.sh --prod-env /home/USER/apps/corali-pms/runtime.env --expect-sha256 HEX" >&2; exit 2; }
[[ "$(id -u)" == 0 ]] || { echo "Run as root" >&2; exit 2; }
[[ "$cleanup_only" == 1 || "$expect_sha" =~ ^[0-9a-f]{64}$ ]] || { echo "--expect-sha256 must be the 64-character SHA-256 of the archive" >&2; exit 2; }
fail() { echo "FAIL $*" >&2; exit 1; }
inject() { [[ "${CORALI_REHEARSAL_FAIL_AT:-}" != "$1" ]] || fail "INJECTED_FAILURE $1"; }
num() { [[ "$2" =~ ^(0|[1-9][0-9]{0,17})$ ]] || fail "unexpected value for $1 from the database"; }
# Database / user text for root's terminal: valid UTF-8 only, no control characters (C0, C1, DEL), no invisible
# direction/zero-width characters, streamed line by line, at most 4 KB per line and 4 MB in all.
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
command -v setsid >/dev/null 2>&1 && command -v runuser >/dev/null 2>&1 && command -v flock >/dev/null 2>&1 || fail "setsid, runuser and flock (util-linux) are required"
NODE="$(readlink -f "$(command -v node)")" || fail "node not found (export PATH=/opt/cpanel/ea-nodejs22/bin:\$PATH)"

if [[ "$cleanup_only" != 1 ]]; then   # (--cleanup: only the leftovers of a killed run are removed, under the lock)
# ── The exact, untouched release ──────────────────────────────────────────────────────────────────────────────────
root_chain() {
  local p="$1"
  while :; do
    [[ -d "$p" && ! -L "$p" && -n "$(find "$p" -maxdepth 0 -user root \( ! -perm /022 -o -perm -1000 \) -print)" ]] || return 1
    [[ "$p" == / ]] && return 0
    p="$(dirname "$p")"
  done
}
root_chain "$release" || fail "the release folder and every folder above it must be root's and not writable by others (extract it as root into e.g. /opt/corali-release)"
[[ -z "$(find "$release" -maxdepth 0 -perm /022 -print)" ]] || fail "the release folder must not be writable by others"
bad="$(find "$release" \( ! -user root -o -perm /022 \) -not -type l -print -quit)"
[[ -z "$bad" ]] || fail "release file not owned by root or writable by others: $bad"
version="$(tr -d '\r\n' <"$release/DEPLOY_VERSION.txt" 2>/dev/null || true)"
[[ "$version" =~ ^v[0-9]+$ ]] || fail "no DEPLOY_VERSION.txt in $release"
archive="$release/corali-pms-cpanel-$version-root.tar.gz"
[[ -f "$archive" && ! -L "$archive" ]] || fail "the release archive must sit in $release next to the extracted files: $(basename "$archive")"
[[ "$(find "$release" -maxdepth 1 -name 'corali-pms-cpanel-*-root.tar.gz' | wc -l)" == 1 ]] || fail "more than one release archive in $release"
artifact_sha="$(sha256sum "$archive" | cut -d' ' -f1)"
[[ "$artifact_sha" == "$expect_sha" ]] || fail "artifact $artifact_sha is not the expected $expect_sha"
[[ ! -f "$archive.sha256" || "$(cut -d' ' -f1 "$archive.sha256")" == "$artifact_sha" ]] || fail "archive does not match its .sha256"
echo "Artifact SHA-256: $artifact_sha (= expected)"
tar -xzOf "$archive" ./RELEASE-EVIDENCE.json | cmp -s - "$release/RELEASE-EVIDENCE.json" || fail "the extracted RELEASE-EVIDENCE.json is not the one inside the archive"
"$NODE" "$release/scripts/post-install-check.mjs" "$release" "$version" --require-evidence --strict-release --no-db --skip-acceptance >/dev/null \
  || fail "the extracted files are not exactly the ones the release QA tested (changed, missing or added files)"
echo "Release files: identical to the QA-tested package ($("$NODE" -e 'const e=require(process.argv[1]);console.log(`${e.qa.verdict} ${e.qa.passed}/${e.qa.total}, commit ${e.qa.commit}`)' "$release/RELEASE-EVIDENCE.json" | clean | cut -c1-80))"

# ── The application user (owner of runtime.env) ───────────────────────────────────────────────────────────────────
[[ "$prod_env" == /* && -f "$prod_env" && "$(realpath -e -- "$prod_env")" == "$prod_env" ]] || fail "--prod-env must be the canonical absolute path of the PMS runtime.env (no link anywhere in it)"
app_user="$(stat -c %U "$prod_env")"
[[ "$app_user" != root && "$app_user" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && id "$app_user" >/dev/null 2>&1 || fail "runtime.env must belong to the application OS user, not «$app_user»"
app_home="$(getent passwd "$app_user" | cut -d: -f6)"
[[ -n "$app_home" && "$prod_env" == "$app_home"/* ]] || fail "runtime.env must be inside the home folder of its owner $app_user"
# The private cluster lives next to the users' homes (the large partition), in a folder of root's.
scratch_parent="$(dirname "$app_home")"
root_chain "$scratch_parent" || fail "$scratch_parent must be root's (and every folder above it)"

fi

# ── One rehearsal at a time: a root-only lock ─────────────────────────────────────────────────────────────────────
lock_dir="${CORALI_REHEARSAL_LOCK_DIR:-/run/corali-rehearsal}"
mkdir -p -m 700 -- "$lock_dir"
[[ ! -L "$lock_dir" && -z "$(find "$lock_dir" -maxdepth 0 \( ! -user root -o -perm /077 \) -print)" ]] || fail "lock folder $lock_dir must be root's (mode 700)"
exec 9>>"$lock_dir/rehearsal.lock"
flock -n 9 || { echo "FAIL another upgrade rehearsal is running — nothing was touched" >&2; exit 3; }

# The copy runs as a THROW-AWAY system user created for this rehearsal only (not root, not the cPanel account): no
# one else can touch its folder or its processes, and every process it has is killed before it is deleted. All its
# output reaches root's terminal only through pipes, stripped of control characters (nothing it leaves behind could
# read or write root's terminal), never root's lock.
scratch="" port="" child="" run_user=""
as_user() { setsid -w runuser -u "$run_user" -- env -i "PATH=$(dirname "$NODE"):$PATH" "HOME=$scratch" LANG=C.UTF-8 PGHOST="$scratch" PGPORT="$port" PGUSER="${SQ_USER:-rehearsal}" PGDATABASE=postgres PGOPTIONS="${SQ_OPTIONS:-}" "$@" </dev/null 9>&- 2> >(exec 1>&2 9>&-; clean) | clean 9>&-; }
as_user_in() { setsid -w runuser -u "$run_user" -- env -i "PATH=$PATH" "HOME=$scratch" LANG=C.UTF-8 "$@" 9>&- 2> >(exec 1>&2 9>&-; clean) | clean 9>&-; }
user_write() { as_user_in sh -c 'umask 077; cat >"$1"' _ "$1"; }   # PATH < FILE: written by the throw-away user
# Long steps run in the background and are waited for, so Ctrl-C / SIGTERM interrupts them at once.
run() { "$@" <&0 9>&- & child=$!; local rc=0; wait "$child" || rc=$?; child=""; return "$rc"; }
stop_child() { [[ -z "$child" ]] || { pkill -TERM -P "$child" 2>/dev/null; kill "$child" 2>/dev/null; wait "$child" 2>/dev/null || true; child=""; }; }
drop_user() { ( set +e; _drop_user "$@" ); return 0; }   # never stops the script (also when nothing is left to kill)
_drop_user() {  # USER — kill every process of the throw-away user (atomically: kill -1 as that user), remove what it left
  local u="$1" uid i            # in /tmp, /var/tmp, /dev/shm and System V IPC, then delete the user
  [[ "$u" =~ ^corali_rh[0-9a-f]{8}$ ]] && uid="$(id -u "$u" 2>/dev/null)" || return 0
  for i in 1 2 3 4 5; do
    runuser -u "$u" -- kill -KILL -1 </dev/null >/dev/null 2>&1
    pgrep -u "$uid" >/dev/null 2>&1 || break; sleep 0.3
  done
  pgrep -u "$uid" >/dev/null 2>&1 && pkill -KILL -u "$uid" 2>/dev/null && sleep 0.5
  for d in /tmp /var/tmp /dev/shm; do find "$d" -xdev -user "$uid" -depth -delete 2>/dev/null; done
  ipcs -m 2>/dev/null | awk -v u="$u" -v n="$uid" '$3==u || $3==n {print $2}' | xargs -r -n1 ipcrm -m 2>/dev/null
  ipcs -s 2>/dev/null | awk -v u="$u" -v n="$uid" '$3==u || $3==n {print $2}' | xargs -r -n1 ipcrm -s 2>/dev/null
  userdel "$u" >/dev/null 2>&1 || { sleep 1; pkill -KILL -u "$uid" 2>/dev/null; userdel "$u" >/dev/null 2>&1; } || echo "WARN could not delete the temporary user $u" >&2
}
remove_leftovers() { ( set +e; _remove_leftovers ); return 0; }
_remove_leftovers() {  # of an earlier run that was killed (SIGKILL, power loss)
  local old_user old
  while IFS=: read -r old_user _; do
    [[ "$old_user" =~ ^corali_rh[0-9a-f]{8}$ ]] || continue
    echo "Removing the leftover temporary user of an earlier rehearsal: $old_user"
    drop_user "$old_user"
  done < <(getent passwd)
  for old in /home*/.corali-rehearsal-* ${scratch_parent:+"$scratch_parent"/.corali-rehearsal-*}; do
    [[ -e "$old" || -L "$old" ]] || continue
    echo "Removing the leftover of an earlier rehearsal: $old"
    rm -rf -- "$old"   # its owner is deleted and has no process left; rm never follows links
  done
  for old in /root/corali-rehearsal.*; do [[ -d "$old" && ! -L "$old" ]] && rm -rf -- "$old"; done
  # Shared memory of a temporary user deleted earlier: owner without a passwd entry (system range), nothing attached.
  ipcs -m 2>/dev/null | awk '$3 ~ /^[0-9]+$/ && $3 < 1000 && $6 == 0 {print $2 " " $3}' | while read -r id owner; do
    getent passwd "$owner" >/dev/null || ipcrm -m "$id" 2>/dev/null
  done
  return 0
}
remove_leftovers
[[ "$cleanup_only" != 1 ]] || { echo "Leftovers of earlier rehearsals: removed (nothing else was touched)."; exit 0; }

run_id="$(date -u +%Y%m%d%H%M%S)_$$_$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
work="$(mktemp -d /root/corali-rehearsal.XXXXXX)"
chmod 700 "$work"
cluster_started=0
cleanup() {
  set +e
  trap '' INT TERM HUP QUIT   # a second Ctrl-C does not cut the cleanup short
  stop_child
  if [[ "$cluster_started" == 1 ]]; then as_user "$pg_bin/pg_ctl" -D "$scratch/data" -m immediate -w stop >/dev/null 2>&1; fi
  [[ -z "$run_user" ]] || drop_user "$run_user"
  [[ -z "$scratch" ]] || rm -rf -- "$scratch"
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'echo "Interrupted — cleaning up" >&2; exit 130' INT TERM HUP QUIT PIPE

# runtime.env is the cPanel user's file: read ONCE, BY that user, into root's work folder; parsed by root as data.
timeout -k 2 10 setsid -w runuser -u "$app_user" -- env -i PATH=/usr/bin:/bin cat -- "$prod_env" </dev/null 9>&- 2>/dev/null | head -c 65536 >"$work/runtime.env" || fail "could not read $prod_env as $app_user"
prod_env_sha="$(sha256sum "$work/runtime.env" | cut -d' ' -f1)"
"$NODE" -e '
  const fs = require("fs"); const env = {};
  for (const l of fs.readFileSync(0, "utf8").split(/\r?\n/)) { const i = l.indexOf("="); if (i > 0 && !l.trim().startsWith("#")) env[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
  if (!env.DATABASE_URL) { console.error("runtime.env has no DATABASE_URL"); process.exit(1); }
  const u = new URL(env.DATABASE_URL);
  const dec = (s) => decodeURIComponent(s);
  const host = dec(u.hostname || "localhost"), port = u.port || "5432", db = dec(u.pathname.slice(1)), user = dec(u.username);
  const owner = env.PMS_OWNER_ID || "hotel-corali";
  for (const [k, v] of Object.entries({ host, port, db, user, owner })) if (!/^[A-Za-z0-9_.@:-]{1,128}$/.test(v)) { console.error(`unexpected ${k} in DATABASE_URL`); process.exit(1); }
  // Only the local PostgreSQL server of this machine (whose port the cPanel account cannot take over): never a server
  // the account could run itself.
  const want = process.env.CORALI_REHEARSAL_PG_PORT || "5432";
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host) || port !== want) { console.error(`DATABASE_URL must point to the local PostgreSQL (localhost:${want}), not ${host}:${port}`); process.exit(1); }
  const esc = (s) => s.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
  const hostIp = "127.0.0.1";   // IPv4 loopback: never ::1, which another local account could take over
  fs.writeFileSync(process.argv[1] + "/pgpass", `${hostIp}:${port}:${esc(db)}:${esc(user)}:${esc(dec(u.password))}\n`, { mode: 0o600 });
  fs.writeFileSync(process.argv[1] + "/prod", [hostIp, port, db, user, owner].join("\n") + "\n", { mode: 0o600 });
' "$work" <"$work/runtime.env" || fail "could not read DATABASE_URL from $prod_env"
{ read -r prod_host; read -r prod_port; read -r prod_db; read -r prod_user; read -r owner; } <"$work/prod"
# Production clients: UTF-8, their messages (which can quote names the login chose) filtered like everything else.
prod() { PGPASSFILE="$work/pgpass" PGCLIENTENCODING=UTF8 PGOPTIONS="-c default_transaction_read_only=on -c search_path=pg_catalog,pg_temp -c lock_timeout=10s" "$@" -h "$prod_host" -p "$prod_port" -U "$prod_user" -d "$prod_db" 9>&- 2> >(exec 1>&2 9>&-; clean); }
prod_psql() { prod psql -X -v ON_ERROR_STOP=1 "$@" </dev/null; }
[[ "$(prod_psql -At -c 'SHOW default_transaction_read_only')" == on ]] || fail "production session is not read-only"
[[ "$(prod_psql -At -c 'SHOW search_path' | tr -d ' ')" == "pg_catalog,pg_temp" ]] || fail "production session search_path could not be fixed"
prod_major="$(prod_psql -At -c "SELECT pg_catalog.current_setting('server_version_num')::int / 10000")"
num "server version" "$prod_major"
(( prod_major >= 10 )) || fail "unexpected production server version"
prod_version="$(prod_psql -At -c 'SHOW server_version' | clean | cut -c1-40)"
locale_line="$(prod_psql -At -F' ' -c "SELECT pg_catalog.pg_encoding_to_char(encoding), datcollate, datctype FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()")"
read -r db_encoding db_collate db_ctype <<<"$locale_line"
[[ "$db_encoding" =~ ^[A-Z0-9_]+$ && "$db_collate" =~ ^[A-Za-z0-9_.@-]+$ && "$db_ctype" =~ ^[A-Za-z0-9_.@-]+$ ]] || fail "unexpected database encoding / locale"

# ── Server binaries of production's major version ────────────────────────────────────────────────────────────────
if [[ -z "$pg_bin" ]]; then
  for d in "$(dirname "$(readlink -f "$(command -v pg_ctl 2>/dev/null || command -v pg_dump)")")" /usr/pgsql-"$prod_major"/bin /usr/lib/postgresql/"$prod_major"/bin /usr/local/pgsql/bin /usr/bin; do
    if [[ -x "$d/initdb" && -x "$d/pg_ctl" && -x "$d/postgres" && -x "$d/pg_dump" && -x "$d/pg_restore" ]] && [[ "$("$d/initdb" --version | grep -oE '[0-9]+' | head -1)" == "$prod_major" ]]; then pg_bin="$d"; break; fi
  done
fi
[[ -n "$pg_bin" && -x "$pg_bin/initdb" && -x "$pg_bin/pg_dump" && -x "$pg_bin/pg_restore" ]] || fail "no PostgreSQL $prod_major server binaries (initdb, pg_ctl, pg_dump, pg_restore) found — pass --pg-bin DIR"
[[ "$("$pg_bin/initdb" --version | grep -oE '[0-9]+' | head -1)" == "$prod_major" ]] || fail "$pg_bin is not PostgreSQL $prod_major"

echo "Rehearsal of $version on a copy of «$prod_db» (owner $owner) — production PostgreSQL $prod_version read as «$prod_user», read-only sessions."

# Every table, sequence, view and function must belong to (a role of) the application login: the real install runs
# the migration as that login, which must own what it alters.
foreign="$(prod_psql -At -c "SELECT pg_catalog.string_agg(x, ', ') FROM (
  SELECT c.relname::text AS x FROM pg_catalog.pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','S','v','m','f','p') AND NOT pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE')
  UNION ALL SELECT p.proname||'()' FROM pg_catalog.pg_proc p WHERE p.pronamespace='public'::regnamespace AND NOT pg_catalog.pg_has_role(current_user, p.proowner, 'USAGE')
  LIMIT 10) f" | clean | cut -c1-300)"
[[ -z "$foreign" ]] || fail "objects not owned by «$prod_user» (the migration could not alter them): $foreign"
echo "      Ownership: every production object belongs to (a role of) «$prod_user»."

db_bytes="$(prod_psql -At -c "SELECT pg_catalog.pg_database_size(pg_catalog.current_database())")"
num "database size" "$db_bytes"
need_kb=$(( db_bytes * 5 / 1024 + 1024 * 1024 + 262144 ))
free_kb="$(df -Pk "$scratch_parent" | awk 'NR==2 {print $4}')"; free_root_kb="$(df -Pk "$work" | awk 'NR==2 {print $4}')"
num "free space" "$free_kb"; num "free space" "$free_root_kb"
(( free_kb >= need_kb && free_root_kb >= db_bytes / 1024 + 262144 )) || fail "not enough free disk: need about $((need_kb / 1024)) MB in $scratch_parent (have $((free_kb / 1024)) MB)"

prod_counts_before="$(prod_psql -At -c "SELECT count(*) FROM pg_catalog.pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace")"
num "table count" "$prod_counts_before"
DUP_SQL="SELECT count(*) FROM (SELECT row_number() OVER (PARTITION BY conrelid, pg_catalog.pg_get_constraintdef(oid) ORDER BY conname) AS n, conname FROM pg_catalog.pg_constraint WHERE contype='c' AND connamespace='public'::regnamespace) d WHERE n>1 OR conname ~ '^(rate_plans_deposit_percent|tv_screens_privacy_executor|tv_screens_power_off_mode)_check[0-9]+$'"
dups_prod="$(prod_psql -At -c "$DUP_SQL")"; num "CHECK count" "$dups_prod"
echo "Repeated CHECK constraints in production today (PostgreSQL 10 re-adds inline checks on every install): $dups_prod"

# Object-by-object description of a schema, for comparing an upgraded copy with a clean install and production
# before / after: relations, columns (with type modifiers, nullability, defaults), constraints, indexes (+ validity),
# triggers (+ enabled), functions (arguments, result, volatility, security definer, body), views, enums, domains,
# sequences. Only pg_catalog functions (the search_path is fixed to pg_catalog on production).
SHAPE_SQL="SELECT 'rel '||c.relname||' '||c.relkind::text||' persist='||c.relpersistence::text||' rls='||c.relrowsecurity::text||'/'||c.relforcerowsecurity::text||' '||COALESCE(pg_catalog.pg_get_expr(c.relpartbound, c.oid),'') FROM pg_catalog.pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m','f','S') AND c.relname !~ '^migration_runs'
 UNION ALL SELECT 'col '||c.relname||'.'||a.attname||' '||pg_catalog.format_type(a.atttypid, a.atttypmod)||CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE ' NULL' END||' identity='||a.attidentity::text
     ||COALESCE((SELECT ' COLLATE '||co.collname FROM pg_catalog.pg_collation co WHERE co.oid=a.attcollation AND a.attcollation<>(SELECT ty.typcollation FROM pg_catalog.pg_type ty WHERE ty.oid=a.atttypid)),'')||' '||COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid),'')
   FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
   WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m','f') AND a.attnum>0 AND NOT a.attisdropped AND c.relname<>'migration_runs'
 UNION ALL SELECT 'view '||c.relname||' '||pg_catalog.md5(pg_catalog.pg_get_viewdef(c.oid)) FROM pg_catalog.pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('v','m')
 UNION ALL SELECT 'inh '||c.relname||' < '||pc.relname FROM pg_catalog.pg_inherits h JOIN pg_catalog.pg_class c ON c.oid=h.inhrelid JOIN pg_catalog.pg_class pc ON pc.oid=h.inhparent WHERE c.relnamespace='public'::regnamespace
 UNION ALL SELECT 'seqp '||c.relname||' '||pg_catalog.format_type(q.seqtypid, NULL)||' '||q.seqstart||' '||q.seqincrement||' '||q.seqmin||' '||q.seqmax||' '||q.seqcache||' '||q.seqcycle::text FROM pg_catalog.pg_sequence q JOIN pg_catalog.pg_class c ON c.oid=q.seqrelid WHERE c.relnamespace='public'::regnamespace AND c.relname !~ '^migration_runs'
 UNION ALL SELECT 'con '||t.relname||' '||k.conname||' '||pg_catalog.pg_get_constraintdef(k.oid) FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class t ON t.oid=k.conrelid WHERE k.connamespace='public'::regnamespace AND t.relname<>'migration_runs'
 UNION ALL SELECT 'idx '||t.relname||' '||pg_catalog.pg_get_indexdef(i.indexrelid)||' valid='||i.indisvalid::text FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class t ON t.oid=i.indrelid WHERE t.relnamespace='public'::regnamespace AND t.relname<>'migration_runs'
 UNION ALL SELECT 'trg '||pg_catalog.pg_get_triggerdef(g.oid)||' enabled='||g.tgenabled::text FROM pg_catalog.pg_trigger g JOIN pg_catalog.pg_class t ON t.oid=g.tgrelid WHERE NOT g.tgisinternal AND t.relnamespace='public'::regnamespace
 UNION ALL SELECT 'pol '||t.relname||' '||o.polname||' '||o.polcmd::text||' '||COALESCE(pg_catalog.pg_get_expr(o.polqual, o.polrelid),'')||' '||COALESCE(pg_catalog.pg_get_expr(o.polwithcheck, o.polrelid),'') FROM pg_catalog.pg_policy o JOIN pg_catalog.pg_class t ON t.oid=o.polrelid WHERE t.relnamespace='public'::regnamespace
 UNION ALL SELECT 'fn '||p.proname||'('||pg_catalog.pg_get_function_arguments(p.oid)||') '||pg_catalog.pg_get_function_result(p.oid)||' '||l.lanname||' '||p.provolatile::text||' strict='||p.proisstrict::text||' secdef='||p.prosecdef::text||' config='||COALESCE(pg_catalog.array_to_string(p.proconfig, ','),'')||' '||pg_catalog.md5(p.prosrc)
   FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid=p.prolang WHERE p.pronamespace='public'::regnamespace
 UNION ALL SELECT 'op '||o.oprname||'('||pg_catalog.format_type(o.oprleft, NULL)||','||pg_catalog.format_type(o.oprright, NULL)||') '||o.oprcode::text FROM pg_catalog.pg_operator o WHERE o.oprnamespace='public'::regnamespace
 UNION ALL SELECT 'cast '||pg_catalog.format_type(k.castsource, NULL)||' -> '||pg_catalog.format_type(k.casttarget, NULL)||' '||k.castcontext::text||' '||k.castmethod::text FROM pg_catalog.pg_cast k
   WHERE k.castfunc IN (SELECT oid FROM pg_catalog.pg_proc WHERE pronamespace='public'::regnamespace) OR k.castsource IN (SELECT oid FROM pg_catalog.pg_type WHERE typnamespace='public'::regnamespace) OR k.casttarget IN (SELECT oid FROM pg_catalog.pg_type WHERE typnamespace='public'::regnamespace)
 UNION ALL SELECT 'type '||y.typname||' '||y.typtype::text||' '||COALESCE((SELECT pg_catalog.string_agg(e.enumlabel::text, ',' ORDER BY e.enumsortorder) FROM pg_catalog.pg_enum e WHERE e.enumtypid=y.oid),'')||' '||CASE WHEN y.typtype='d' THEN pg_catalog.format_type(y.typbasetype, y.typtypmod) ELSE '' END FROM pg_catalog.pg_type y WHERE y.typnamespace='public'::regnamespace AND y.typtype IN ('e','d')
 UNION ALL SELECT 'schema '||n.nspname FROM pg_catalog.pg_namespace n WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema','public')
 ORDER BY 1"
prod_psql -At -c "$SHAPE_SQL" >"$work/prod-shape-before.txt" || fail "could not read the production schema"
[[ -s "$work/prod-shape-before.txt" ]] || fail "empty production schema description"

echo "[1/5] Copy of production (pg_dump → private PostgreSQL $prod_major cluster)..."
limited_dump() { ulimit -f $(( db_bytes * 3 / 1024 + 1048576 )); prod timeout -k 10 7200 "$pg_bin/pg_dump" -Fc --no-owner --no-privileges --lock-wait-timeout=30s -f "$work/prod.dump" </dev/null; }   # never larger than the database it claims
run limited_dump || fail "pg_dump of production failed (see above)"
nologin="$(command -v nologin || echo /bin/false)"
run_user="corali_rh$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
scratch="$scratch_parent/.corali-rehearsal-$run_id"
mkdir -m 700 -- "$scratch"
useradd -r -M -d "$scratch" -s "$nologin" -c "Corali upgrade rehearsal (temporary)" "$run_user" >/dev/null || { run_user=""; fail "could not create the temporary user for the private cluster"; }
chown "$run_user:" "$scratch"
run user_write "$scratch/prod.dump" <"$work/prod.dump" || fail "could not hand the dump to the private cluster"
port=$(( 47000 + RANDOM % 2000 ))
# The release stays root's (its scripts are 750): the temporary user works on its own copy, read by root and written
# by that user, checked again against the QA evidence before anything of it runs. No one else can change it.
as_user mkdir -m 700 -- "$scratch/release"
copy_release() { tar -C "$release" --anchored --no-wildcards-match-slash --exclude='./*.tar.gz' --exclude='./*.tar.gz.sha256' -cf - . | as_user_in tar -C "$scratch/release" --no-same-owner -xf -; }
run copy_release || fail "could not copy the release for the private cluster"
run as_user "$NODE" "$scratch/release/scripts/post-install-check.mjs" "$scratch/release" "$version" --require-evidence --strict-release --no-db --skip-acceptance >/dev/null \
  || fail "the private cluster's copy of the release differs from the QA evidence"
app_release="$scratch/release"
run as_user "$pg_bin/initdb" -D "$scratch/data" -U rehearsal -A trust -E UTF8 --locale=C >/dev/null || fail "initdb of the private cluster failed"
cluster_started=1
run as_user "$pg_bin/pg_ctl" -D "$scratch/data" -l "$scratch/server.log" -w -o "-p $port -k $scratch -c listen_addresses='' -c fsync=off -c full_page_writes=off" start >/dev/null || fail "the private cluster did not start"
REHEARSAL=rehearsal FRESH=fresh
PSQL="$pg_bin/psql"; [[ -x "$PSQL" ]] || PSQL=psql
# SQL on the private cluster (as its superuser, for reading and comparing only) with a fixed search_path: nothing
# restored from production can stand in for a built-in function or operator.
PINNED="-c search_path=pg_catalog,pg_temp"
# Reading and comparing run as the NON-superuser login «app» (as the application in production): nothing restored from
# production (a cast, an operator, a function) can ever run with superuser rights in the private cluster.
sq() { SQ_OPTIONS="$PINNED" SQ_USER=app as_user "$PSQL" -X -v ON_ERROR_STOP=1 -d "$1" "${@:2}"; }
sq_admin() { SQ_OPTIONS="$PINNED" as_user "$PSQL" -X -v ON_ERROR_STOP=1 -d "$1" "${@:2}"; }   # setup only (roles, databases)
sq_in() { setsid -w runuser -u "$run_user" -- env -i "PATH=$PATH" "HOME=$scratch" LANG=C.UTF-8 PGHOST="$scratch" PGPORT="$port" PGUSER=app PGDATABASE=postgres PGOPTIONS="$PINNED" "$PSQL" -X -v ON_ERROR_STOP=1 -d "$1" "${@:2}" 9>&- 2> >(exec 1>&2 9>&-; clean) | clean 9>&-; }   # SQL from stdin, as «app»
# As in production: the data belongs to a NOLOGIN owner role; the migration runs as a login that is a member of it.
sq_admin postgres -q -c "CREATE ROLE app_owner NOLOGIN" -c "CREATE ROLE app LOGIN IN ROLE app_owner"
for d in "$REHEARSAL" "$FRESH"; do
  if ! sq_admin postgres -q -c "CREATE DATABASE $d OWNER app_owner TEMPLATE template0 ENCODING '$db_encoding' LC_COLLATE '$db_collate' LC_CTYPE '$db_ctype'" 2>"$work/createdb.err"; then
    echo "      (could not create the copy with production's locale $db_collate — $(head -c 200 "$work/createdb.err" | tr '\n' ' ') — the copy uses C: sorting may differ, data does not)"
    sq_admin postgres -q -c "CREATE DATABASE $d OWNER app_owner TEMPLATE template0 ENCODING '$db_encoding' LC_COLLATE 'C' LC_CTYPE 'C'"
  fi
  sq_admin "$d" -q -c "ALTER SCHEMA public OWNER TO app_owner"
done
# Restored by the non-superuser login «app» as the owner role, like production. Entries only a superuser may restore
# and that the application never needs are left out (PostgreSQL 10's pg_dump writes the plpgsql extension and its
# comment, and the comment on schema public).
run as_user sh -c '"$1" -l "$2" >"$3.all"' _ "$pg_bin/pg_restore" "$scratch/prod.dump" "$scratch/restore.list" || fail "could not list the dump"
other_ext="$(as_user sh -c 'grep -E " EXTENSION " "$1.all" | grep -v -E " plpgsql( |$)" | head -3' _ "$scratch/restore.list" | cut -c1-120)"
[[ -z "$other_ext" ]] || fail "production uses a PostgreSQL extension other than plpgsql (not expected by the application): $other_ext"
run as_user sh -c 'grep -v -E "( EXTENSION |COMMENT - EXTENSION |COMMENT - SCHEMA public|COMMENT - DATABASE )" "$1.all" >"$1"' _ "$scratch/restore.list" || fail "could not filter the dump list"
SQ_USER=app run as_user "$pg_bin/pg_restore" --exit-on-error --no-owner --no-privileges --role=app_owner -L "$scratch/restore.list" -d "$REHEARSAL" "$scratch/prod.dump" || fail "pg_restore into the private cluster failed"
# Casts, operators and base types of its own in production: none are expected (the application defines none) and the
# value comparison must use only the built-in ones.
own_objects="$(sq "$REHEARSAL" -At -c "SELECT (SELECT count(*) FROM pg_cast WHERE oid >= 16384) + (SELECT count(*) FROM pg_operator WHERE oid >= 16384) + (SELECT count(*) FROM pg_type WHERE oid >= 16384 AND typtype = 'b' AND typcategory <> 'A')")"
num "own casts/operators/types" "$own_objects"
[[ "$own_objects" == 0 ]] || fail "production defines its own casts, operators or base types ($own_objects) — not expected, the rehearsal refuses to compare values with them"
COUNT_SQL="SELECT pg_catalog.string_agg(t||'='||n, ' ' ORDER BY t) FROM (SELECT relname AS t, (pg_catalog.xpath('/row/n/text()', pg_catalog.query_to_xml(pg_catalog.format('SELECT count(*) AS n FROM public.%I', relname), false, true, '')))[1]::text AS n FROM pg_catalog.pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace AND relname<>'migration_runs') x"
run sq "$REHEARSAL" -At -c "$COUNT_SQL" >"$work/counts-before.txt" || fail "could not count the rows of the copy"
copy_counts="$(cat "$work/counts-before.txt")"
echo "      OK — restored without error into a private cluster run by the temporary user «$run_user» (not root, not $app_user): $(wc -w <<<"$copy_counts") tables (restore drill)."
inject after-restore

# A frozen copy of every table before the migration, to prove afterwards that no existing value changed and no row
# was replaced. Values are never printed — only table, column and row counts.
run sq_in "$REHEARSAL" -q >/dev/null <<'SQL' || fail "could not freeze the copy before the migration"
CREATE SCHEMA rehearsal_before;
DO $$ DECLARE t record; BEGIN
  FOR t IN SELECT relname FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace LOOP
    EXECUTE format('CREATE TABLE rehearsal_before.%1$I AS TABLE public.%1$I', t.relname);
  END LOOP;
END $$;
CREATE FUNCTION rehearsal_before.changes() RETURNS TABLE(tbl text, col text, from_empty bigint, changed bigint) LANGUAGE plpgsql AS $f$
DECLARE t record; c record; pk text; cols text; n1 bigint; n2 bigint;
BEGIN
  FOR t IN SELECT relname FROM pg_class WHERE relkind='r' AND relnamespace='rehearsal_before'::regnamespace ORDER BY relname LOOP
    CONTINUE WHEN t.relname = 'migration_runs';
    SELECT string_agg(format('a.%1$I = b.%1$I', a.attname), ' AND ') INTO pk FROM pg_index i
      JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid=format('public.%I', t.relname)::regclass AND i.indisprimary;
    IF pk IS NULL THEN
      SELECT string_agg(quote_ident(attname), ',' ORDER BY attnum) INTO cols FROM pg_attribute
        WHERE attrelid=format('rehearsal_before.%I', t.relname)::regclass AND attnum>0 AND NOT attisdropped;
      EXECUTE format('SELECT count(*) FROM (SELECT md5(b::text) FROM rehearsal_before.%1$I b EXCEPT ALL SELECT md5(ROW(%2$s)::text) FROM public.%1$I) x', t.relname, cols) INTO n2;
      IF n2 > 0 THEN tbl := t.relname; col := '(row)'; from_empty := 0; changed := n2; RETURN NEXT; END IF;
    ELSE
      -- A row whose key is gone (deleted, or its key changed): never allowed.
      EXECUTE format('SELECT count(*) FROM rehearsal_before.%1$I b WHERE NOT EXISTS (SELECT 1 FROM public.%1$I a WHERE %2$s)', t.relname, pk) INTO n2;
      IF n2 > 0 THEN tbl := t.relname; col := '(row gone or key changed)'; from_empty := 0; changed := n2; RETURN NEXT; END IF;
      FOR c IN SELECT attname FROM pg_attribute WHERE attrelid=format('rehearsal_before.%I', t.relname)::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum LOOP
        EXECUTE format('SELECT count(*) FILTER (WHERE b.%1$I IS NULL OR b.%1$I::text = ''''), count(*) FROM rehearsal_before.%2$I b JOIN public.%2$I a ON %3$s WHERE a.%1$I::text IS DISTINCT FROM b.%1$I::text', c.attname, t.relname, pk) INTO n1, n2;
        IF n2 > 0 THEN tbl := t.relname; col := c.attname; from_empty := n1; changed := n2; RETURN NEXT; END IF;
      END LOOP;
    END IF;
  END LOOP;
END $f$;
SQL
# Baselines: migration runs already in production, READY TV clearings already there.
runs_before="$(sq "$REHEARSAL" -At -c "SELECT CASE WHEN to_regclass('public.migration_runs') IS NULL THEN 0 ELSE (xpath('/row/m/text()', query_to_xml('SELECT COALESCE(max(id),0) AS m FROM public.migration_runs', false, true, '')))[1]::text::bigint END")"
ready_before="$(sq "$REHEARSAL" -At -c "SELECT CASE WHEN to_regclass('public.tv_privacy_jobs') IS NULL THEN 0 ELSE (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.tv_privacy_jobs WHERE status=''READY''', false, true, '')))[1]::text::bigint END")"
# TVs already enrolled in production (v207+: a TV enrolled with Corali TV 1.22+): the migration must keep exactly those, add none
enrolled_before="$(sq "$REHEARSAL" -At -c "SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='tv_screens' AND column_name='install_id') THEN 0 ELSE (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.tv_screens WHERE install_id IS NOT NULL', false, true, '')))[1]::text::bigint END")"
num "migration runs" "$runs_before"; num "READY clearings" "$ready_before"; num "enrolled TVs" "$enrolled_before"

url() { echo "postgresql://app@/$1?host=$scratch&port=$port"; }
echo "[2/5] Migration of $version on the copy (twice, as a non-superuser login, as in production)..."
t0="$(date +%s%N)"
run as_user env DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" "$NODE" "$app_release/scripts/init-postgres.mjs" || fail "the migration failed on the copy"
t1="$(date +%s%N)"
run as_user env DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" "$NODE" "$app_release/scripts/init-postgres.mjs" >/dev/null || fail "the second migration failed on the copy"
migration_ms=$(( (t1 - t0) / 1000000 ))
run as_user env DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" "$NODE" "$app_release/scripts/post-install-check.mjs" "$app_release" "$version" --require-evidence --skip-acceptance || fail "post-install check on the copy"
runs="$(sq "$REHEARSAL" -At -c "SELECT string_agg(result, ', ' ORDER BY id) FROM public.migration_runs WHERE id > $runs_before")"
[[ "$runs" =~ ^(PASS|FAILED|ABORTED|RUNNING)(,\ (PASS|FAILED|ABORTED|RUNNING)){0,9}$ ]] || fail "unexpected migration_runs content on the copy"
echo "      Migration runs of this rehearsal on the copy: $runs"
[[ "$runs" == "PASS, PASS" ]] || fail "the migration did not pass twice"
echo "      Migration time on the copy: $(awk -v ms="$migration_ms" 'BEGIN{printf "%.1f", ms/1000}') s (an idle copy without fsync: a LOWER bound — under real load and disk it takes longer, and PMS and Booking wait meanwhile): install at a quiet hour."
inject after-migrate
case "${CORALI_REHEARSAL_TAMPER:-}" in
  value) sq "$REHEARSAL" -q -c "UPDATE public.rooms SET room_type = room_type || '-changed' WHERE id = (SELECT min(id) FROM public.rooms)" ;;
  row) sq_admin "$REHEARSAL" -q -c "SET session_replication_role = replica" -c "UPDATE public.rooms SET id = id + 1000000 WHERE id = (SELECT min(id) FROM public.rooms)" ;;
  schema) sq "$REHEARSAL" -q -c "ALTER TABLE public.rooms ALTER COLUMN room_type TYPE varchar(40)" ;;
esac
left="$(sq "$REHEARSAL" -At -c "$DUP_SQL")"
num "CHECK count" "$left"
echo "      Repeated CHECK constraints left on the copy: $left"
[[ "$left" == 0 ]] || fail "repeated CHECK constraints remain after the migration"

echo "[3/5] Data and schema after the migration..."
run sq "$REHEARSAL" -At -c "$COUNT_SQL" >"$work/counts-after.txt" || fail "could not count the rows after the migration"
after="$(cat "$work/counts-after.txt")"
"$NODE" -e '
  const parse = (s) => Object.fromEntries(s.split(" ").filter(Boolean).map((x) => x.split("=")));
  const [b, a] = [parse(process.argv[1]), parse(process.argv[2])];
  const lost = Object.keys(b).filter((t) => Number(a[t] ?? -1) < Number(b[t]));
  if (lost.length) { console.error("FAIL rows lost in: " + lost.join(", ")); process.exit(1); }
  const added = Object.keys(a).filter((t) => !(t in b));
  console.log(`      OK — ${Object.keys(b).length} tables, no row lost; ${added.length} new tables: ${added.join(", ") || "—"}`);' "$copy_counts" "$after"
# Allowed: filling a value that was empty (NULL or '') — e.g. the v158 TV power-method backfill, missing translations.
run sq "$REHEARSAL" -At -F $'\x1f' -c "SELECT tbl, col, from_empty, changed FROM rehearsal_before.changes()" >"$work/changes.txt" || fail "could not compare the values before / after the migration"
changes="$(awk -F $'\x1f' 'NF { printf "%s · %s · %s · %s\n", $1, $2, $3, $4 }' "$work/changes.txt")"
unexpected="$(awk -F $'\x1f' 'NF && $3!=$4' "$work/changes.txt")"
if [[ -n "$changes" ]]; then echo "      Values changed by the migration (table · column · were empty · changed):"; sed 's/^/        /' <<<"$changes"; fi
[[ -z "$unexpected" ]] || fail "existing values changed or rows replaced by the migration (see above; values are not shown)"
sq "$REHEARSAL" -q -c "SET client_min_messages=warning; DROP SCHEMA rehearsal_before CASCADE"
echo "      OK — no existing value replaced, no row replaced${changes:+ (only empty values filled)}: configuration, bookings, folio, users, settings …"
inject before-compare
run as_user env DATABASE_URL="$(url "$FRESH")" PMS_OWNER_ID="$owner" "$NODE" "$app_release/scripts/init-postgres.mjs" >/dev/null || fail "clean install on the copy cluster failed"
run sq "$REHEARSAL" -At -c "$SHAPE_SQL" >"$work/upgraded.txt" || fail "could not describe the upgraded schema"
run sq "$FRESH" -At -c "$SHAPE_SQL" >"$work/fresh.txt" || fail "could not describe the clean schema"
[[ -s "$work/upgraded.txt" && -s "$work/fresh.txt" ]] || fail "empty schema description"
if diff "$work/upgraded.txt" "$work/fresh.txt" >"$work/schema.diff"; then
  echo "      OK — upgraded schema = clean $version schema ($(wc -l <"$work/fresh.txt") objects compared one by one)."
else
  echo "      $(grep -c '^[<>]' "$work/schema.diff") differing objects; the first ones:" >&2; head -40 "$work/schema.diff" | clean >&2; fail "upgraded schema differs from a clean install"
fi

echo "[4/5] Room TVs as $version will see them..."
sq "$REHEARSAL" -c "SELECT r.code AS room, s.app_version AS app, CASE WHEN s.install_id IS NULL THEN 'LEGACY (not enrolled)' ELSE 'enrolled' END AS identity,
    CASE WHEN COALESCE(s.privacy_clear,0)=1 THEN COALESCE(s.privacy_executor,'gateway') ELSE 'off' END AS clearing, s.menu_lock_state AS lock
  FROM public.tv_screens s JOIN public.rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.active=1 ORDER BY r.code" | clean
enrolled="$(sq "$REHEARSAL" -At -c "SELECT count(*) FROM public.tv_screens WHERE install_id IS NOT NULL")"
num "enrolled TVs" "$enrolled"
[[ "$enrolled" == "$enrolled_before" ]] || fail "$enrolled TVs look enrolled right after the migration ($enrolled_before before it)"
ready_after="$(sq "$REHEARSAL" -At -c "SELECT count(*) FROM public.tv_privacy_jobs WHERE status='READY'")"
num "READY clearings" "$ready_after"
(( ready_after <= ready_before )) || fail "$((ready_after - ready_before)) new READY clearings after the migration"
echo "      OK — the migration enrolled no TV ($enrolled_before enrolled before and after; the others stay LEGACY until Corali TV 1.22+ enrollment) and made no clearing READY."
cat >"$work/tv-items.mjs" <<'NODE'
import { createRequire } from "node:module";
const [release, url, owner] = process.argv.slice(2);
const pg = createRequire(`${release}/package.json`)("pg");
const { loadActionRows } = await import(`${release}/scripts/action-center-load.mjs`);
const { buildActionItems } = await import(`${release}/scripts/action-center-core.mjs`);
const pool = new pg.Pool({ connectionString: url });
const { input, failed } = await loadActionRows((sql, v) => pool.query(sql, v), owner);
const items = buildActionItems(input, "el").filter((i) => i.area === "tv");
for (const i of items) console.log(`      ${i.level === "fail" ? "🔴" : i.level === "warn" ? "🟠" : "ℹ"} ${i.text}`);
if (!items.length) console.log("      (nothing for the TVs)");
if (failed.length) { console.error(`FAIL action list could not read: ${failed.join(", ")}`); process.exitCode = 1; }
const rows = (await pool.query(`SELECT r.code,s.install_id,s.privacy_clear,s.privacy_executor,s.menu_lock_state FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.owner_id=$1 AND s.active=1 AND r.active=1`, [owner])).rows;
const keys = new Set(items.map((i) => i.key));
const miss = rows.filter((r) => (r.install_id === null && Number(r.privacy_clear) === 1 && r.privacy_executor === "tv_agent" && !keys.has(`tv-legacy:${r.code}`))
  || (["UNLOCKED", "PARTIAL"].includes(r.menu_lock_state) && !keys.has(`tv-lock:${r.code}`)));
if (miss.length) { console.error(`FAIL not flagged: ${miss.map((r) => r.code).join(", ")}`); process.exitCode = 1; }
await pool.end();
NODE
user_write "$scratch/tv-items.mjs" <"$work/tv-items.mjs"
echo "      What the PMS home page and bell will flag for the TVs right after the upgrade:"
run as_user "$NODE" "$scratch/tv-items.mjs" "$app_release" "$(url "$REHEARSAL")" "$owner" >"$work/tv-items.out" 2>&1 || { clean <"$work/tv-items.out"; fail "TV flags"; }
clean <"$work/tv-items.out"
echo "      OK — every self-clearing TV without enrollment and every unlocked TV is flagged; no new READY."

echo "[5/5] Production unchanged..."
prod_psql -At -c "$SHAPE_SQL" >"$work/prod-shape-after.txt" || fail "could not read the production schema"
cmp -s "$work/prod-shape-before.txt" "$work/prod-shape-after.txt" || fail "production schema changed during the rehearsal"
[[ "$(prod_psql -At -c "SELECT count(*) FROM pg_catalog.pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace")" == "$prod_counts_before" ]] || fail "production tables changed during the rehearsal"
[[ "$(timeout -k 2 10 setsid -w runuser -u "$app_user" -- env -i PATH=/usr/bin:/bin cat -- "$prod_env" </dev/null 9>&- 2>/dev/null | head -c 65536 | sha256sum | cut -d' ' -f1)" == "$prod_env_sha" ]] || fail "production runtime.env changed during the rehearsal"
echo "      OK — production schema identical ($(wc -l <"$work/prod-shape-after.txt") objects), runtime.env identical; the private cluster and the dump are removed now."
echo
echo "UPGRADE REHEARSAL PASS — $version ($artifact_sha) over a copy of «$prod_db» (PostgreSQL $prod_version)"
