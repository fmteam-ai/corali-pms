#!/usr/bin/env bash
# v206 Red Team RT-01 + full review: acceptance tests of scripts/rehearse-upgrade.sh, run from the EXACT release archive.
#
#   bash tests/rehearse-upgrade.integration.sh corali-pms-cpanel-v206-root.tar.gz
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
  rm -rf "$box" /var/tmp/corali-rehearsal-it.lock
}
trap stop EXIT
mkdir -m 700 "$box/pg" && chown postgres "$box/pg"
su postgres -c "$bin/initdb -D $box/pg/data -A trust -U postgres >/dev/null"
cat >"$box/pg/data/pg_hba.conf" <<'HBA'
local all postgres trust
host all postgres 127.0.0.1/32 trust
host all postgres ::1/128 trust
host corali_pms corali_app 127.0.0.1/32 md5
host corali_pms corali_app ::1/128 md5
HBA
chown postgres "$box/pg/data/pg_hba.conf"
su postgres -c "$bin/pg_ctl -D $box/pg/data -o '-p $port -k $box/pg -c listen_addresses=localhost' -l $box/pg/log start >/dev/null"
for _ in $(seq 50); do PGHOST=$box/pg PGPORT=$port pg_isready -q && break; sleep 0.2; done
export PGHOST=localhost PGPORT=$port PGUSER=postgres CORALI_REHEARSAL_LOCK=/var/tmp/corali-rehearsal-it.lock
pass=0; failn=0
ok() { echo "PASS $*"; pass=$((pass + 1)); }
ko() { echo "FAIL $*"; failn=$((failn + 1)); }

# «Production»: v204 schema + data, owned (like cPanel) by a NOLOGIN owner role the PMS login belongs to.
createdb corali_pms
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
left_behind() { compgen -G "$box/home/.corali-rehearsal-*" >/dev/null || ps -u "$appuser" -o stat=,comm= 2>/dev/null | grep -v '^Z' | grep -q postgres || compgen -G "/root/corali-rehearsal.*" >/dev/null; }

# The release, as the procedure prescribes: extracted by root into a root-owned folder, the archive next to it.
rel="$box/release"; mkdir -m 755 "$rel"
cp "$archive" "$rel/corali-pms-cpanel-v206-root.tar.gz"
sha="$(sha256sum "$archive" | cut -d' ' -f1)"
printf '%s  corali-pms-cpanel-v206-root.tar.gz\n' "$sha" >"$rel/corali-pms-cpanel-v206-root.tar.gz.sha256"
tar --no-same-owner -xzf "$archive" -C "$rel"
chown -R root:root "$rel"; chmod -R go-w "$rel"
printf 'DATABASE_URL=postgresql://corali_app:app-secret@localhost:%s/corali_pms\nPMS_OWNER_ID=hotel-corali\n' "$port" >"$box/prod.env"
chown "$appuser:" "$box/prod.env"; chmod 600 "$box/prod.env"
rehearse() { bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$box/prod.env" --expect-sha256 "$sha" "$@"; }

# 1. A full run from the exact archive.
if rehearse >"$box/r1.log" 2>&1 && grep -q "UPGRADE REHEARSAL PASS — v206 ($sha)" "$box/r1.log"; then ok "rehearsal PASS from the exact archive ($sha)"; else ko "rehearsal"; tail -30 "$box/r1.log"; fi
grep -q "Release files: identical to the QA-tested package" "$box/r1.log" && ok "every release file checked against the QA evidence before anything ran" || ko "evidence check"
grep -q "read as «corali_app», read-only sessions" "$box/r1.log" && ok "production read by the application login, read-only" || ko "production login"
grep -q "private cluster run by «$appuser» (not root)" "$box/r1.log" && ok "copy restored and migrated in a private cluster of the application OS user (not root, not production)" || ko "private cluster"
grep -q "Ownership: every production object belongs to (a role of) «corali_app»" "$box/r1.log" && ok "production ownership checked (owner role membership)" || ko "ownership line"
grep -q "Repeated CHECK constraints left on the copy: 0" "$box/r1.log" && ok "no repeated CHECK constraints after the migration" || ko "repeated checks"
grep -qE "Migration time on the copy: [0-9.]+ s" "$box/r1.log" && ok "migration time measured" || ko "migration time"
grep -q "objects compared one by one" "$box/r1.log" && ok "schema compared object by object" || ko "schema compare"
grep -q "TV 112: οι ρυθμίσεις είναι ξεκλείδωτες" "$box/r1.log" && grep -q "TV 112: παλιά Corali TV" "$box/r1.log" && ok "HORIZON 112 flagged LEGACY + UNLOCKED" || ko "112 flags"
untouched && ok "production schema AND data unchanged, no database created in the production cluster" || ko "production changed"
! left_behind && ok "nothing left behind (private cluster stopped and removed, no dump)" || ko "left behind"

# 2. Refusals before anything runs.
set +e; bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$box/prod.env" --expect-sha256 0000 >"$box/r2.log" 2>&1; rc=$?; set -e
[[ "$rc" != 0 ]] && grep -q "is not the expected 0000" "$box/r2.log" && ok "a different artifact is refused" || ko "wrong artifact"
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

# 3. Two concurrent rehearsals: the second stops at once (exit 3); the first passes.
rehearse >"$box/c1.log" 2>&1 & first=$!
for _ in $(seq 300); do compgen -G "$box/home/.corali-rehearsal-*" >/dev/null && break; sleep 0.1; done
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
bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$box/prod.env" --expect-sha256 "$sha" >"$box/i.log" 2>&1 & pid=$!
for _ in $(seq 300); do [[ -d "$(compgen -G "$box/home/.corali-rehearsal-*/data" | head -1)" ]] && break; sleep 0.1; done
sleep 1; kill -TERM "$pid" 2>/dev/null; set +e; wait "$pid"; rc=$?; set -e
sleep 1
[[ "$rc" != 0 ]] && ! left_behind && untouched && ok "interrupted (SIGTERM) → exit $rc, cleaned up" || ko "interruption (rc=$rc)"

echo "Rehearsal acceptance: $pass PASS, $failn FAIL"
[[ "$failn" == 0 ]]
