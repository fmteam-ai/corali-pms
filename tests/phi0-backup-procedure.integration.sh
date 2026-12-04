#!/usr/bin/env bash
# v207 final validation plan, Φ0-Β: runs the EXACT pms-test backup commands of docs/V207-FINAL-VALIDATION-PLAN.md
# (the block between «phi0-backup:begin/end») against a throw-away PostgreSQL cluster laid out like pms-test:
#   /home/corali/apps-test/corali-pms → a sandbox app root (runtime.env naming corali_pmstest / hotel-corali-test,
#   and a DECOY BACKUP_DIR that stands for the production backup folder), /home/corali/backups-test → sandbox.
# Checks: the two safety greps print 1 / 1; the backup lands ONLY in backups-test (the decoy stays empty); it decrypts;
# its list shows the 5 TV tables; the decrypted copy is removed; the live database is unchanged except one backup_runs
# row. A second run with a production-like runtime.env must make the safety greps print 0 (= STOP).
#   bash tests/phi0-backup-procedure.integration.sh
set -Eeuo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
bin="$(ls -d /usr/lib/postgresql/*/bin /usr/pgsql-*/bin 2>/dev/null | sort -V | tail -1 || true)"
[[ -n "$bin" && -x "$bin/initdb" ]] || { echo "SKIP: no PostgreSQL server binaries"; exit 0; }
id postgres >/dev/null 2>&1 || { echo "SKIP: no postgres OS user"; exit 0; }
[[ "$(id -u)" == 0 ]] || { echo "SKIP: needs root"; exit 0; }

box="$(mktemp -d /var/tmp/corali-phi0-it.XXXXXX)"; chmod 755 "$box"
port=$((57000 + RANDOM % 1000))
stop() { su postgres -c "$bin/pg_ctl -D $box/pg/data -m immediate stop" >/dev/null 2>&1 || true; rm -rf "$box"; }
trap stop EXIT
mkdir -m 700 "$box/pg" && chown postgres "$box/pg"
su postgres -c "$bin/initdb -D $box/pg/data -A trust -U postgres >/dev/null"
su postgres -c "$bin/pg_ctl -D $box/pg/data -o '-p $port -k $box/pg -c listen_addresses=localhost' -l $box/pg/log start >/dev/null"
for _ in $(seq 50); do PGHOST=$box/pg PGPORT=$port pg_isready -q && break; sleep 0.2; done
export PGHOST=localhost PGPORT=$port PGUSER=postgres
createdb corali_pmstest
pass=0; failn=0
ok() { echo "PASS $*"; pass=$((pass + 1)); }
ko() { echo "FAIL $*"; failn=$((failn + 1)); }

# the pms-test app root, as on the server (scripts + dependencies of this checkout)
root="$box/apps-test/corali-pms"; mkdir -p "$root"
ln -s "$repo/scripts" "$root/scripts"; ln -s "$repo/node_modules" "$root/node_modules"; cp "$repo/package.json" "$root/"
decoy="$box/backups-PRODUCTION/db"
env_test() {
  cat >"$root/runtime.env" <<EOF
DATABASE_URL="postgresql://postgres@localhost:$port/$1"
DATABASE_SSL=false
PMS_DOCUMENT_KEY="phi0-test-key-$RANDOM$RANDOM"
PMS_OWNER_ID="$2"
BACKUP_DIR=$decoy
EOF
  chmod 600 "$root/runtime.env"
}
env_test corali_pmstest hotel-corali-test
(cd "$root" && node --env-file=runtime.env scripts/init-postgres.mjs >/dev/null)
psql -X -q -d corali_pmstest -c "INSERT INTO tv_protected_identities(owner_id,ident,source,created_by,created_at_ms) VALUES ('hotel-corali-test',repeat('a',64),'staff','1',1)" >/dev/null
live() { pg_dump -d corali_pmstest --data-only --exclude-table='backup_runs*' | grep -v -E '^\\(un)?restrict' | sha256sum | cut -d' ' -f1; }
before="$(live)"

# the plan's block, with only the two server paths mapped into the sandbox (and nothing else)
block="$(sed -n '/<!-- phi0-backup:begin -->/,/<!-- phi0-backup:end -->/p' "$repo/docs/V207-FINAL-VALIDATION-PLAN.md" | sed '1,2d;$d' | sed '$d')"
[[ "$(printf '%s\n' "$block" | wc -l)" == 9 ]] && ok "the plan's block has 9 lines" || ko "block: $(printf '%s\n' "$block" | wc -l) lines"
run_block() {
  printf '%s\n' "$block" | sed -e "s#/home/corali/apps-test/corali-pms#$root#g" -e "s#/home/corali/backups-test#$box/backups-test#g" >"$box/block.sh"
  grep -q '/home/corali' "$box/block.sh" && { ko "an unmapped server path is left"; return; }
  (cd "$box" && TMPDIR="$box/tmp" bash "$box/block.sh" 2>&1) || true
}
mkdir -p "$box/tmp"
out="$(run_block)"; printf '%s\n' "$out" | sed 's/^/    | /'
mapfile -t L <<<"$out"
[[ "${L[0]}" == 1 && "${L[1]}" == 1 ]] && ok "safety greps: 1 / 1 on pms-test" || ko "safety greps: ${L[0]} / ${L[1]}"
grep -q "^Encrypted backup: $box/backups-test/db/corali-db-.*\.dump\.enc" <<<"$out" && ok "backup written to backups-test" || ko "backup line"
[[ ! -e "$decoy" ]] && ok "nothing written to the production-like folder named in runtime.env" || ko "decoy folder was used"
f="$(ls "$box"/backups-test/db/corali-db-*.dump.enc)"; [[ "$(stat -c %a "$f")" == 600 && "$(stat -c %a "$box/backups-test/db")" == 700 ]] && ok "backup 0600 in a 0700 folder" || ko "modes"
grep -qE "^[0-9a-f]{64}  $f$" <<<"$out" && ok "SHA-256 of the backup printed" || ko "sha256 line"
grep -q '^Decrypted to ' <<<"$out" && ok "decrypts with the pms-test key" || ko "decrypt"
[[ "${L[-1]}" == 5 ]] && ok "the list shows the 5 TV tables (5)" || ko "table count: ${L[-1]}"
[[ -z "$(ls -A "$box/tmp")" ]] && ok "the decrypted copy is removed" || ko "temporary files left: $(ls "$box/tmp")"
[[ "$(live)" == "$before" ]] && ok "live database unchanged (except the backup history)" || ko "live database changed"
[[ "$(psql -X -At -d corali_pmstest -c "SELECT count(*) FROM backup_runs WHERE status='ok'")" == 1 ]] && ok "one backup recorded in backup_runs" || ko "backup_runs"
# the content is really there: restore the decrypted list's data into a scratch database and read the row back
createdb scratch_check
(cd "$root" && node --env-file=runtime.env scripts/restore-db-backup.mjs "$f" "$box/r.dump" >/dev/null) && pg_restore --no-owner -d scratch_check "$box/r.dump" 2>/dev/null || true
[[ "$(psql -X -At -d scratch_check -c "SELECT count(*) FROM tv_protected_identities WHERE ident=repeat('a',64)")" == 1 ]] && ok "the backup holds the data (restored into a scratch DB)" || ko "data not in the backup"

# a production-like runtime.env: the safety greps must print 0 → STOP before anything runs
env_test corali_pms hotel-corali
[[ "$(cd "$root" && grep -c '^DATABASE_URL=.*/corali_pmstest' runtime.env || true)" == 0 && "$(cd "$root" && grep -c '^PMS_OWNER_ID="\?hotel-corali-test"\?$' runtime.env || true)" == 0 ]] && ok "production runtime.env → safety greps 0 / 0 (STOP)" || ko "safety greps on a production env"
# the greps of the block are the same strings as checked here
grep -qF "grep -c '^DATABASE_URL=.*/corali_pmstest' runtime.env" <<<"$block" && grep -qF "grep -c '^PMS_OWNER_ID=\"\\?hotel-corali-test\"\\?\$' runtime.env" <<<"$block" && ok "same safety greps as in the plan" || ko "plan greps differ"

echo "PHI0 BACKUP PROCEDURE: $pass passed, $failn failed"
exit $((failn > 0))
