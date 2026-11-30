#!/usr/bin/env bash
# v206: rehearse the upgrade on a COPY of the production database, before the real one.
#
#   bash scripts/rehearse-upgrade.sh --prod-env /home/corali/apps/corali-pms/runtime.env --expect-sha256 HEX
#
# Run as root from the folder where the release archive was extracted (the archive and its .sha256 stay there).
#
# Safety (Red Team RT-01):
#   • Production is READ ONLY: it is read with the application's own login from runtime.env (not the superuser), in
#     sessions forced read-only (default_transaction_read_only=on). The script proves at the end that the production
#     schema and runtime.env did not change.
#   • Scratch databases have unique per-run names (corali_rh_<run>, corali_rhf_<run>), carry an ownership marker
#     (COMMENT «corali-rehearsal run=<run>») and are dropped ONLY when both the name was created by this run and the
#     marker matches. A database this run did not create is never dropped, whatever its name.
#   • One rehearsal at a time (flock); a second one stops before touching anything.
#   • Cleanup (scratch databases, dump, work folder) on success, on failure and on interruption (INT / TERM / HUP).
#   • The copy is restored, migrated and checked with the privileges of a role that exists only for this run
#     (corali_rhr_<run>: NOLOGIN, no superuser, no CREATEDB, no CREATEROLE), owner of the scratch databases. cPanel's
#     pg_hba.conf admits only users it knows, so the connection is made as the superuser (PGUSER, default postgres via
#     ~/.pgpass) and switched to that role at connection start (PGOPTIONS «-c role=…», checked on every tool); the
#     superuser itself only creates and drops that role and the scratch databases.
#
# Steps: 1. pg_dump of production → pg_restore into the scratch database (also a restore drill).
#        2. The release's own migration (init-postgres.mjs), twice, then its post-install check.
#        3. No row lost, no existing value changed (only empty values filled), schema = clean install, 0 repeated CHECKs.
#        4. The room TVs as this release will see them and what the PMS will flag for them.
#        5. Production schema and runtime.env unchanged.
# Test-only failure injection: CORALI_REHEARSAL_FAIL_AT=after-restore|after-migrate|before-compare.
set -Eeuo pipefail

release="$(cd "$(dirname "$0")/.." && pwd)"
prod_env="" expect_sha="" prod_superuser=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prod-env) prod_env="${2:-}"; shift 2 ;;
    --expect-sha256) expect_sha="${2:-}"; shift 2 ;;
    --prod-read-superuser) prod_superuser=1; shift ;;  # only if the application login cannot pg_dump (still read-only)
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
[[ -n "$prod_env" && -f "$prod_env" ]] || { echo "Usage: bash scripts/rehearse-upgrade.sh --prod-env /home/USER/apps/corali-pms/runtime.env [--expect-sha256 HEX]" >&2; exit 2; }
version="$(cat "$release/DEPLOY_VERSION.txt" 2>/dev/null || echo unknown)"
export PGHOST="${PGHOST:-localhost}" PGPORT="${PGPORT:-5432}" PGUSER="${PGUSER:-postgres}"
NODE="${NODE:-node}"
fail() { echo "FAIL $*" >&2; exit 1; }
inject() { [[ "${CORALI_REHEARSAL_FAIL_AT:-}" != "$1" ]] || fail "INJECTED_FAILURE $1"; }

# ── One rehearsal at a time ───────────────────────────────────────────────────────────────────────────────────────
lockfile="${CORALI_REHEARSAL_LOCK:-}"
if [[ -z "$lockfile" ]]; then for d in /run/lock /var/lock; do [[ -d "$d" && ! -L "$d" ]] && { lockfile="$d/corali-rehearsal.lock"; break; }; done; fi
[[ -n "$lockfile" ]] || fail "no root lock folder (/run/lock or /var/lock)"
[[ ! -L "$lockfile" ]] || fail "lock file is a symbolic link: $lockfile"
exec 9>"$lockfile"
flock -n 9 || { echo "FAIL another upgrade rehearsal is running (lock $lockfile) — nothing was touched" >&2; exit 3; }

# ── Per-run identity, owned scratch databases and cleanup ─────────────────────────────────────────────────────────
run_id="$(date -u +%Y%m%d%H%M%S)_$$_$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
REHEARSAL="corali_rh_${run_id}" FRESH="corali_rhf_${run_id}"
marker="corali-rehearsal run=${run_id}"
run_role="corali_rhr_${run_id}"
role_created=0
created=()
work="$(mktemp -d /root/corali-rehearsal.XXXXXX 2>/dev/null || mktemp -d)"
chmod 700 "$work"
su_psql() { psql -X -v ON_ERROR_STOP=1 "$@"; }
create_role() {
  role_created=1    # registered first: an interrupt right after CREATE ROLE still cleans it up
  su_psql -q -d postgres -c "CREATE ROLE \"$run_role\" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION"
  su_psql -q -d postgres -c "COMMENT ON ROLE \"$run_role\" IS '$marker'"
}
create_owned() {
  created+=("$1")   # registered first: an interrupt right after createdb still cleans it up
  createdb -O "$run_role" "$1"      # fails if the name exists: an existing database is never reused
  su_psql -q -d postgres -c "COMMENT ON DATABASE \"$1\" IS '$marker'"
}
drop_owned() {  # only a database owned by this run's own role, with this run's marker (or none yet)
  local db="$1" info owner mark
  info="$(su_psql -At -d postgres -c "SELECT pg_get_userbyid(datdba)||'|'||COALESCE(shobj_description(oid,'pg_database'),'') FROM pg_database WHERE datname='$db'" 2>/dev/null || true)"
  [[ -n "$info" ]] || return 0      # never created
  owner="${info%%|*}"; mark="${info#*|}"
  if [[ "$owner" == "$run_role" && ( "$mark" == "$marker" || -z "$mark" ) ]]; then
    dropdb "$db" >/dev/null 2>&1 || echo "WARN could not drop scratch database $db" >&2
  else
    echo "WARN $db is not owned by this run (owner $owner) — left untouched" >&2
  fi
}
cleanup() {
  local db mark
  for db in "${created[@]+"${created[@]}"}"; do drop_owned "$db"; done
  if [[ "$role_created" == 1 ]]; then
    mark="$(su_psql -At -d postgres -c "SELECT COALESCE(shobj_description(oid,'pg_authid'),'') FROM pg_roles WHERE rolname='$run_role'" 2>/dev/null || true)"
    if [[ "$mark" == "$marker" || -z "$mark" ]]; then su_psql -q -d postgres -c "DROP ROLE IF EXISTS \"$run_role\"" >/dev/null 2>&1 || echo "WARN could not drop role $run_role" >&2; fi
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'echo "Interrupted — cleaning up" >&2; exit 130' INT TERM HUP

# ── Production: the application's own login, read-only sessions ───────────────────────────────────────────────────
# runtime.env is parsed for DATABASE_URL and PMS_OWNER_ID only; the password goes to libpq through a private file.
"$NODE" -e '
  const fs = require("fs"); const env = {};
  for (const l of fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/)) { const i = l.indexOf("="); if (i > 0 && !l.trim().startsWith("#")) env[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
  const u = new URL(env.DATABASE_URL);
  const dec = (s) => decodeURIComponent(s);
  const host = dec(u.hostname || "localhost"), port = u.port || "5432", db = dec(u.pathname.slice(1)), user = dec(u.username);
  const esc = (s) => s.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
  fs.writeFileSync(process.argv[2] + "/pgpass", `${esc(host)}:${port}:${esc(db)}:${esc(user)}:${esc(dec(u.password))}\n`, { mode: 0o600 });
  fs.writeFileSync(process.argv[2] + "/prod", [host, port, db, user, env.PMS_OWNER_ID || "hotel-corali"].join("\n") + "\n", { mode: 0o600 });
' "$prod_env" "$work"
{ read -r prod_host; read -r prod_port; read -r prod_db; read -r prod_user; read -r owner; } <"$work/prod"
[[ -n "$prod_db" && "$prod_db" != corali_rh_* && "$prod_db" != corali_rhf_* ]] || fail "unexpected production database name «$prod_db»"
if [[ "$prod_superuser" == 1 ]]; then
  prod_user="$PGUSER"
  prod() { PGOPTIONS="-c default_transaction_read_only=on" "$@" -d "$prod_db"; }
else
  prod() { PGPASSFILE="$work/pgpass" PGOPTIONS="-c default_transaction_read_only=on" "$@" -h "$prod_host" -p "$prod_port" -U "$prod_user" -d "$prod_db"; }
fi
prod_psql() { prod psql -X -v ON_ERROR_STOP=1 "$@"; }

# Every scratch-database tool (psql, pg_dump, pg_restore, node / pg) runs with the run role's privileges: the session
# starts as «role=$run_role» (libpq and node-postgres both read PGOPTIONS).
url() { echo "postgresql://$PGUSER@/$1?host=$PGHOST&port=$PGPORT"; }
role() { PGOPTIONS="-c role=$run_role" "$@"; }
role_psql() { role psql -X -v ON_ERROR_STOP=1 "$@"; }
counts() { "$@" -At -c "SELECT string_agg(t||'='||n, ' ' ORDER BY t) FROM (SELECT relname AS t, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', relname), false, true, '')))[1]::text AS n FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace AND relname NOT IN ('migration_runs')) x"; }
schema() { "$@" | grep -v -E '^(--|\\restrict|\\unrestrict|SET |SELECT pg_catalog|COMMENT ON DATABASE )' | sed -e '/^$/d' -e 's/,$//' | sort; }  # columns compared by name (order may differ); PostgreSQL ≤ 10 pg_dump also prints the database COMMENT (our per-run marker): not schema
dup_checks() { "$@" -At -c "SELECT count(*) FROM (SELECT row_number() OVER (PARTITION BY conrelid, pg_get_constraintdef(oid) ORDER BY conname) AS n, conname FROM pg_constraint WHERE contype='c' AND connamespace='public'::regnamespace) d WHERE n>1 OR conname ~ '^(rate_plans_deposit_percent|tv_screens_privacy_executor|tv_screens_power_off_mode)_check[0-9]+$'"; }

# ── The exact artifact ────────────────────────────────────────────────────────────────────────────────────────────
archive="$(ls "$release"/corali-pms-cpanel-*-root.tar.gz 2>/dev/null | head -1 || true)"
if [[ -n "$archive" ]]; then
  artifact_sha="$(sha256sum "$archive" | cut -d' ' -f1)"
  [[ ! -f "$archive.sha256" || "$(cut -d' ' -f1 "$archive.sha256")" == "$artifact_sha" ]] || fail "archive does not match its .sha256"
else
  artifact_sha="(no archive in $release)"
fi
[[ -z "$expect_sha" || "$artifact_sha" == "$expect_sha" ]] || fail "artifact $artifact_sha is not the expected $expect_sha"
echo "Artifact SHA-256: $artifact_sha${expect_sha:+ (= expected)}"
echo "QA evidence: $("$NODE" -e 'try{const e=require(process.argv[1]);console.log(`${e.qa.verdict} ${e.qa.passed}/${e.qa.total}, commit ${e.qa.commit} · tested content ${e.qa.testedPackageSha256}`)}catch{console.log("missing")}' "$release/RELEASE-EVIDENCE.json")"
echo "Run: $run_id · scratch databases $REHEARSAL, $FRESH (dropped at the end)"

prod_env_sha="$(sha256sum "$prod_env" | cut -d' ' -f1)"
echo "Rehearsal of $version on a copy of «$prod_db» (owner $owner) — read as «$prod_user», read-only sessions."
[[ "$(prod_psql -At -c 'SHOW default_transaction_read_only')" == on ]] || fail "production session is not read-only"
echo "PostgreSQL: $(prod_psql -At -c 'SHOW server_version')"
prod_counts_before="$(counts prod_psql)"
echo "Repeated CHECK constraints in production today (PostgreSQL 10 re-adds inline checks on every install): $(dup_checks prod_psql)"
prod pg_dump -s --no-owner --no-privileges -f "$work/prod-schema-before.sql" || fail "pg_dump of the production schema failed"
prod_schema_before="$(schema cat "$work/prod-schema-before.sql" | sha256sum | cut -c1-16)"

echo "[1/5] Copy of production (pg_dump → pg_restore)..."
prod pg_dump -Fc --no-owner --no-privileges -f "$work/prod.dump"
create_role
[[ "$(su_psql -At -d postgres -c "SELECT rolsuper::text||','||rolcreatedb::text||','||rolcreaterole::text||','||rolcanlogin::text FROM pg_roles WHERE rolname='$run_role'")" == "false,false,false,false" ]] || fail "run role has privileges it must not have"
create_owned "$REHEARSAL"
# Proof that the tools really work as that role (not as the superuser they connect with).
[[ "$(role_psql -At -d "$REHEARSAL" -c "SELECT current_user||','||(SELECT rolsuper::text FROM pg_roles WHERE rolname=current_user)")" == "$run_role,false" ]] || fail "scratch sessions are not running as $run_role"
[[ "$(role "$NODE" -e 'const pg=require(process.argv[1]);const c=new pg.Client({connectionString:process.argv[2]});c.connect().then(()=>c.query("SELECT current_user AS u")).then(r=>{console.log(r.rows[0].u);return c.end()}).catch(e=>{console.error(e.message);process.exit(1)})' "$(cd "$release" && "$NODE" -p 'require.resolve("pg")')" "$(url "$REHEARSAL")")" == "$run_role" ]] || fail "the migration would not run as $run_role"
echo "      Scratch work as «$run_role»: superuser=no, createdb=no, createrole=no, login=no (checked in psql and node)"
# Restored by the run's role: extension entries (owned by the superuser, already in every new database) are skipped.
pg_restore -l "$work/prod.dump" | grep -v -E '( EXTENSION |COMMENT - EXTENSION |COMMENT - SCHEMA public)' >"$work/restore.list"
role pg_restore --exit-on-error --no-owner --no-privileges -L "$work/restore.list" -d "$REHEARSAL" "$work/prod.dump"
copy_counts="$(counts role_psql -d "$REHEARSAL")"
echo "      OK — restored without error: $(wc -w <<<"$copy_counts") tables (restore drill)."
inject after-restore

# A frozen copy of every table before the migration (schema rehearsal_before, inside the scratch database only), to
# prove afterwards that no existing value changed. Values are never printed — only table, column and row counts.
role_psql -q -d "$REHEARSAL" >/dev/null <<'SQL'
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
      FOR c IN SELECT attname FROM pg_attribute WHERE attrelid=format('rehearsal_before.%I', t.relname)::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum LOOP
        EXECUTE format('SELECT count(*) FILTER (WHERE b.%1$I IS NULL OR b.%1$I::text = ''''), count(*) FROM rehearsal_before.%2$I b JOIN public.%2$I a ON %3$s WHERE a.%1$I::text IS DISTINCT FROM b.%1$I::text', c.attname, t.relname, pk) INTO n1, n2;
        IF n2 > 0 THEN tbl := t.relname; col := c.attname; from_empty := n1; changed := n2; RETURN NEXT; END IF;
      END LOOP;
    END IF;
  END LOOP;
END $f$;
SQL

echo "[2/5] Migration of $version on the copy (twice)..."
DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" role "$NODE" "$release/scripts/init-postgres.mjs"
DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" role "$NODE" "$release/scripts/init-postgres.mjs" >/dev/null
DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" role "$NODE" "$release/scripts/post-install-check.mjs" "$release" "$version" --skip-acceptance
echo "      Migration runs recorded on the copy: $(role_psql -At -d "$REHEARSAL" -c "SELECT string_agg(result, ', ' ORDER BY id) FROM migration_runs")"
inject after-migrate
left="$(dup_checks role_psql -d "$REHEARSAL")"
echo "      Repeated CHECK constraints left on the copy: $left"
[[ "$left" == 0 ]] || fail "repeated CHECK constraints remain after the migration"

echo "[3/5] Data and schema after the migration..."
after="$(counts role_psql -d "$REHEARSAL")"
"$NODE" -e '
  const parse = (s) => Object.fromEntries(s.split(" ").filter(Boolean).map((x) => x.split("=")));
  const [b, a] = [parse(process.argv[1]), parse(process.argv[2])];
  const lost = Object.keys(b).filter((t) => Number(a[t] ?? -1) < Number(b[t]));
  if (lost.length) { console.error("FAIL rows lost in: " + lost.join(", ")); process.exit(1); }
  const added = Object.keys(a).filter((t) => !(t in b));
  console.log(`      OK — ${Object.keys(b).length} tables, no row lost; ${added.length} new tables: ${added.join(", ") || "—"}`);' "$copy_counts" "$after"
# Allowed: filling a value that was empty (NULL or '') — e.g. the v158 TV power-method backfill, missing translations.
changes="$(role_psql -At -F' ' -d "$REHEARSAL" -c "SELECT tbl, col, from_empty, changed FROM rehearsal_before.changes()")"
unexpected="$(awk 'NF && $3!=$4' <<<"$changes")"
if [[ -n "$changes" ]]; then echo "      Values changed by the migration (table · column · were empty · changed):"; sed 's/^/        /' <<<"$changes"; fi
[[ -z "$unexpected" ]] || fail "existing values changed by the migration (see above; values are not shown)"
role_psql -q -d "$REHEARSAL" -c "SET client_min_messages=warning; DROP SCHEMA rehearsal_before CASCADE"
echo "      OK — no existing value replaced${changes:+ (only empty values filled)}: configuration, bookings, folio, users, settings …"
inject before-compare
create_owned "$FRESH"
DATABASE_URL="$(url "$FRESH")" PMS_OWNER_ID="$owner" role "$NODE" "$release/scripts/init-postgres.mjs" >/dev/null
# Dumped to files first: a failed pg_dump fails the run (never two empty inputs that «match»).
for db in "$REHEARSAL" "$FRESH"; do
  role pg_dump -s --no-owner --no-privileges -d "$db" -T 'migration_runs*' -f "$work/$db.sql" || fail "pg_dump of $db failed"
  [[ -s "$work/$db.sql" ]] || fail "empty schema dump of $db"
done
if diff <(schema cat "$work/$REHEARSAL.sql") <(schema cat "$work/$FRESH.sql") >"$work/schema.diff"; then
  echo "      OK — upgraded schema = clean $version schema."
else
  echo "      $(grep -c '^[<>]' "$work/schema.diff") differing lines; the first ones:" >&2; head -40 "$work/schema.diff" >&2; fail "upgraded schema differs from a clean install"
fi

echo "[4/5] Room TVs as $version will see them..."
role_psql -d "$REHEARSAL" -c "SELECT r.code AS room, s.app_version AS app, CASE WHEN s.install_id IS NULL THEN 'LEGACY (not enrolled)' ELSE 'enrolled' END AS identity,
    CASE WHEN COALESCE(s.privacy_clear,0)=1 THEN COALESCE(s.privacy_executor,'gateway') ELSE 'off' END AS clearing, s.menu_lock_state AS lock
  FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.active=1 ORDER BY r.code"
enrolled="$(role_psql -At -d "$REHEARSAL" -c "SELECT count(*) FROM tv_screens WHERE install_id IS NOT NULL")"
[[ "$enrolled" == 0 ]] || fail "$enrolled TVs look enrolled right after the migration"
echo "      OK — every TV starts LEGACY (not enrolled): no clearing is handed out and none becomes READY until 1.21 + enrollment."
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
const ready = (await pool.query(`SELECT count(*)::int AS n FROM tv_privacy_jobs j JOIN tv_screens s ON s.id=j.tv_screen_id WHERE j.owner_id=$1 AND j.status='READY' AND s.install_id IS NULL AND j.created_at_ms > $2`, [owner, Date.now() - 600_000])).rows[0].n;
if (ready) { console.error(`FAIL ${ready} new READY clearings on a non-enrolled TV`); process.exitCode = 1; }
await pool.end();
NODE
echo "      What the PMS home page and bell will flag for the TVs right after the upgrade:"
role "$NODE" "$work/tv-items.mjs" "$release" "$(url "$REHEARSAL")" "$owner" || fail "TV flags"
echo "      OK — every self-clearing TV without enrollment and every unlocked TV is flagged; no new READY."

echo "[5/5] Production unchanged..."
[[ "$(counts prod_psql)" == "$prod_counts_before" ]] || echo "      NOTE: production row counts moved during the rehearsal (the live PMS kept working — expected)."
prod pg_dump -s --no-owner --no-privileges -f "$work/prod-schema-after.sql" || fail "pg_dump of the production schema failed"
[[ "$(schema cat "$work/prod-schema-after.sql" | sha256sum | cut -c1-16)" == "$prod_schema_before" ]] || fail "production schema changed during the rehearsal"
[[ "$(sha256sum "$prod_env" | cut -d' ' -f1)" == "$prod_env_sha" ]] || fail "production runtime.env changed during the rehearsal"
echo "      OK — production schema identical ($prod_schema_before), production runtime.env identical; scratch databases and dump are removed now."
echo
echo "UPGRADE REHEARSAL PASS — $version ($artifact_sha) over a copy of «$prod_db»"
