#!/usr/bin/env bash
# v206 Red Team RT-01: acceptance tests of scripts/rehearse-upgrade.sh, run from the EXACT release archive.
#
#   bash tests/rehearse-upgrade.integration.sh corali-pms-cpanel-v206-root.tar.gz
#
# Needs PostgreSQL server binaries (initdb/pg_ctl) and the «postgres» OS user (root runs it). A throw-away cluster is
# created and removed; nothing outside it is touched. «Production» there is a v204 database with data, read by an
# application role that only has the grants the PMS has.
set -Eeuo pipefail
archive="$(realpath "${1:?Usage: bash tests/rehearse-upgrade.integration.sh PACKAGE.tar.gz}")"
repo="$(cd "$(dirname "$0")/.." && pwd)"
bin="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)"
[[ -x "$bin/initdb" ]] || { echo "SKIP: no PostgreSQL server binaries"; exit 0; }
id postgres >/dev/null 2>&1 || { echo "SKIP: no postgres OS user"; exit 0; }

box="$(mktemp -d /var/tmp/corali-rehearsal-it.XXXXXX)"; chmod 755 "$box"
port=$((56000 + RANDOM % 1000))
stop() { su postgres -c "$bin/pg_ctl -D $box/data -m immediate stop" >/dev/null 2>&1 || true; rm -rf "$box" /var/tmp/corali-rehearsal-it.lock; }
trap stop EXIT
chown postgres "$box"
su postgres -c "$bin/initdb -D $box/data -A trust -U postgres >/dev/null"
# Like cPanel: pg_hba.conf admits only the users it lists (the superuser, and the PMS user for its own database) —
# any other role cannot connect, whatever its privileges.
cat >"$box/data/pg_hba.conf" <<'HBA'
local all postgres trust
host all postgres 127.0.0.1/32 trust
host all postgres ::1/128 trust
host corali_pms corali_app 127.0.0.1/32 md5
host corali_pms corali_app ::1/128 md5
HBA
chown postgres "$box/data/pg_hba.conf"
su postgres -c "$bin/pg_ctl -D $box/data -o '-p $port -k $box -c listen_addresses=localhost' -l $box/log start >/dev/null"
for _ in $(seq 50); do PGHOST=$box PGPORT=$port pg_isready -q && break; sleep 0.2; done
export PGHOST=localhost PGPORT=$port PGUSER=postgres CORALI_REHEARSAL_LOCK=/var/tmp/corali-rehearsal-it.lock
pass=0; failn=0
ok() { echo "PASS $*"; pass=$((pass + 1)); }
ko() { echo "FAIL $*"; failn=$((failn + 1)); }

# «Production»: v204 schema + data; the application role has the PMS's grants only (no superuser, no CREATEDB).
createdb corali_pms
psql -X -q -v ON_ERROR_STOP=1 -d corali_pms -f "$repo/tests/fixtures/postgres-schema-v204.sql" >/dev/null 2>&1
psql -X -q -v ON_ERROR_STOP=1 -d corali_pms >/dev/null <<'SQL'
INSERT INTO rooms(owner_id,code,room_type) VALUES ('hotel-corali','112','double'),('hotel-corali','113','double');
INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,app_version,privacy_clear,privacy_executor,menu_lock_state)
  SELECT 'hotel-corali',id,'tok-'||code,1,1,CASE code WHEN '112' THEN 11 ELSE 22 END,CASE code WHEN '112' THEN 1 ELSE 0 END,CASE code WHEN '112' THEN 'tv_agent' ELSE 'gateway' END,CASE code WHEN '112' THEN 'UNLOCKED' ELSE 'LOCKED' END FROM rooms;
INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at)
  SELECT 'hotel-corali','CR-'||id,'Guest','2026-12-01','2026-12-03','confirmed',id,20000,0,1 FROM rooms;
ALTER TABLE rate_plans ADD CONSTRAINT rate_plans_deposit_percent_check1 CHECK (deposit_percent IS NULL OR deposit_percent BETWEEN 0 AND 100);
ALTER TABLE tv_screens ADD CONSTRAINT tv_screens_power_off_mode_check1 CHECK (power_off_mode IN ('device_admin','sleep_key'));
CREATE ROLE corali_app LOGIN PASSWORD 'app-secret';
GRANT CONNECT ON DATABASE corali_pms TO corali_app;
GRANT USAGE ON SCHEMA public TO corali_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO corali_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO corali_app;
SQL
# Databases that are not the rehearsal's own: the old fixed name, a look-alike of a run name, an unrelated one.
for db in corali_upgrade_rehearsal corali_rh_20260101000000_1_deadbeef unrelated_keep; do createdb "$db"; psql -X -q -d "$db" -c "CREATE TABLE keep(x int); INSERT INTO keep VALUES (42)"; done
psql -X -q -d postgres -c "CREATE ROLE corali_rhr_20260101000000_1_deadbeef NOLOGIN"   # a look-alike role: must survive
prod_fingerprint() { pg_dump -d corali_pms --no-owner | grep -v -E '^\\(un)?restrict' | sha256sum | cut -d' ' -f1; }
prod_before="$(prod_fingerprint)"
others_ok() {
  for db in corali_upgrade_rehearsal corali_rh_20260101000000_1_deadbeef unrelated_keep; do [[ "$(psql -X -At -d "$db" -c 'SELECT x FROM keep' 2>/dev/null)" == 42 ]] || return 1; done
  [[ "$(psql -X -At -d postgres -c "SELECT count(*) FROM pg_roles WHERE rolname='corali_rhr_20260101000000_1_deadbeef'")" == 1 ]]
}
scratch_left() { psql -X -At -d postgres -c "SELECT (SELECT count(*) FROM pg_database WHERE datname ~ '^corali_rhf?_' AND datname <> 'corali_rh_20260101000000_1_deadbeef') + (SELECT count(*) FROM pg_roles WHERE rolname ~ '^corali_rhr_' AND rolname <> 'corali_rhr_20260101000000_1_deadbeef')"; }

rel="$box/release"; mkdir -p "$rel"
cp "$archive" "$rel/corali-pms-cpanel-v206-root.tar.gz"
sha="$(sha256sum "$archive" | cut -d' ' -f1)"
printf '%s  corali-pms-cpanel-v206-root.tar.gz\n' "$sha" >"$rel/corali-pms-cpanel-v206-root.tar.gz.sha256"
tar -xzf "$archive" -C "$rel"
printf 'DATABASE_URL=postgresql://corali_app:app-secret@localhost:%s/corali_pms\nPMS_OWNER_ID=hotel-corali\n' "$port" >"$box/prod.env"; chmod 600 "$box/prod.env"
rehearse() { bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$box/prod.env" --expect-sha256 "$sha" "$@"; }

# 1. A full run from the exact archive, production read by the application role.
if rehearse >"$box/r1.log" 2>&1 && grep -q "UPGRADE REHEARSAL PASS — v206 ($sha)" "$box/r1.log"; then ok "rehearsal PASS from the exact archive ($sha)"; else ko "rehearsal"; tail -30 "$box/r1.log"; fi
grep -q "read as «corali_app», read-only sessions" "$box/r1.log" && ok "production read by the application role, read-only" || ko "production role"
grep -q "Repeated CHECK constraints left on the copy: 0" "$box/r1.log" && ok "no repeated CHECK constraints after the migration" || ko "repeated checks"
grep -q "TV 112: οι ρυθμίσεις είναι ξεκλείδωτες" "$box/r1.log" && grep -q "TV 112: παλιά Corali TV" "$box/r1.log" && ok "HORIZON 112 flagged LEGACY + UNLOCKED" || ko "112 flags"
others_ok && ok "unrelated databases (incl. the old fixed name and a look-alike) survive" || ko "unrelated databases"
[[ "$(scratch_left)" == 0 ]] && ok "no scratch database or run role left" || ko "scratch left: $(scratch_left)"
grep -q "Scratch work as «corali_rhr_.*»: superuser=no, createdb=no, createrole=no, login=no (checked in psql and node)" "$box/r1.log" && ! grep -q "read as «postgres»" "$box/r1.log" && ok "copy restored and migrated by the run's own role (no superuser)" || ko "run role"
[[ "$(prod_fingerprint)" == "$prod_before" ]] && ok "production schema AND data unchanged (full pg_dump identical)" || ko "production changed"

# 2. Wrong artifact: refused before touching anything.
if bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$box/prod.env" --expect-sha256 0000 >"$box/r2.log" 2>&1; then ko "wrong artifact accepted"; else grep -q "is not the expected 0000" "$box/r2.log" && ok "a different artifact is refused" || ko "wrong-artifact message"; fi

# 3. Two concurrent rehearsals: the second stops at once (exit 3) without touching anything; the first passes.
rehearse >"$box/c1.log" 2>&1 & first=$!
for _ in $(seq 100); do [[ "$(scratch_left)" != 0 ]] && break; sleep 0.1; done
set +e; rehearse >"$box/c2.log" 2>&1; second=$?; wait "$first"; first_rc=$?; set -e
[[ "$second" == 3 ]] && grep -q "another upgrade rehearsal is running" "$box/c2.log" && ok "a concurrent second rehearsal is refused (exit 3)" || ko "concurrency: second rc=$second"
[[ "$first_rc" == 0 ]] && ok "the first rehearsal is unaffected and passes" || { ko "concurrency: first rc=$first_rc"; tail -20 "$box/c1.log"; }

# 4. Injected failures at three points: non-zero exit, nothing left behind, production untouched.
for at in after-restore after-migrate before-compare; do
  set +e; CORALI_REHEARSAL_FAIL_AT=$at rehearse >"$box/f-$at.log" 2>&1; rc=$?; set -e
  if [[ "$rc" != 0 ]] && grep -q "INJECTED_FAILURE $at" "$box/f-$at.log" && [[ "$(scratch_left)" == 0 ]] && others_ok && [[ "$(prod_fingerprint)" == "$prod_before" ]]; then
    ok "failure injected $at → exit $rc, scratch databases dropped, unrelated databases and production untouched"
  else ko "failure $at (rc=$rc, left=$(scratch_left))"; fi
done

# 5. Interruption (SIGTERM while working): cleaned up.
bash "$rel/scripts/rehearse-upgrade.sh" --prod-env "$box/prod.env" --expect-sha256 "$sha" >"$box/i.log" 2>&1 & pid=$!
for _ in $(seq 200); do [[ "$(scratch_left)" != 0 ]] && break; sleep 0.1; done
sleep 1; kill -TERM "$pid" 2>/dev/null; set +e; wait "$pid"; rc=$?; set -e
sleep 1
[[ "$rc" != 0 && "$(scratch_left)" == 0 ]] && others_ok && [[ "$(prod_fingerprint)" == "$prod_before" ]] && ok "interrupted (SIGTERM) → exit $rc, cleaned up" || ko "interruption (rc=$rc, left=$(scratch_left))"
[[ -z "$(ls -d /root/corali-rehearsal.* 2>/dev/null)" ]] && ok "no work folder (dump) left in /root" || ko "work folder left"

echo "Rehearsal acceptance: $pass PASS, $failn FAIL"
[[ "$failn" == 0 ]]
