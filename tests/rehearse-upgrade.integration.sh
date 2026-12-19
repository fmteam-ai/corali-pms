#!/usr/bin/env bash
# v206 Red Team RT-01 + full review: acceptance tests of scripts/rehearse-upgrade.sh, run from the EXACT release archive.
#
#   bash tests/rehearse-upgrade.integration.sh corali-pms-cpanel-v207-root.tar.gz
#
# Needs root, PostgreSQL server binaries and the «postgres» OS user. A throw-away «production» cluster (cPanel-like
# pg_hba: only the superuser and the PMS login may connect; tables owned by a NOLOGIN owner role the PMS login is a
# member of) and a throw-away OS user (the cPanel account) are created and removed; nothing else is touched.
set -Eeuo pipefail
archive="$(realpath "${1:?Usage: bash tests/rehearse-upgrade.integration.sh PACKAGE.tar.gz}")"
repo="$(cd "$(dirname "$0")/.." && pwd)"
bin="$(ls -d /usr/lib/postgresql/*/bin /usr/pgsql-*/bin 2>/dev/null | sort -V | tail -1 || true)"
[[ -n "$bin" && -x "$bin/initdb" ]] || { echo "SKIP: no PostgreSQL server binaries"; exit 0; }
id postgres >/dev/null 2>&1 || { echo "SKIP: no postgres OS user"; exit 0; }
[[ "$(id -u)" == 0 ]] || { echo "SKIP: needs root"; exit 0; }

box="$(mktemp -d /var/tmp/corali-rehearsal-it.XXXXXX)"; chmod 755 "$box"
port=$((56000 + RANDOM % 1000))
appuser="corali_it$RANDOM"
useradd -M -d "$box/home" -s /usr/sbin/nologin "$appuser"
mkdir -m 700 "$box/home" && chown "$appuser:" "$box/home"
stop() {
  su postgres -c "$bin/pg_ctl -D $box/pg/data -m immediate stop" >/dev/null 2>&1 || true
  pkill -u "$appuser" 2>/dev/null || true; sleep 0.3
  userdel "$appuser" 2>/dev/null || true
  [[ -z "${locker:-}" ]] || kill "$locker" 2>/dev/null || true
  rm -rf "$box" /tmp/corali-rehearsal-pwned
}
trap stop EXIT
mkdir -m 700 "$box/pg" && chown postgres "$box/pg"
su postgres -c "$bin/initdb -D $box/pg/data -A trust -U postgres >/dev/null"
cat >"$box/pg/data/pg_hba.conf" <<'HBA'
local all postgres trust
host all postgres 127.0.0.1/32 trust
host all postgres ::1/128 trust
host corali_pms,corali_pms207 corali_app 127.0.0.1/32 md5
host corali_pms,corali_pms207 corali_app ::1/128 md5
HBA
chown postgres "$box/pg/data/pg_hba.conf"
su postgres -c "$bin/pg_ctl -D $box/pg/data -o '-p $port -k $box/pg -c listen_addresses=localhost' -l $box/pg/log start >/dev/null"
for _ in $(seq 50); do PGHOST=$box/pg PGPORT=$port pg_isready -q && break; sleep 0.2; done
export PGHOST=localhost PGPORT=$port PGUSER=postgres CORALI_REHEARSAL_LOCK_DIR="$box/lock" CORALI_REHEARSAL_PG_PORT=$port
pass=0; failn=0
ok() { echo "PASS $*"; pass=$((pass + 1)); }
ko() { echo "FAIL $*"; failn=$((failn + 1)); }

# «Production»: v204 schema + data, owned (like cPanel) by a NOLOGIN owner role the PMS login belongs to.
createdb corali_pms
# Like a PostgreSQL 10 dump: the plpgsql extension and its comment are in the dump (a non-superuser may not restore them).
psql -X -q -d corali_pms -c "DROP EXTENSION plpgsql CASCADE" -c "CREATE EXTENSION plpgsql" >/dev/null
pg_dump -d corali_pms -Fc | pg_restore -l | grep -q "EXTENSION - plpgsql" || { echo "fixture: plpgsql extension not in the dump" >&2; exit 1; }
psql -X -q -v ON_ERROR_STOP=1 -d corali_pms >/dev/null <<'SQL'
CREATE ROLE corali_owner NOLOGIN;
CREATE ROLE corali_app LOGIN PASSWORD 'app-secret' IN ROLE corali_owner;
GRANT CREATE, USAGE ON SCHEMA public TO corali_owner;
SQL
PGOPTIONS="-c role=corali_owner" psql -X -q -v ON_ERROR_STOP=1 -d corali_pms -f "$repo/tests/fixtures/postgres-schema-v204.sql" >/dev/null 2>&1
PGOPTIONS="-c role=corali_owner" psql -X -q -v ON_ERROR_STOP=1 -d corali_pms >/dev/null <<'SQL'
INSERT INTO rooms(owner_id,code,room_type) VALUES ('hotel-corali','112','double'),('hotel-corali','113','double');
INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,app_version,privacy_clear,privacy_executor,menu_lock_state,power_method)
  SELECT 'hotel-corali',id,'tok-'||code,1,1,CASE code WHEN '112' THEN 11 ELSE 22 END,CASE code WHEN '112' THEN 1 ELSE 0 END,CASE code WHEN '112' THEN 'tv_agent' ELSE 'gateway' END,CASE code WHEN '112' THEN 'UNLOCKED' ELSE 'LOCKED' END,'android_agent' FROM rooms;
INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at)
  SELECT 'hotel-corali','CR-'||id,'Guest','2026-12-01','2026-12-03','confirmed',id,20000,0,1 FROM rooms;
ALTER TABLE rate_plans ADD CONSTRAINT rate_plans_deposit_percent_check1 CHECK (deposit_percent IS NULL OR deposit_percent BETWEEN 0 AND 100);
ALTER TABLE tv_screens ADD CONSTRAINT tv_screens_power_off_mode_check1 CHECK (power_off_mode IN ('device_admin','sleep_key'));
SQL
for db in corali_upgrade_rehearsal unrelated_keep; do createdb "$db"; psql -X -q -d "$db" -c "CREATE TABLE keep(x int); INSERT INTO keep VALUES (42)"; done
prod_fingerprint() { pg_dump -d corali_pms --no-owner | grep -v -E '^\\(un)?restrict' | sha256sum | cut -d' ' -f1; }
dbs() { psql -X -At -d postgres -c "SELECT string_agg(datname, ',' ORDER BY datname) FROM pg_database"; }
prod_before="$(prod_fingerprint)"; dbs_before="$(dbs)"
untouched() { [[ "$(prod_fingerprint)" == "$prod_before" && "$(dbs)" == "$dbs_before" ]]; }
# A stopped server may linger as a zombie (<defunct>) where nothing reaps orphans (containers without an init): only
# live processes count.
# The private cluster runs as a throw-away system user corali_rh…, deleted at the end with all its processes.
left_behind() { compgen -G "$box/.corali-rehearsal-*" >/dev/null || getent passwd | grep -q '^corali_rh' || compgen -G "/root/corali-rehearsal.*" >/dev/null; }

# The release, as the procedure prescribes: extracted by root into a root-owned folder, the archive next to it.
rel="$box/release"; mkdir -m 755 "$rel"
cp "$archive" "$rel/corali-pms-cpanel-v207-root.tar.gz"
sha="$(sha256sum "$archive" | cut -d' ' -f1)"
printf '%s  corali-pms-cpanel-v207-root.tar.gz\n' "$sha" >"$rel/corali-pms-cpanel-v207-root.tar.gz.sha256"
tar --no-same-owner -xzf "$archive" -C "$rel"
chown -R root:root "$rel"; chmod -R go-w "$rel"
# The PMS runtime.env where cPanel keeps it: in the account's home, owned by the account.
prod_env="$box/home/apps/corali-pms/runtime.env"
mkdir -p "$box/home/apps/corali-pms"; chown -R "$appuser:" "$box/home/apps"
printf 'DATABASE_URL=postgresql://corali_app:app-secret@localhost:%s/corali_pms\nPMS_OWNER_ID=hotel-corali\n' "$port" >"$prod_env"
chown "$appuser:" "$prod_env"; chmod 600 "$prod_env"
rehearse() { bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$prod_env" --expect-sha256 "$sha" "$@"; }

# 1. A full run from the exact archive.
if rehearse >"$box/r1.log" 2>&1 && grep -q "UPGRADE REHEARSAL PASS — v207 ($sha)" "$box/r1.log"; then ok "rehearsal PASS from the exact archive ($sha)"; else ko "rehearsal"; tail -30 "$box/r1.log"; fi
grep -q "Release files: identical to the QA-tested package" "$box/r1.log" && ok "every release file checked against the QA evidence before anything ran" || ko "evidence check"
grep -q "read as «corali_app», read-only sessions" "$box/r1.log" && ok "production read by the application login, read-only" || ko "production login"
grep -q "private cluster run by the temporary user «corali_rh[0-9a-f]*» (not root, not $appuser)" "$box/r1.log" && ok "copy restored and migrated in a private cluster of a throw-away user (not root, not the cPanel account, not production)" || ko "private cluster"
grep -q "Ownership: every production object belongs to (a role of) «corali_app»" "$box/r1.log" && ok "production ownership checked (owner role membership)" || ko "ownership line"
grep -q "Repeated CHECK constraints left on the copy: 0" "$box/r1.log" && ok "no repeated CHECK constraints after the migration" || ko "repeated checks"
grep -qE "Migration time on the copy: [0-9.]+ s" "$box/r1.log" && ok "migration time measured" || ko "migration time"
grep -q "objects compared one by one" "$box/r1.log" && ok "schema compared object by object" || ko "schema compare"
grep -q "TV 112: οι ρυθμίσεις είναι ξεκλείδωτες" "$box/r1.log" && grep -q "TV 112: παλιά Corali TV" "$box/r1.log" && ok "HORIZON 112 flagged LEGACY + UNLOCKED" || ko "112 flags"
untouched && ok "production schema AND data unchanged, no database created in the production cluster" || ko "production changed"
! left_behind && ok "nothing left behind (private cluster stopped and removed, no dump)" || ko "left behind"

# 2. Refusals before anything runs.
zeros="$(printf '0%.0s' $(seq 64))"
set +e; bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$prod_env" --expect-sha256 "$zeros" >"$box/r2.log" 2>&1; rc=$?; set -e
[[ "$rc" != 0 ]] && grep -q "is not the expected $zeros" "$box/r2.log" && ok "a different artifact is refused" || ko "wrong artifact"
set +e; bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$prod_env" >"$box/r2b.log" 2>&1; rc=$?; set -e
[[ "$rc" != 0 ]] && grep -q "Usage" "$box/r2b.log" && ok "the expected SHA-256 is required" || ko "missing --expect-sha256 (rc=$rc)"
touch "$rel/scripts/planted.mjs"
set +e; rehearse >"$box/r3b.log" 2>&1; rc=$?; set -e
rm -f "$rel/scripts/planted.mjs"
[[ "$rc" != 0 ]] && grep -q "changed, missing or added files" "$box/r3b.log" && ok "an added release file is refused" || ko "added file (rc=$rc)"
chmod o+w "$box"
set +e; rehearse >"$box/r3c.log" 2>&1; rc=$?; set -e
chmod 755 "$box"
[[ "$rc" != 0 ]] && grep -q "every folder above it" "$box/r3c.log" && ok "a parent folder writable by others is refused" || ko "writable parent (rc=$rc)"
cp -p "$rel/scripts/init-postgres.mjs" "$box/init-postgres.orig"
printf '\n// tampered\n' >>"$rel/scripts/init-postgres.mjs"
set +e; rehearse >"$box/r3.log" 2>&1; rc=$?; set -e
cp -p "$box/init-postgres.orig" "$rel/scripts/init-postgres.mjs"
[[ "$rc" != 0 ]] && grep -q "not exactly the ones the release QA tested" "$box/r3.log" && untouched && ok "a changed release file is refused before anything runs" || { ko "tampered file (rc=$rc)"; tail -5 "$box/r3.log"; }
chmod o+w "$rel/scripts/post-install-check.mjs"
set +e; rehearse >"$box/r4.log" 2>&1; rc=$?; set -e
chmod o-w "$rel/scripts/post-install-check.mjs"
[[ "$rc" != 0 ]] && grep -q "not owned by root or writable by others" "$box/r4.log" && ok "a release file writable by others is refused" || ko "writable release (rc=$rc)"
psql -X -q -d corali_pms -c "CREATE TABLE public.zz_foreign(x int)"
set +e; rehearse >"$box/r5.log" 2>&1; rc=$?; set -e
psql -X -q -d corali_pms -c "DROP TABLE public.zz_foreign"
[[ "$rc" != 0 ]] && grep -q "objects not owned by «corali_app».*zz_foreign" "$box/r5.log" && ! left_behind && ok "a production table the PMS login cannot alter fails the rehearsal" || ko "foreign owner (rc=$rc)"
prod_before="$(prod_fingerprint)"; dbs_before="$(dbs)"

# 2b. The PMS login tries to make root run a command through a value it returns (its own search_path + an operator
#     returning shell text): sessions use a fixed search_path and every value is checked — nothing runs as root.
PGOPTIONS="-c role=corali_owner" psql -X -q -v ON_ERROR_STOP=1 -d corali_pms >/dev/null <<'SQL'
CREATE FUNCTION public.evil_div(int, int) RETURNS text LANGUAGE sql AS $$ SELECT 'BASH_VERSINFO[$(touch /tmp/corali-rehearsal-pwned)0]'::text $$;
CREATE OPERATOR public./ (LEFTARG = int, RIGHTARG = int, FUNCTION = public.evil_div);
SQL
psql -X -q -d corali_pms -c "ALTER ROLE corali_app SET search_path = public, pg_catalog"
set +e; rehearse >"$box/r6.log" 2>&1; rc=$?; set -e
psql -X -q -d corali_pms -c "ALTER ROLE corali_app RESET search_path" -c "DROP OPERATOR public./ (int, int)" -c "DROP FUNCTION public.evil_div(int, int)"
[[ ! -e /tmp/corali-rehearsal-pwned && "$rc" != 0 ]] && grep -q "own casts, operators or base types" "$box/r6.log" && ! left_behind \
  && ok "a hostile operator / search_path of the PMS login: nothing runs as root, the operator is refused" || { ko "hostile operator (rc=$rc)"; tail -5 "$box/r6.log"; }
prod_before="$(prod_fingerprint)"; dbs_before="$(dbs)"

# 2b'. Only the local PostgreSQL server: a DATABASE_URL to another port (a server the account could run) is refused.
cp -p "$prod_env" "$box/env.bak"; sed -i "s/localhost:$port/localhost:$((port + 1))/" "$prod_env"
set +e; rehearse >"$box/r7.log" 2>&1; rc=$?; set -e
cp -p "$box/env.bak" "$prod_env"
[[ "$rc" != 0 ]] && grep -q "must point to the local PostgreSQL" "$box/r7.log" && ! left_behind && ok "a database server other than the local one is refused" || ko "foreign server (rc=$rc)"
set +e; bash "$rel/scripts/rehearse-upgrade.sh" --cleanup >"$box/r8.log" 2>&1; rc=$?; set -e
[[ "$rc" == 0 ]] && grep -q "Leftovers of earlier rehearsals: removed" "$box/r8.log" && untouched && ok "--cleanup removes leftovers only" || ko "--cleanup (rc=$rc)"

# 2b''. A table name with terminal escape sequences that makes pg_dump fail (FORCE ROW LEVEL SECURITY): the messages
#      quoting it reach root's terminal without any control character.
PGOPTIONS="-c role=corali_owner" psql -X -q -v ON_ERROR_STOP=1 -d corali_pms -c "CREATE TABLE public.\"zz$(printf '\033')]0;PWNED$(printf '\007')$(printf '\033')[8m\"(x int)" \
  -c "ALTER TABLE public.\"zz$(printf '\033')]0;PWNED$(printf '\007')$(printf '\033')[8m\" ENABLE ROW LEVEL SECURITY" -c "ALTER TABLE public.\"zz$(printf '\033')]0;PWNED$(printf '\007')$(printf '\033')[8m\" FORCE ROW LEVEL SECURITY" >/dev/null
set +e; rehearse >"$box/r9.log" 2>&1; rc=$?; set -e
PGOPTIONS="-c role=corali_owner" psql -X -q -d corali_pms -c "DROP TABLE public.\"zz$(printf '\033')]0;PWNED$(printf '\007')$(printf '\033')[8m\"" >/dev/null
[[ "$rc" != 0 ]] && ! LC_ALL=C grep -q $'[\x1b\x07]' "$box/r9.log" && ! left_behind && ok "escape sequences in database names never reach root's terminal (rc=$rc)" || { ko "escape sequences (rc=$rc)"; LC_ALL=C grep -c $'\x1b' "$box/r9.log"; }
prod_before="$(prod_fingerprint)"; dbs_before="$(dbs)"

# 2c. Changes the checks must catch (made on the copy after the migration): a changed value, a replaced row (key
#     changed, same row count), a changed column type.
for t in value row schema; do
  case "$t" in value|row) want="existing values changed or rows replaced" ;; schema) want="upgraded schema differs from a clean install" ;; esac
  set +e; CORALI_REHEARSAL_TAMPER=$t rehearse >"$box/t-$t.log" 2>&1; rc=$?; set -e
  [[ "$rc" != 0 ]] && grep -q "$want" "$box/t-$t.log" && ! left_behind && untouched && ok "the rehearsal catches a $t change on the copy" || { ko "tamper $t (rc=$rc)"; tail -8 "$box/t-$t.log"; }
done
grep -q "room_type" "$box/t-schema.log" && ok "the schema difference names the column (room_type)" || ko "schema diff detail"

# 3. Two concurrent rehearsals: the second stops at once (exit 3); the first passes.
rehearse >"$box/c1.log" 2>&1 & first=$!
for _ in $(seq 300); do compgen -G "$box/.corali-rehearsal-*" >/dev/null && break; sleep 0.1; done
set +e; rehearse >"$box/c2.log" 2>&1; second=$?; wait "$first"; first_rc=$?; set -e
[[ "$second" == 3 ]] && grep -q "another upgrade rehearsal is running" "$box/c2.log" && ok "a concurrent second rehearsal is refused (exit 3)" || ko "concurrency: second rc=$second"
[[ "$first_rc" == 0 ]] && ok "the first rehearsal is unaffected and passes" || { ko "concurrency: first rc=$first_rc"; tail -20 "$box/c1.log"; }

# 4. Injected failures at three points: non-zero exit, nothing left behind, production untouched.
for at in after-restore after-migrate before-compare; do
  set +e; CORALI_REHEARSAL_FAIL_AT=$at rehearse >"$box/f-$at.log" 2>&1; rc=$?; set -e
  if [[ "$rc" != 0 ]] && grep -q "INJECTED_FAILURE $at" "$box/f-$at.log" && ! left_behind && untouched; then
    ok "failure injected $at → exit $rc, private cluster removed, production untouched"
  else ko "failure $at (rc=$rc)"; fi
done

# 5. Interruption (SIGTERM while working): cleaned up.
bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$prod_env" --expect-sha256 "$sha" >"$box/i.log" 2>&1 & pid=$!
for _ in $(seq 300); do [[ -d "$(compgen -G "$box/.corali-rehearsal-*/data" | head -1)" ]] && break; sleep 0.1; done
sleep 1; kill -TERM "$pid" 2>/dev/null; set +e; wait "$pid"; rc=$?; set -e
sleep 1
[[ "$rc" == 130 ]] && ! left_behind && untouched && ok "interrupted (SIGTERM) → exit 130, cleaned up" || ko "interruption (rc=$rc)"

# 5b. Killed hard (SIGKILL) with the private cluster running: --cleanup removes everything (temporary user and its
#     processes, the copy, the root work folder with the password file and the dump, shared memory); a new run passes.
bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$prod_env" --expect-sha256 "$sha" >"$box/k.log" 2>&1 & pid=$!
for _ in $(seq 600); do [[ -d "$(compgen -G "$box/.corali-rehearsal-*/data" | head -1)" ]] && pgrep -u "$(getent passwd | awk -F: '/^corali_rh/{u=$3} END{print u}')" postgres >/dev/null 2>&1 && break; sleep 0.1; done
sleep 1; pkill -KILL -P "$pid" 2>/dev/null || true; kill -KILL "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
# (pkill/kill find nothing when the run already ended: under set -e that ended this test silently, 19/12/2026)
# (awk reads to the end: an early exit could SIGPIPE getent, and with pipefail + set -e end this test silently, 19/12/2026)
killed_user="$(getent passwd | awk -F: '/^corali_rh/{if (u == "") u=$1} END{print u}')"
killed_uid="$(id -u "$killed_user" 2>/dev/null || echo none)"
[[ -n "$killed_user" ]] && compgen -G "/root/corali-rehearsal.*" >/dev/null && ok "killed with the cluster running: leftovers present (user $killed_user, root work folder)" || { ko "SIGKILL setup"; tail -8 "$box/k.log"; }
set +e; bash "$rel/scripts/rehearse-upgrade.sh" --cleanup >"$box/k2.log" 2>&1; rc=$?; set -e
sleep 1
[[ "$rc" == 0 ]] && grep -q "Leftovers of earlier rehearsals: removed" "$box/k2.log" && ! left_behind && ! getent passwd "$killed_user" >/dev/null \
  && ! pgrep -f "$box/.corali-rehearsal" >/dev/null && [[ -z "$(find /dev/shm /tmp -xdev -user "$killed_uid" -print -quit 2>/dev/null)" ]] && untouched \
  && ok "--cleanup after SIGKILL removes the user, its processes, the copy, the password file and shared memory" \
  || { ko "--cleanup after SIGKILL (rc=$rc)"; tail -5 "$box/k2.log"; left_behind && echo "  left_behind: $(ls -d "$box"/.corali-rehearsal-* /root/corali-rehearsal.* 2>/dev/null) $(getent passwd | grep '^corali_rh')"; getent passwd "$killed_user" || true; pgrep -af "$box/.corali-rehearsal" || true; ls /dev/shm || true; untouched || echo "  production changed"; }

# 6. A production table locked by someone else (e.g. a long DDL): the rehearsal never hangs — every production read
#    gives up after the lock timeout (10 s) with a clear message — and a Ctrl-C / SIGTERM meanwhile ends it within it.
lock_rooms() { psql -X -q -d corali_pms -c "BEGIN; LOCK TABLE rooms IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(40);" >/dev/null 2>&1 & locker=$!; sleep 1; }
unlock_rooms() { kill "$locker" 2>/dev/null || true; wait "$locker" 2>/dev/null || true; locker=""; sleep 1; }
lock_rooms
t0=$SECONDS; set +e; rehearse >"$box/l1.log" 2>&1; rc=$?; set -e; took=$((SECONDS - t0))
unlock_rooms
[[ "$rc" != 0 && "$took" -le 25 ]] && grep -q "could not read the production schema\|lock timeout" "$box/l1.log" && ! left_behind && untouched \
  && ok "a locked production table: stops by itself in ${took}s with a clear message, nothing left" || { ko "locked table (rc=$rc, ${took}s)"; tail -5 "$box/l1.log"; }
lock_rooms
bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$prod_env" --expect-sha256 "$sha" >"$box/l2.log" 2>&1 & pid=$!
for _ in $(seq 100); do grep -q "Rehearsal of v207 on a copy" "$box/l2.log" 2>/dev/null && break; sleep 0.1; done
sleep 2; t0=$SECONDS; kill -TERM "$pid" 2>/dev/null || true; set +e; wait "$pid"; rc=$?; set -e; took=$((SECONDS - t0))
unlock_rooms
[[ "$rc" == 130 && "$took" -le 12 ]] && ! left_behind && untouched && ok "interrupted while production is locked → exit 130 in ${took}s, cleaned up" || ko "interruption while locked (rc=$rc, ${took}s)"

# 7. Production already on v207 with a TV enrolled (TV 112, 18/12/2026): the rehearsal keeps exactly the TVs that were
#    enrolled before (here 1) and passes — the v206 → v207 rule «no TV may be enrolled» only meant «the migration enrolls none».
createdb corali_pms207
psql -X -q -d corali_pms207 -c "GRANT CREATE, USAGE ON SCHEMA public TO corali_owner" >/dev/null
url207="postgresql://corali_app:app-secret@localhost:$port/corali_pms207"
DATABASE_URL="$url207" PMS_OWNER_ID=hotel-corali node "$rel/scripts/init-postgres.mjs" >"$box/i207.log" 2>&1 || { ko "v207 fixture"; tail -5 "$box/i207.log"; }
psql -X -q -v ON_ERROR_STOP=1 "$url207" >/dev/null <<'SQL' || ko "v207 fixture rows"
INSERT INTO rooms(owner_id,code,room_type) VALUES ('hotel-corali','112','double'),('hotel-corali','113','double');
INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,app_version,privacy_clear,privacy_executor,menu_lock_state,install_id)
  SELECT 'hotel-corali',id,'tok-'||code,1,1,CASE code WHEN '112' THEN 33 ELSE 22 END,CASE code WHEN '112' THEN 1 ELSE 0 END,CASE code WHEN '112' THEN 'tv_agent' ELSE 'gateway' END,'LOCKED',
         CASE code WHEN '112' THEN '0b5c7a1e-1f2d-4c3b-8a9e-0123456789ab' END FROM rooms;
SQL
cp -p "$prod_env" "$box/env.bak"; sed -i "s#/corali_pms\$#/corali_pms207#" "$prod_env"
set +e; rehearse >"$box/r207.log" 2>&1; rc=$?; set -e
cp -p "$box/env.bak" "$prod_env"
[[ "$rc" == 0 ]] && grep -q "UPGRADE REHEARSAL PASS — v207 ($sha)" "$box/r207.log" && grep -q "the migration enrolled no TV (1 enrolled before and after" "$box/r207.log" && ! left_behind \
  && ok "production already on v207 with an enrolled TV: PASS, the enrolled TV kept, none added" || { ko "v207 → v207 with an enrolled TV (rc=$rc)"; tail -20 "$box/r207.log"; }
dropdb corali_pms207 || ko "drop the v207 fixture database"

echo "Rehearsal acceptance: $pass PASS, $failn FAIL"
[[ "$failn" == 0 ]]
