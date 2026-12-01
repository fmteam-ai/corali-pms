#!/usr/bin/env bash
# Clean-install test of INSTALL-TEST-ENV.sh with the REAL release archive, a REAL PostgreSQL (temporary cluster with
# a "production" and a "test" database / user) and a fake production layout (apps, backups, runtime.env). Checks the
# refusals first, then a full first installation into empty roots, then that production stayed byte-identical.
#
#   bash tests/install-test-env.integration.sh corali-pms-cpanel-v207-root.tar.gz [REPORT.md]
set -euo pipefail
archive="$(realpath "${1:?archive}")"; report="${2:-}"
[[ "$(id -u)" == 0 ]] || { echo "Run as root (the temporary PostgreSQL runs as the postgres user)" >&2; exit 2; }
pgbin="/usr/lib/postgresql/$(ls /usr/lib/postgresql | sort -n | tail -1)/bin"
[[ -x "$pgbin/initdb" ]] || { echo "PostgreSQL server binaries not found" >&2; exit 2; }
sandbox="$(mktemp -d /tmp/corali-testenv-XXXXXX)"; chmod 755 "$sandbox"
pgdir="$sandbox/pg"; mkdir -p "$pgdir"; chown postgres:postgres "$pgdir"
port="$(node -e "const n=require('net').createServer();n.listen(0,'127.0.0.1',()=>{console.log(n.address().port);n.close()})")"
log() { echo "$*"; [[ -z "$report" ]] || echo "$*" >> "$report"; }
cleanup() { su postgres -c "$pgbin/pg_ctl -D $pgdir/data -m fast stop" >/dev/null 2>&1 || true; [[ "$sandbox" == /tmp/corali-testenv-* ]] && rm -rf "$sandbox"; }
trap cleanup EXIT
su postgres -c "$pgbin/initdb -D $pgdir/data -A md5 -U postgres --pwfile=<(echo adminpw) >/dev/null" 2>/dev/null || su postgres -c "echo adminpw > $pgdir/pw && $pgbin/initdb -D $pgdir/data -A md5 -U postgres --pwfile=$pgdir/pw >/dev/null"
su postgres -c "$pgbin/pg_ctl -D $pgdir/data -o '-p $port -k $pgdir -c listen_addresses=127.0.0.1' -l $pgdir/log -w start >/dev/null"
psql_admin() { PGPASSWORD=adminpw psql -h 127.0.0.1 -p "$port" -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }
for sql in "CREATE USER corali_prod PASSWORD 'prodpw'" "CREATE DATABASE corali_pms OWNER corali_prod" "CREATE USER corali_pmstest PASSWORD 'testpw'" "CREATE DATABASE corali_pmstest OWNER corali_pmstest"; do psql_admin -d postgres -c "$sql"; done
PGPASSWORD=prodpw psql -h 127.0.0.1 -p "$port" -U corali_prod -d corali_pms -qAt -c "CREATE TABLE bookings(id int primary key, guest text); INSERT INTO bookings VALUES (1,'real guest');"
prod_db_sum() { PGPASSWORD=prodpw psql -h 127.0.0.1 -p "$port" -U corali_prod -d corali_pms -qAt -c "SELECT md5(string_agg(t::text, ',' ORDER BY t::text)) FROM (SELECT table_name::text AS t FROM information_schema.tables WHERE table_schema='public' UNION ALL SELECT guest FROM bookings) x"; }

# Fake production layout (a cPanel home): live apps with runtime.env, backups, public_html.
home="$sandbox/home"; mkdir -p "$home/apps/corali-pms" "$home/apps/corali-booking" "$home/backups" "$home/public_html"
for r in pms booking; do
  cat > "$home/apps/corali-$r/runtime.env" <<EOF
NODE_ENV=production
DATABASE_URL=postgresql://corali_prod:prodpw@127.0.0.1:$port/corali_pms
SESSION_SECRET=prod-session-secret-0123456789abcdefghijklmnop
PMS_DOCUMENT_KEY=prod-document-key-0123456789abcdefghijklmnopq
CRON_SECRET=prod-cron-secret-0123456789abcdefghijklmnopqrs
PMS_OWNER_ID=hotel-corali
PMS_ORIGIN=https://pms.hotelcorali.gr
BOOKING_ORIGIN=https://booking.hotelcorali.gr
STRIPE_SECRET_KEY=sk_live_must_never_be_copied
APP_ROLE=$r
EOF
  echo "production app $r" > "$home/apps/corali-$r/app.js"
done
echo "old dump" > "$home/backups/corali-postgres-1.dump"
prod_sum() { (cd "$home" && find apps backups public_html -type f -exec sha256sum {} + | sort | sha256sum); }
prod_before="$(prod_sum)"; db_before="$(prod_db_sum)"

rel="$sandbox/release"; mkdir -p "$rel"; tar -xzf "$archive" -C "$rel"
TEST_URL="postgresql://corali_pmstest:testpw@127.0.0.1:$port/corali_pmstest"
run() { # expected-result label env-url args…
  local want="$1" label="$2" url="$3"; shift 3
  set +e
  out="$(CORALI_TEST_DATABASE_URL="$url" bash "$rel/INSTALL-TEST-ENV.sh" --user root --production-apps "$home/apps" --production-backups "$home/backups" --database-ssl false --yes "$@" 2>&1)"; code=$?
  set -e
  if [[ "$want" == refuse && $code -ne 0 ]] || [[ "$want" == ok && $code -eq 0 ]]; then log "PASS  $label"; else log "FAIL  $label (exit $code)"; echo "$out" | tail -25; exit 1; fi
  last="$out"
}
T="$sandbox/apps-test"; B="--backup-dir $sandbox/backups-test"
U="--pms-url https://pms-test.hotelcorali.gr --booking-url https://booking-test.hotelcorali.gr"
log "## INSTALL-TEST-ENV.sh clean-install test — $(date -u +%FT%TZ)"
log ""
log "Archive: $(basename "$archive") · sha256 $(sha256sum "$archive" | cut -c1-16)…"
log "PostgreSQL: $("$pgbin/postgres" --version) (temporary cluster: production DB corali_pms + test DB corali_pmstest, separate users)"
log ""
log "### Refusals (nothing may be written)"
run refuse "test root inside the production apps directory"         "$TEST_URL" --test-root "$home/apps/test-env" $U $B
run refuse "test root containing the production apps directory"     "$TEST_URL" --test-root "$home" $U $B
run refuse "test root name without «test»"                          "$TEST_URL" --test-root "$sandbox/pilot" $U $B
run refuse "backup directory = production backups"                  "$TEST_URL" --test-root "$T" $U --backup-dir "$home/backups"
run refuse "test DATABASE_URL = production database"                "postgresql://corali_prod:prodpw@127.0.0.1:$port/corali_pms" --test-root "$T" $U $B
run refuse "test database user = production user"                   "postgresql://corali_prod:prodpw@127.0.0.1:$port/corali_pmstest" --test-root "$T" $U $B
run refuse "test database name without «test»"                      "postgresql://corali_pmstest:testpw@127.0.0.1:$port/postgres" --test-root "$T" $U $B
run refuse "no test database URL in the environment"                "" --test-root "$T" $U $B
run refuse "origin = production booking origin"                     "$TEST_URL" --test-root "$T" --pms-url https://pms-test.hotelcorali.gr --booking-url https://booking.hotelcorali.gr $B
run refuse "origin host without «test»"                             "$TEST_URL" --test-root "$T" --pms-url https://pms-pilot.hotelcorali.gr --booking-url https://booking-test.hotelcorali.gr $B
run refuse "plain http origin"                                      "$TEST_URL" --test-root "$T" --pms-url http://pms-test.hotelcorali.gr --booking-url https://booking-test.hotelcorali.gr $B
run refuse "owner id = production owner"                            "$TEST_URL" --test-root "$T" $U $B --owner-id hotel-corali
mkdir -p "$T/corali-pms" && echo x > "$T/corali-pms/app.js"
run refuse "test root not empty"                                    "$TEST_URL" --test-root "$T" $U $B
rm -rf "$T"
PGPASSWORD=testpw psql -h 127.0.0.1 -p "$port" -U corali_pmstest -d corali_pmstest -qAt -c "CREATE TABLE something(x int);"
run refuse "test database not empty and not a marked TEST environment" "$TEST_URL" --test-root "$T" $U $B
PGPASSWORD=testpw psql -h 127.0.0.1 -p "$port" -U corali_pmstest -d corali_pmstest -qAt -c "DROP TABLE something;"
[[ ! -e "$T/corali-pms/app.js" && ! -e "$T/corali-booking/app.js" ]] || { log "FAIL  a refused run left application files"; exit 1; }
[[ "$(prod_sum)" == "$prod_before" && "$(prod_db_sum)" == "$db_before" ]] || { log "FAIL  a refused run changed production"; exit 1; }
log "PASS  after all refusals: production files and database unchanged, no test roots written"
log ""
log "### First installation into empty roots"
run ok "full installation (real package, real PostgreSQL)" "$TEST_URL" --test-root "$T" $U $B
echo "$last" | grep -E "^\[|preflight OK|runtime.env OK|test database OK|test marker|production files|cron jobs" | sed 's/^/      /' | tee -a "${report:-/dev/null}"
for r in pms booking; do
  e="$T/corali-$r/runtime.env"
  [[ "$(stat -c %a "$e")" == 600 ]] || { log "FAIL  $e is not mode 600"; exit 1; }
  grep -q "^DATABASE_URL=postgresql://corali_pmstest:" "$e" && grep -q "^PMS_OWNER_ID=hotel-corali-test$" "$e" && grep -q "^APP_ROLE=$r$" "$e" && grep -q "^BOOKING_ORIGIN=https://booking-test.hotelcorali.gr$" "$e" || { log "FAIL  $e content"; exit 1; }
  ! grep -qE "^(STRIPE|SMTP|WHATSAPP|VIVA|CHANNEL_MANAGER|MYDATA|OPENAI|ANTHROPIC|TV_PRIVACY_BRIDGE)[A-Z_]*=." "$e" || { log "FAIL  integration key in $e"; exit 1; }
  ! grep -q "prod-session-secret\|prod-document-key\|prod-cron-secret\|sk_live" "$e" || { log "FAIL  production secret in $e"; exit 1; }
done
log "PASS  both runtime.env: mode 600, test database, test owner, test origins, correct roles, fresh secrets, no integration keys"
tables="$(PGPASSWORD=testpw psql -h 127.0.0.1 -p "$port" -U corali_pmstest -d corali_pmstest -qAt -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")"
marker="$(PGPASSWORD=testpw psql -h 127.0.0.1 -p "$port" -U corali_pmstest -d corali_pmstest -qAt -c "SELECT owner_id FROM corali_test_environment")"
[[ "$tables" -gt 100 && "$marker" == hotel-corali-test ]] || { log "FAIL  test schema ($tables tables, marker '$marker')"; exit 1; }
log "PASS  test database: full v207 schema ($tables tables) and the TEST marker (owner hotel-corali-test)"
[[ "$(prod_sum)" == "$prod_before" && "$(prod_db_sum)" == "$db_before" ]] || { log "FAIL  production changed during the installation"; exit 1; }
log "PASS  production files, backups, public_html and production database byte-identical before / after"
! (crontab -l 2>/dev/null | grep -q "$T") || { log "FAIL  cron job for the test root"; exit 1; }
log "PASS  no cron job for the test environment"
# The installed booking role answers health on its own (as Passenger would start it).
hp="$(node -e "const n=require('net').createServer();n.listen(0,'127.0.0.1',()=>{console.log(n.address().port);n.close()})")"
(cd "$T/corali-booking" && PORT="$hp" HOSTNAME=127.0.0.1 node app.js > "$sandbox/booking.log" 2>&1) & app=$!
ok=""; for _ in $(seq 1 90); do sleep 1; ok="$(curl -s "http://127.0.0.1:$hp/api/health" || true)"; [[ "$ok" == *'"version":"v207"'* ]] && break; done
kill "$app" 2>/dev/null || true; wait "$app" 2>/dev/null || true
[[ "$ok" == *'"ok":true'* && "$ok" == *'"version":"v207"'* ]] || { log "FAIL  installed booking app health: $ok"; tail -20 "$sandbox/booking.log"; exit 1; }
log "PASS  installed booking app starts from its root and reports $ok"
log ""
log "### Second run on the installed roots"
run refuse "a second first-install over existing roots is refused (upgrades use INSTALL-CPANEL.sh with --pms-root/--booking-root)" "$TEST_URL" --test-root "$T" $U $B
log ""
log "RESULT: PASS"
