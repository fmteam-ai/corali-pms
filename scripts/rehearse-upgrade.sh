#!/usr/bin/env bash
# v206 (owner review 30/11/2026): rehearse the upgrade on a COPY of the production database, before the real one.
#
#   bash scripts/rehearse-upgrade.sh --prod-env /home/corali/apps/corali-pms/runtime.env
#
# Run as root from an extracted release folder. Production is only READ (pg_dump, row counts, schema hash), and the
# script proves at the end that it did not change. The copy goes into two scratch databases owned by this run
# (corali_upgrade_rehearsal, corali_upgrade_fresh), which are always dropped at the end, together with the dump.
#   1. pg_dump of production → pg_restore into the scratch database (also a restore drill).
#   2. The release's own migration (init-postgres.mjs), twice, on the copy, then its post-install check.
#   3. Every row of every table kept; the upgraded schema equals a clean install of this release.
#   4. The room TVs as this release will see them (Corali TV ≤ 1.20 = LEGACY, never READY) and what the PMS
#      home page / bell will flag for them.
# --expect-sha256 HEX: refuse unless the release archive next to this folder is exactly that artifact.
# Superuser connection: PGHOST / PGPORT / PGUSER (default localhost / 5432 / postgres; password from ~/.pgpass).
set -Eeuo pipefail

release="$(cd "$(dirname "$0")/.." && pwd)"
prod_env="" expect_sha=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prod-env) prod_env="${2:-}"; shift 2 ;;
    --expect-sha256) expect_sha="${2:-}"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
[[ -n "$prod_env" && -f "$prod_env" ]] || { echo "Usage: bash scripts/rehearse-upgrade.sh --prod-env /home/USER/apps/corali-pms/runtime.env" >&2; exit 2; }
version="$(cat "$release/DEPLOY_VERSION.txt" 2>/dev/null || echo unknown)"
export PGHOST="${PGHOST:-localhost}" PGPORT="${PGPORT:-5432}" PGUSER="${PGUSER:-postgres}"
NODE="${NODE:-node}"
REHEARSAL=corali_upgrade_rehearsal FRESH=corali_upgrade_fresh

# The production database name and owner id, read from its runtime.env (nothing else is used from it).
read -r prod_db owner < <("$NODE" -e '
  const fs = require("fs"); const env = {};
  for (const l of fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/)) { const i = l.indexOf("="); if (i > 0 && !l.trim().startsWith("#")) env[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
  const u = new URL(env.DATABASE_URL); console.log(decodeURIComponent(u.pathname.slice(1)), env.PMS_OWNER_ID || "hotel-corali");' "$prod_env")
[[ -n "$prod_db" && "$prod_db" != "$REHEARSAL" && "$prod_db" != "$FRESH" ]] || { echo "Refusing: production database name «$prod_db»" >&2; exit 1; }

work="$(mktemp -d /root/corali-rehearsal.XXXXXX 2>/dev/null || mktemp -d)"
chmod 700 "$work"
cleanup() {
  dropdb --if-exists "$REHEARSAL" >/dev/null 2>&1 || true
  dropdb --if-exists "$FRESH" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

url() { echo "postgresql://$PGUSER@/$1?host=$PGHOST&port=$PGPORT"; }
counts() { psql -X -At -d "$1" -c "SELECT string_agg(t||'='||n, ' ' ORDER BY t) FROM (SELECT relname AS t, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', relname), false, true, '')))[1]::text AS n FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace) x"; }
schema() { pg_dump -s --no-owner --no-privileges -d "$1" | grep -v -E '^(--|\\restrict|\\unrestrict|SET |SELECT pg_catalog)' | sed -e '/^$/d' -e 's/,$//' | sort; }  # (column ORDER may differ: columns added by later versions — compared by name)
fail() { echo "FAIL $*" >&2; exit 1; }

# The exact artifact: the archive this folder was extracted from (same folder), checked against its .sha256 and,
# when given, the SHA-256 the owner approves.
archive="$(ls "$release"/corali-pms-cpanel-*-root.tar.gz 2>/dev/null | head -1 || true)"
if [[ -n "$archive" ]]; then
  artifact_sha="$(sha256sum "$archive" | cut -d' ' -f1)"
  [[ ! -f "$archive.sha256" || "$(cut -d' ' -f1 "$archive.sha256")" == "$artifact_sha" ]] || fail "archive does not match its .sha256"
else
  artifact_sha="(no archive in $release)"
fi
[[ -z "$expect_sha" || "$artifact_sha" == "$expect_sha" ]] || fail "artifact $artifact_sha is not the expected $expect_sha"
evidence_sha="$("$NODE" -e 'try{const e=require(process.argv[1]);console.log(e.qa?.testedPackageSha256||"-")}catch{console.log("-")}' "$release/RELEASE-EVIDENCE.json")"
echo "Artifact SHA-256: $artifact_sha${expect_sha:+ (= expected)}"
echo "QA evidence: $(cut -c1-200 <<<"$("$NODE" -e 'try{const e=require(process.argv[1]);console.log(`${e.qa.verdict} ${e.qa.passed}/${e.qa.total}, commit ${e.qa.commit}`)}catch{console.log("missing")}' "$release/RELEASE-EVIDENCE.json")") · tested content $evidence_sha"
prod_env_sha="$(sha256sum "$prod_env" | cut -d' ' -f1)"
echo "Rehearsal of $version on a copy of «$prod_db» (owner $owner) — production is only read."
echo "PostgreSQL: $(psql -X -At -d "$prod_db" -c 'SHOW server_version')"
prod_counts_before="$(counts "$prod_db")"
dup_checks() { psql -X -At -d "$1" -c "SELECT count(*) FROM (SELECT row_number() OVER (PARTITION BY conrelid, pg_get_constraintdef(oid) ORDER BY conname) AS n, conname FROM pg_constraint WHERE contype='c' AND connamespace='public'::regnamespace) d WHERE n>1 OR conname ~ '^(rate_plans_deposit_percent|tv_screens_privacy_executor|tv_screens_power_off_mode)_check[0-9]+$'"; }
echo "Repeated CHECK constraints in production today (PostgreSQL 10 re-adds inline checks on every install): $(dup_checks "$prod_db")"
prod_schema_before="$(schema "$prod_db" | sha256sum | cut -c1-16)"

echo "[1/5] Copy of production (pg_dump → pg_restore)..."
pg_dump -Fc --no-owner --no-privileges -d "$prod_db" -f "$work/prod.dump"
dropdb --if-exists "$REHEARSAL"; createdb "$REHEARSAL"
pg_restore --exit-on-error --no-owner --no-privileges -d "$REHEARSAL" "$work/prod.dump"
copy_counts="$(counts "$REHEARSAL")"
# (production is live: a booking made meanwhile is not a restore error, so the copy is compared with itself below)
echo "      OK — restored without error: $(wc -w <<<"$copy_counts") tables (restore drill)."

# A frozen copy of every table before the migration (schema rehearsal_before, inside the scratch database only), to
# prove afterwards that no existing value changed. Values are never printed — only table, column and row counts.
psql -X -q -d "$REHEARSAL" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
CREATE SCHEMA rehearsal_before;
DO $$ DECLARE t record; BEGIN
  FOR t IN SELECT relname FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace LOOP
    EXECUTE format('CREATE TABLE rehearsal_before.%1$I AS TABLE public.%1$I', t.relname);
  END LOOP;
END $$;
CREATE FUNCTION rehearsal_before.changes() RETURNS TABLE(tbl text, col text, from_null bigint, changed bigint) LANGUAGE plpgsql AS $f$
DECLARE t record; c record; pk text; cols text; n1 bigint; n2 bigint;
BEGIN
  FOR t IN SELECT relname FROM pg_class WHERE relkind='r' AND relnamespace='rehearsal_before'::regnamespace ORDER BY relname LOOP
    SELECT string_agg(format('a.%1$I = b.%1$I', a.attname), ' AND ') INTO pk FROM pg_index i
      JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid=format('public.%I', t.relname)::regclass AND i.indisprimary;
    IF pk IS NULL THEN
      SELECT string_agg(quote_ident(attname), ',' ORDER BY attnum) INTO cols FROM pg_attribute
        WHERE attrelid=format('rehearsal_before.%I', t.relname)::regclass AND attnum>0 AND NOT attisdropped;
      EXECUTE format('SELECT count(*) FROM (SELECT md5(b::text) FROM rehearsal_before.%1$I b EXCEPT ALL SELECT md5(ROW(%2$s)::text) FROM public.%1$I) x', t.relname, cols) INTO n2;
      IF n2 > 0 THEN tbl := t.relname; col := '(row)'; from_null := 0; changed := n2; RETURN NEXT; END IF;
    ELSE
      FOR c IN SELECT attname FROM pg_attribute WHERE attrelid=format('rehearsal_before.%I', t.relname)::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum LOOP
        EXECUTE format('SELECT count(*) FILTER (WHERE b.%1$I IS NULL), count(*) FROM rehearsal_before.%2$I b JOIN public.%2$I a ON %3$s WHERE a.%1$I::text IS DISTINCT FROM b.%1$I::text', c.attname, t.relname, pk) INTO n1, n2;
        IF n2 > 0 THEN tbl := t.relname; col := c.attname; from_null := n1; changed := n2; RETURN NEXT; END IF;
      END LOOP;
    END IF;
  END LOOP;
END $f$;
SQL

echo "[2/5] Migration of $version on the copy (twice)..."
DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" "$NODE" "$release/scripts/init-postgres.mjs"
DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" "$NODE" "$release/scripts/init-postgres.mjs" >/dev/null
DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" "$NODE" "$release/scripts/post-install-check.mjs" "$release" "$version" --skip-acceptance

echo "      Repeated CHECK constraints left on the copy: $(dup_checks "$REHEARSAL")"
[[ "$(dup_checks "$REHEARSAL")" == 0 ]] || fail "repeated CHECK constraints remain after the migration"
echo "[3/5] Data and schema after the migration..."
after="$(counts "$REHEARSAL")"
"$NODE" -e '
  const parse = (s) => Object.fromEntries(s.split(" ").filter(Boolean).map((x) => x.split("=")));
  const [b, a, owner] = [parse(process.argv[1]), parse(process.argv[2]), process.argv[3]];
  // The migration itself adds Hotel Corali defaults only where missing (payment policy, extras…): never fewer rows.
  const lost = Object.keys(b).filter((t) => Number(a[t] ?? -1) < Number(b[t]));
  if (lost.length) { console.error("FAIL rows lost in: " + lost.join(", ")); process.exit(1); }
  const added = Object.keys(a).filter((t) => !(t in b));
  console.log(`      OK — ${Object.keys(b).length} tables, no row lost; ${added.length} new tables: ${added.join(", ") || "—"}`);' "$copy_counts" "$after" "$owner"
# Allowed: the long-standing v158 backfill (run by every install since v158): a TV with no power method gets one.
changes="$(psql -X -At -F' ' -d "$REHEARSAL" -c "SELECT tbl, col, from_null, changed FROM rehearsal_before.changes()")"
unexpected="$(awk '!($1=="tv_screens" && $2=="power_method" && $3==$4) && NF' <<<"$changes")"
if [[ -n "$changes" ]]; then echo "      Values changed by the migration (table · column · from empty · changed):"; sed 's/^/        /' <<<"$changes"; fi
[[ -z "$unexpected" ]] || fail "existing values changed by the migration (see above; values are not shown)"
psql -X -q -d "$REHEARSAL" -c "SET client_min_messages=warning; DROP SCHEMA rehearsal_before CASCADE"
echo "      OK — no existing value changed${changes:+ (except the allowed fill of empty TV power methods)}: configuration, bookings, folio, users, settings …"
createdb "$FRESH"
DATABASE_URL="$(url "$FRESH")" PMS_OWNER_ID="$owner" "$NODE" "$release/scripts/init-postgres.mjs" >/dev/null
if diff <(schema "$REHEARSAL") <(schema "$FRESH") >"$work/schema.diff"; then
  echo "      OK — upgraded schema = clean $version schema."
else
  echo "      $(grep -c '^[<>]' "$work/schema.diff") differing lines; the first ones:" >&2; head -40 "$work/schema.diff" >&2; fail "upgraded schema differs from a clean install"
fi

echo "[4/5] Room TVs as $version will see them..."
psql -X -d "$REHEARSAL" -c "SELECT r.code AS room, s.app_version AS app, CASE WHEN s.install_id IS NULL THEN 'LEGACY (not enrolled)' ELSE 'enrolled' END AS identity,
    CASE WHEN COALESCE(s.privacy_clear,0)=1 THEN COALESCE(s.privacy_executor,'gateway') ELSE 'off' END AS clearing, s.menu_lock_state AS lock
  FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.active=1 ORDER BY r.code"
enrolled="$(psql -X -At -d "$REHEARSAL" -c "SELECT count(*) FROM tv_screens WHERE install_id IS NOT NULL")"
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
// Every room whose TV clears itself but has no enrolled installation must be flagged; every unlocked TV too.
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
"$NODE" "$work/tv-items.mjs" "$release" "$(url "$REHEARSAL")" "$owner" || fail "TV flags"
echo "      OK — every self-clearing TV without enrollment and every unlocked TV is flagged; no new READY."

echo "[5/5] Production unchanged..."
[[ "$(counts "$prod_db")" == "$prod_counts_before" ]] || echo "      NOTE: production row counts moved during the rehearsal (the live PMS kept working — expected)."
[[ "$(schema "$prod_db" | sha256sum | cut -c1-16)" == "$prod_schema_before" ]] || fail "production schema changed during the rehearsal"
[[ "$(sha256sum "$prod_env" | cut -d' ' -f1)" == "$prod_env_sha" ]] || fail "production runtime.env changed during the rehearsal"
echo "      OK — production schema identical ($prod_schema_before), production runtime.env identical; scratch databases and dump are removed now."
echo
echo "UPGRADE REHEARSAL PASS — $version ($artifact_sha) over a copy of «$prod_db»"
