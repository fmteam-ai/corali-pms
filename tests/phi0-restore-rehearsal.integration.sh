#!/usr/bin/env bash
# v207 final validation plan, Φ0-Γ: runs the EXACT isolated restore rehearsal block of docs/V207-FINAL-VALIDATION-PLAN.md
# (between «phi0-restore:begin/end») against a throw-away PostgreSQL cluster laid out like pms-test:
#   corali_pmstest (active, owned by postgres) · corali_pmstest_rh (empty, NOT owned by the rehearsal login, which only
#   has CONNECT/CREATE: as a cPanel database user) · /home/corali/apps-test → sandbox (runtime.env + rehearsal.env).
# Checks: safety greps 1 / 1 / 1 / 0; the full backup restores into corali_pmstest_rh with every table's rows equal to
# the archive; PASS; the ACTIVE database is byte-for-byte unchanged (its whole data dump, backup_runs included); the
# rehearsal database is empty again; no decrypted copy left. Then: a rehearsal.env naming the active database, and one
# naming a non-empty foreign database, are refused and change nothing.
#   bash tests/phi0-restore-rehearsal.integration.sh
set -Eeuo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
bin="$(ls -d /usr/lib/postgresql/*/bin /usr/pgsql-*/bin 2>/dev/null | sort -V | tail -1 || true)"
[[ -n "$bin" && -x "$bin/initdb" ]] || { echo "SKIP: no PostgreSQL server binaries"; exit 0; }
id postgres >/dev/null 2>&1 || { echo "SKIP: no postgres OS user"; exit 0; }
[[ "$(id -u)" == 0 ]] || { echo "SKIP: needs root"; exit 0; }

box="$(mktemp -d /var/tmp/corali-phi0-rh.XXXXXX)"; chmod 755 "$box"
port=$((58000 + RANDOM % 1000))
stop() { su postgres -c "$bin/pg_ctl -D $box/pg/data -m immediate stop" >/dev/null 2>&1 || true; rm -rf "$box"; }
trap stop EXIT
mkdir -m 700 "$box/pg" && chown postgres "$box/pg"
su postgres -c "$bin/initdb -D $box/pg/data -A trust -U postgres >/dev/null"
su postgres -c "$bin/pg_ctl -D $box/pg/data -o '-p $port -k $box/pg -c listen_addresses=localhost' -l $box/pg/log start >/dev/null"
for _ in $(seq 50); do PGHOST=$box/pg PGPORT=$port pg_isready -q && break; sleep 0.2; done
export PGHOST=localhost PGPORT=$port PGUSER=postgres
pass=0; failn=0
ok() { echo "PASS $*"; pass=$((pass + 1)); }
ko() { echo "FAIL $*"; failn=$((failn + 1)); }

createdb corali_pmstest
psql -X -q -c "CREATE ROLE corali_pmstest_rh LOGIN" -c "CREATE DATABASE corali_pmstest_rh" -c "CREATE DATABASE corali_other"
psql -X -q -d corali_pmstest_rh -c "GRANT CONNECT, CREATE, TEMP ON DATABASE corali_pmstest_rh TO corali_pmstest_rh" -c "GRANT USAGE, CREATE ON SCHEMA public TO corali_pmstest_rh"
psql -X -q -d corali_other -c "CREATE TABLE bookings(id int)" -c "INSERT INTO bookings VALUES (1)" -c "GRANT ALL ON SCHEMA public TO corali_pmstest_rh" -c "GRANT ALL ON bookings TO corali_pmstest_rh"

tests="$box/apps-test"; root="$tests/corali-pms"; mkdir -p "$root" "$box/tmp"
ln -s "$repo/scripts" "$root/scripts"; ln -s "$repo/node_modules" "$root/node_modules"; cp "$repo/package.json" "$root/"
cat >"$root/runtime.env" <<EOF
DATABASE_URL="postgresql://postgres@localhost:$port/corali_pmstest"
DATABASE_SSL=false
PMS_DOCUMENT_KEY="phi0-rh-key-$RANDOM$RANDOM"
PMS_OWNER_ID="hotel-corali-test"
REHEARSAL_DATABASE_URL="postgresql://postgres@localhost:$port/corali_pmstest"
EOF
chmod 600 "$root/runtime.env"
rh_env() { printf 'REHEARSAL_DATABASE_URL="postgresql://corali_pmstest_rh@localhost:%s/%s"\n' "$port" "$1" >"$tests/rehearsal.env"; chmod 600 "$tests/rehearsal.env"; }
rh_env corali_pmstest_rh
(cd "$root" && node --env-file=runtime.env scripts/init-postgres.mjs >/dev/null)
psql -X -q -d corali_pmstest -c "INSERT INTO tv_protected_identities(owner_id,ident,source,created_by,created_at_ms) VALUES ('hotel-corali-test',repeat('b',64),'staff','1',1)" >/dev/null
(cd "$root" && BACKUP_DIR="$box/backups-test/db" node --env-file=runtime.env scripts/run-db-backup.mjs >/dev/null)
whole() { pg_dump -d corali_pmstest --data-only | grep -v -E '^\\(un)?restrict' | sha256sum | cut -d' ' -f1; }
before="$(whole)"

block="$(sed -n '/<!-- phi0-restore:begin -->/,/<!-- phi0-restore:end -->/p' "$repo/docs/V207-FINAL-VALIDATION-PLAN.md" | sed '1,2d;$d' | sed '$d')"
[[ "$(printf '%s\n' "$block" | wc -l)" == 9 ]] && ok "the plan's block has 9 lines" || ko "block: $(printf '%s\n' "$block" | wc -l) lines"
run_block() {
  printf '%s\n' "$block" | sed -e "s#/home/corali/apps-test#$tests#g" -e "s#/home/corali/backups-test#$box/backups-test#g" >"$box/block.sh"
  grep -q '/home/corali' "$box/block.sh" && { ko "an unmapped server path is left"; return; }
  (cd "$box" && TMPDIR="$box/tmp" bash "$box/block.sh" 2>&1) || true
}
out="$(run_block)"; printf '%s\n' "$out" | sed 's/^/    | /'
mapfile -t L <<<"$out"
[[ "${L[0]}" == 1 && "${L[1]}" == 1 && "${L[2]}" == 1 && "${L[3]}" == 0 ]] && ok "safety greps: 1 / 1 / 1 / 0" || ko "safety greps: ${L[*]:0:4}"
f="$(ls "$box"/backups-test/db/corali-db-*.dump.enc)"
grep -qE "^[0-9a-f]{64}  $f$" <<<"$out" && ok "SHA-256 of the backup printed" || ko "sha256 line"
grep -q '^ OK   Ενεργή βάση: σύνδεση μόνο για ανάγνωση$' <<<"$out" && ok "active database opened read-only" || ko "read-only line"
grep -q '^ OK   Πλήρης επαναφορά σε μία συναλλαγή$' <<<"$out" && ok "full restore in one transaction" || ko "restore line"
grep -qE '^ OK   Κάθε πίνακας: εγγραφές επαναφοράς = εγγραφές αρχείου — ([0-9]+) / \1 πίνακες ίδιοι$' <<<"$out" && ok "every table: restored rows = archive rows" || ko "per-table equality"
grep -q '^ OK   Εγγραφές tv_protected_identities — επαναφορά 1 · ενεργή ≈1$' <<<"$out" && ok "TV table compared with the active database" || ko "tv_protected_identities line"
grep -q '^ OK   Η βάση δοκιμής άδειασε$' <<<"$out" && ok "rehearsal database emptied (cPanel-like login, not the owner)" || ko "emptied line"
[[ "${L[-1]}" == "ISOLATED RESTORE REHEARSAL: PASS" ]] && ok "PASS" || ko "last line: ${L[-1]}"
[[ "$(whole)" == "$before" ]] && ok "ACTIVE database unchanged (whole data, backup_runs and rehearsal_guard included)" || ko "active database changed"
[[ "$(psql -X -At -d corali_pmstest_rh -c "SELECT string_agg(table_name,',') FROM information_schema.tables WHERE table_schema='public'")" == corali_rehearsal_target ]] && ok "rehearsal database holds only its marker" || ko "rehearsal database not empty"
[[ -z "$(ls -A "$box/tmp")" ]] && ok "no decrypted copy left" || ko "temporary files left: $(ls "$box/tmp")"

# refused targets: the active database itself, and a database holding something else
for t in corali_pmstest corali_other; do
  rh_env "$t"
  o2="$(run_block)"
  other="$(psql -X -At -d corali_other -c 'SELECT count(*) FROM bookings')"
  [[ "$o2" == *"ISOLATED RESTORE REHEARSAL: FAIL"* && "$o2" == *"FAIL Βάση δοκιμής: χωριστή από την ενεργή και άδεια"* && "$(whole)" == "$before" && "$other" == 1 ]] \
    && ok "target $t refused, nothing changed" || { ko "target $t"; printf '%s\n' "$o2" | sed 's/^/    | /'; }
done
grep -qF "node --env-file=runtime.env --env-file=/home/corali/apps-test/rehearsal.env scripts/run-isolated-restore-rehearsal.mjs" <<<"$block" && ok "the block runs the isolated rehearsal script" || ko "block command"

echo "PHI0 RESTORE REHEARSAL: $pass passed, $failn failed"
exit $((failn > 0))
