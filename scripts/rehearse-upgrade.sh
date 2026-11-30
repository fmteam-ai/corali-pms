#!/usr/bin/env bash
# v206: rehearse the upgrade on a COPY of the production database, before the real one.
#
#   bash scripts/rehearse-upgrade.sh --prod-env /home/corali/apps/corali-pms/runtime.env --expect-sha256 HEX
#
# Run as root from a ROOT-OWNED folder holding the extracted release and its archive (e.g. /opt/corali-release/…).
#
# Safety (Red Team RT-01 + full review):
#   • Production is only READ: one pg_dump (data) plus catalogue reads, with the application's own login from
#     runtime.env, in sessions forced read-only (default_transaction_read_only=on, checked). At the end the script proves
#     the production schema and runtime.env did not change. Nothing is ever created in the production cluster.
#   • The copy lives in a PRIVATE, throw-away PostgreSQL cluster of the SAME major version as production, started for
#     this run only, owned by the application's OS user (corali, never root), listening on a socket in its own folder
#     (no TCP). Code restored from production (functions, triggers) or run by the migration can at most act as that OS
#     user — never as root, never on the production cluster. root never connects to it.
#   • Before anything runs: the release folder must be root-owned and not writable by others, and every file must be
#     the one the release QA tested (RELEASE-EVIDENCE.json, --require-evidence); the archive must be the expected one.
#   • One rehearsal at a time (flock). Free disk space is checked first. Cleanup on success, failure and interruption.
#
# Steps: 1. pg_dump of production → pg_restore into the private cluster (also a restore drill).
#        2. The release's own migration (init-postgres.mjs), twice (timed), then its post-install check.
#        3. No row lost, no existing value changed (only empty values filled), schema = clean install (object by
#           object), 0 repeated CHECKs, every production object owned by (a role of) the application login.
#        4. The room TVs as this release will see them and what the PMS will flag for them.
#        5. Production schema and runtime.env unchanged.
# Options: --as-user USER (OS user of the private cluster; default: owner of runtime.env), --work-parent DIR (default:
# that user's home), --pg-bin DIR (server binaries of production's major version; found automatically otherwise).
# Test-only failure injection: CORALI_REHEARSAL_FAIL_AT=after-restore|after-migrate|before-compare.
set -Eeuo pipefail

release="$(cd "$(dirname "$0")/.." && pwd -P)"
prod_env="" expect_sha="" run_user="" work_parent="" pg_bin=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prod-env) prod_env="${2:-}"; shift 2 ;;
    --expect-sha256) expect_sha="${2:-}"; shift 2 ;;
    --as-user) run_user="${2:-}"; shift 2 ;;
    --work-parent) work_parent="${2:-}"; shift 2 ;;
    --pg-bin) pg_bin="${2:-}"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
[[ -n "$prod_env" && -f "$prod_env" ]] || { echo "Usage: bash scripts/rehearse-upgrade.sh --prod-env /home/USER/apps/corali-pms/runtime.env --expect-sha256 HEX" >&2; exit 2; }
[[ "$(id -u)" == 0 ]] || { echo "Run as root" >&2; exit 2; }
version="$(cat "$release/DEPLOY_VERSION.txt" 2>/dev/null || echo unknown)"
NODE="${NODE:-$(command -v node)}"
fail() { echo "FAIL $*" >&2; exit 1; }
inject() { [[ "${CORALI_REHEARSAL_FAIL_AT:-}" != "$1" ]] || fail "INJECTED_FAILURE $1"; }

# ── The exact, untouched release ──────────────────────────────────────────────────────────────────────────────────
[[ -z "$(find "$release" -maxdepth 0 \( ! -user root -o -perm /022 \) -print)" ]] || fail "release folder $release must be owned by root and not writable by others (extract it as root into a root folder, e.g. /opt/corali-release)"
bad="$(find "$release" \( ! -user root -o -perm /022 \) -not -type l -print -quit)"
[[ -z "$bad" ]] || fail "release file not owned by root or writable by others: $bad"
archive="$(ls "$release"/corali-pms-cpanel-*-root.tar.gz 2>/dev/null | head -1 || true)"
[[ -n "$archive" ]] || fail "the release archive must sit in $release next to the extracted files"
artifact_sha="$(sha256sum "$archive" | cut -d' ' -f1)"
[[ ! -f "$archive.sha256" || "$(cut -d' ' -f1 "$archive.sha256")" == "$artifact_sha" ]] || fail "archive does not match its .sha256"
[[ -z "$expect_sha" || "$artifact_sha" == "$expect_sha" ]] || fail "artifact $artifact_sha is not the expected $expect_sha"
echo "Artifact SHA-256: $artifact_sha${expect_sha:+ (= expected)}"
"$NODE" "$release/scripts/post-install-check.mjs" "$release" "$version" --require-evidence --no-db --skip-acceptance >/dev/null \
  || fail "the extracted files are not exactly the ones the release QA tested (post-install-check --require-evidence)"
echo "Release files: identical to the QA-tested package ($(cut -c1-80 <<<"$("$NODE" -e 'const e=require(process.argv[1]);console.log(`${e.qa.verdict} ${e.qa.passed}/${e.qa.total}, commit ${e.qa.commit}`)' "$release/RELEASE-EVIDENCE.json")"))"

# ── One rehearsal at a time ───────────────────────────────────────────────────────────────────────────────────────
lockfile="${CORALI_REHEARSAL_LOCK:-}"
if [[ -z "$lockfile" ]]; then for d in /run/lock /var/lock; do [[ -d "$d" && ! -L "$d" ]] && { lockfile="$d/corali-rehearsal.lock"; break; }; done; fi
[[ -n "$lockfile" ]] || fail "no root lock folder (/run/lock or /var/lock)"
[[ ! -L "$lockfile" ]] || fail "lock file is a symbolic link: $lockfile"
exec 9>"$lockfile"
flock -n 9 || { echo "FAIL another upgrade rehearsal is running (lock $lockfile) — nothing was touched" >&2; exit 3; }

# ── Production: the application's own login, read-only sessions (root work folder: password file, dump) ──────────
run_id="$(date -u +%Y%m%d%H%M%S)_$$_$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
work="$(mktemp -d /root/corali-rehearsal.XXXXXX 2>/dev/null || mktemp -d)"
chmod 700 "$work"
scratch="" cluster_started=0
as_user() { runuser -u "$run_user" -- env -i PATH="$PATH" HOME="$scratch" LANG=C.UTF-8 PGHOST="$scratch" PGPORT="$port" PGUSER=rehearsal PGDATABASE=postgres "$@"; }
cleanup() {
  if [[ "$cluster_started" == 1 ]]; then as_user "$pg_bin/pg_ctl" -D "$scratch/data" -m immediate -w stop >/dev/null 2>&1 || true; fi
  # The private cluster's folder belongs to the application user: removed AS that user (root never deletes in a folder
  # that user controls).
  if [[ -n "$scratch" ]]; then runuser -u "$run_user" -- rm -rf -- "$scratch" 2>/dev/null || echo "WARN could not remove $scratch" >&2; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'echo "Interrupted — cleaning up" >&2; exit 130' INT TERM HUP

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
prod() { PGPASSFILE="$work/pgpass" PGOPTIONS="-c default_transaction_read_only=on" "$@" -h "$prod_host" -p "$prod_port" -U "$prod_user" -d "$prod_db"; }
prod_psql() { prod psql -X -v ON_ERROR_STOP=1 "$@"; }
[[ "$(prod_psql -At -c 'SHOW default_transaction_read_only')" == on ]] || fail "production session is not read-only"
prod_major="$(prod_psql -At -c "SELECT current_setting('server_version_num')::int / 10000")"
[[ "$prod_major" -ge 10 ]] || fail "unexpected production server version"
prod_version="$(prod_psql -At -c 'SHOW server_version')"

# ── Server binaries of production's major version, OS user of the private cluster ─────────────────────────────────
if [[ -z "$pg_bin" ]]; then
  for d in "$(dirname "$(readlink -f "$(command -v pg_ctl 2>/dev/null || command -v pg_dump)")")" /usr/pgsql-"$prod_major"/bin /usr/lib/postgresql/"$prod_major"/bin /usr/local/pgsql/bin /usr/bin; do
    if [[ -x "$d/initdb" && -x "$d/pg_ctl" && -x "$d/postgres" ]] && [[ "$("$d/initdb" --version | grep -oE '[0-9]+' | head -1)" == "$prod_major" ]]; then pg_bin="$d"; break; fi
  done
fi
[[ -n "$pg_bin" && -x "$pg_bin/initdb" ]] || fail "no PostgreSQL $prod_major server binaries (initdb, pg_ctl) found — pass --pg-bin DIR"
[[ "$("$pg_bin/initdb" --version | grep -oE '[0-9]+' | head -1)" == "$prod_major" ]] || fail "$pg_bin is not PostgreSQL $prod_major"
run_user="${run_user:-$(stat -c %U "$prod_env")}"
[[ "$run_user" != root ]] && id "$run_user" >/dev/null 2>&1 || fail "the private cluster must run as the application OS user (--as-user), not «$run_user»"
work_parent="${work_parent:-$(getent passwd "$run_user" | cut -d: -f6)}"
[[ -d "$work_parent" ]] || fail "no folder for the private cluster: $work_parent"

prod_env_sha="$(sha256sum "$prod_env" | cut -d' ' -f1)"
echo "Rehearsal of $version on a copy of «$prod_db» (owner $owner) — production PostgreSQL $prod_version read as «$prod_user», read-only sessions."

# Every table, sequence, view and function must belong to (a role of) the application login: the real install runs
# the migration as that login, which must own what it alters.
foreign="$(prod_psql -At -c "SELECT string_agg(x, ', ') FROM (
  SELECT c.relname AS x FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','S','v','m','f','p') AND NOT pg_has_role(current_user, c.relowner, 'USAGE')
  UNION ALL SELECT p.proname||'()' FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND NOT pg_has_role(current_user, p.proowner, 'USAGE')
  LIMIT 10) f")"
[[ -z "$foreign" ]] || fail "objects not owned by «$prod_user» (the migration could not alter them): $foreign"
echo "      Ownership: every production object belongs to (a role of) «$prod_user»."

db_bytes="$(prod_psql -At -c "SELECT pg_database_size(current_database())")"
need_kb=$(( db_bytes * 4 / 1024 + 1024 * 1024 ))
free_kb="$(df -Pk "$work_parent" | awk 'NR==2 {print $4}')"; free_root_kb="$(df -Pk "$work" | awk 'NR==2 {print $4}')"
(( free_kb >= need_kb && free_root_kb >= db_bytes / 1024 + 262144 )) || fail "not enough free disk: need about $((need_kb / 1024)) MB in $work_parent (have $((free_kb / 1024)) MB)"

prod_counts_before="$(prod_psql -At -c "SELECT count(*) FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace")"
echo "Repeated CHECK constraints in production today (PostgreSQL 10 re-adds inline checks on every install): $(prod_psql -At -c "SELECT count(*) FROM (SELECT row_number() OVER (PARTITION BY conrelid, pg_get_constraintdef(oid) ORDER BY conname) AS n, conname FROM pg_constraint WHERE contype='c' AND connamespace='public'::regnamespace) d WHERE n>1 OR conname ~ '^(rate_plans_deposit_percent|tv_screens_privacy_executor|tv_screens_power_off_mode)_check[0-9]+$'")"

# Object-by-object description of a schema (columns, constraints, indexes, triggers, functions, sequences), for
# comparing an upgraded copy with a clean install and production before / after.
SHAPE_SQL="SELECT 'col '||table_name||'.'||column_name||' '||data_type||' '||is_nullable||' '||COALESCE(column_default,'') FROM information_schema.columns WHERE table_schema='public' AND table_name<>'migration_runs'
 UNION ALL SELECT 'con '||conrelid::regclass::text||' '||conname||' '||pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace='public'::regnamespace AND conrelid<>0 AND conrelid::regclass::text<>'migration_runs'
 UNION ALL SELECT 'idx '||tablename||' '||indexdef FROM pg_indexes WHERE schemaname='public' AND tablename<>'migration_runs'
 UNION ALL SELECT 'trg '||pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
 UNION ALL SELECT 'fn '||p.proname||'('||pg_get_function_identity_arguments(p.oid)||') '||md5(p.prosrc) FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
 UNION ALL SELECT 'seq '||sequence_name FROM information_schema.sequences WHERE sequence_schema='public' AND sequence_name NOT LIKE 'migration_runs%'
 ORDER BY 1"
prod_psql -At -c "$SHAPE_SQL" >"$work/prod-shape-before.txt" || fail "could not read the production schema"
[[ -s "$work/prod-shape-before.txt" ]] || fail "empty production schema description"

echo "[1/5] Copy of production (pg_dump → private PostgreSQL $prod_major cluster)..."
prod "$pg_bin/pg_dump" -Fc --no-owner --no-privileges -f "$work/prod.dump" 2>/dev/null || prod pg_dump -Fc --no-owner --no-privileges -f "$work/prod.dump"
scratch="$work_parent/.corali-rehearsal-$run_id"
runuser -u "$run_user" -- mkdir -m 700 -- "$scratch"
install -o "$run_user" -m 600 "$work/prod.dump" "$scratch/prod.dump"
# The release stays root's (its scripts are 750): the application user works on its own copy, read by root and
# written by the user, and checked again against the QA evidence before anything of it runs.
runuser -u "$run_user" -- mkdir -m 700 -- "$scratch/release"
tar -C "$release" --exclude='./*.tar.gz' --exclude='./*.tar.gz.sha256' -cf - . | runuser -u "$run_user" -- tar -C "$scratch/release" --no-same-owner -xf -
as_user "$NODE" "$scratch/release/scripts/post-install-check.mjs" "$scratch/release" "$version" --require-evidence --no-db --skip-acceptance >/dev/null \
  || fail "the application user's copy of the release differs from the QA evidence"
app_release="$scratch/release"
port=$(( 47000 + RANDOM % 2000 ))
as_user "$pg_bin/initdb" -D "$scratch/data" -U rehearsal -A trust -E UTF8 --locale=C >/dev/null
cluster_started=1
as_user "$pg_bin/pg_ctl" -D "$scratch/data" -l "$scratch/server.log" -w -o "-p $port -k $scratch -c listen_addresses='' -c fsync=off -c full_page_writes=off" start >/dev/null
REHEARSAL=rehearsal FRESH=fresh
as_user psql -X -q -v ON_ERROR_STOP=1 -c "CREATE DATABASE $REHEARSAL" -c "CREATE DATABASE $FRESH"
sq() { as_user psql -X -v ON_ERROR_STOP=1 -d "$1" "${@:2}"; }   # SQL on the private cluster, as the application OS user
as_user "$pg_bin/pg_restore" --exit-on-error --no-owner --no-privileges -d "$REHEARSAL" "$scratch/prod.dump"
copy_counts="$(sq "$REHEARSAL" -At -c "SELECT string_agg(t||'='||n, ' ' ORDER BY t) FROM (SELECT relname AS t, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', relname), false, true, '')))[1]::text AS n FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace AND relname<>'migration_runs') x")"
echo "      OK — restored without error into a private cluster run by «$run_user» (not root): $(wc -w <<<"$copy_counts") tables (restore drill)."
inject after-restore

# A frozen copy of every table before the migration, to prove afterwards that no existing value changed. Values are
# never printed — only table, column and row counts.
sq "$REHEARSAL" -q >/dev/null <<'SQL'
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

url() { echo "postgresql://rehearsal@/$1?host=$scratch&port=$port"; }
echo "[2/5] Migration of $version on the copy (twice)..."
t0="$(date +%s%N)"
as_user env DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" "$NODE" "$app_release/scripts/init-postgres.mjs"
t1="$(date +%s%N)"
as_user env DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" "$NODE" "$app_release/scripts/init-postgres.mjs" >/dev/null
migration_ms=$(( (t1 - t0) / 1000000 ))
as_user env DATABASE_URL="$(url "$REHEARSAL")" PMS_OWNER_ID="$owner" "$NODE" "$app_release/scripts/post-install-check.mjs" "$app_release" "$version" --require-evidence --skip-acceptance
runs="$(sq "$REHEARSAL" -At -c "SELECT string_agg(result, ', ' ORDER BY id) FROM migration_runs")"
echo "      Migration runs recorded on the copy: $runs"
[[ "$runs" == "PASS, PASS" ]] || fail "the migration did not pass twice"
echo "      Migration time on the copy: $(awk -v ms="$migration_ms" 'BEGIN{printf "%.1f", ms/1000}') s — during the real install PMS and Booking wait about this long (more under load): install at a quiet hour."
inject after-migrate
left="$(sq "$REHEARSAL" -At -c "SELECT count(*) FROM (SELECT row_number() OVER (PARTITION BY conrelid, pg_get_constraintdef(oid) ORDER BY conname) AS n, conname FROM pg_constraint WHERE contype='c' AND connamespace='public'::regnamespace) d WHERE n>1 OR conname ~ '^(rate_plans_deposit_percent|tv_screens_privacy_executor|tv_screens_power_off_mode)_check[0-9]+$'")"
echo "      Repeated CHECK constraints left on the copy: $left"
[[ "$left" == 0 ]] || fail "repeated CHECK constraints remain after the migration"

echo "[3/5] Data and schema after the migration..."
after="$(sq "$REHEARSAL" -At -c "SELECT string_agg(t||'='||n, ' ' ORDER BY t) FROM (SELECT relname AS t, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM public.%I', relname), false, true, '')))[1]::text AS n FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace AND relname<>'migration_runs') x")"
"$NODE" -e '
  const parse = (s) => Object.fromEntries(s.split(" ").filter(Boolean).map((x) => x.split("=")));
  const [b, a] = [parse(process.argv[1]), parse(process.argv[2])];
  const lost = Object.keys(b).filter((t) => Number(a[t] ?? -1) < Number(b[t]));
  if (lost.length) { console.error("FAIL rows lost in: " + lost.join(", ")); process.exit(1); }
  const added = Object.keys(a).filter((t) => !(t in b));
  console.log(`      OK — ${Object.keys(b).length} tables, no row lost; ${added.length} new tables: ${added.join(", ") || "—"}`);' "$copy_counts" "$after"
# Allowed: filling a value that was empty (NULL or '') — e.g. the v158 TV power-method backfill, missing translations.
changes="$(sq "$REHEARSAL" -At -F' ' -c "SELECT tbl, col, from_empty, changed FROM rehearsal_before.changes()")"
unexpected="$(awk 'NF && $3!=$4' <<<"$changes")"
if [[ -n "$changes" ]]; then echo "      Values changed by the migration (table · column · were empty · changed):"; sed 's/^/        /' <<<"$changes"; fi
[[ -z "$unexpected" ]] || fail "existing values changed by the migration (see above; values are not shown)"
sq "$REHEARSAL" -q -c "SET client_min_messages=warning; DROP SCHEMA rehearsal_before CASCADE"
echo "      OK — no existing value replaced${changes:+ (only empty values filled)}: configuration, bookings, folio, users, settings …"
inject before-compare
as_user env DATABASE_URL="$(url "$FRESH")" PMS_OWNER_ID="$owner" "$NODE" "$app_release/scripts/init-postgres.mjs" >/dev/null
sq "$REHEARSAL" -At -c "$SHAPE_SQL" >"$work/upgraded.txt" || fail "could not describe the upgraded schema"
sq "$FRESH" -At -c "$SHAPE_SQL" >"$work/fresh.txt" || fail "could not describe the clean schema"
[[ -s "$work/upgraded.txt" && -s "$work/fresh.txt" ]] || fail "empty schema description"
if diff "$work/upgraded.txt" "$work/fresh.txt" >"$work/schema.diff"; then
  echo "      OK — upgraded schema = clean $version schema ($(wc -l <"$work/fresh.txt") objects compared one by one)."
else
  echo "      $(grep -c '^[<>]' "$work/schema.diff") differing objects; the first ones:" >&2; head -40 "$work/schema.diff" >&2; fail "upgraded schema differs from a clean install"
fi

echo "[4/5] Room TVs as $version will see them..."
sq "$REHEARSAL" -c "SELECT r.code AS room, s.app_version AS app, CASE WHEN s.install_id IS NULL THEN 'LEGACY (not enrolled)' ELSE 'enrolled' END AS identity,
    CASE WHEN COALESCE(s.privacy_clear,0)=1 THEN COALESCE(s.privacy_executor,'gateway') ELSE 'off' END AS clearing, s.menu_lock_state AS lock
  FROM tv_screens s JOIN rooms r ON r.id=s.room_id AND r.owner_id=s.owner_id WHERE s.active=1 ORDER BY r.code"
enrolled="$(sq "$REHEARSAL" -At -c "SELECT count(*) FROM tv_screens WHERE install_id IS NOT NULL")"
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
install -o "$run_user" -m 600 "$work/tv-items.mjs" "$scratch/tv-items.mjs"
echo "      What the PMS home page and bell will flag for the TVs right after the upgrade:"
as_user "$NODE" "$scratch/tv-items.mjs" "$app_release" "$(url "$REHEARSAL")" "$owner" || fail "TV flags"
echo "      OK — every self-clearing TV without enrollment and every unlocked TV is flagged; no new READY."

echo "[5/5] Production unchanged..."
prod_psql -At -c "$SHAPE_SQL" >"$work/prod-shape-after.txt" || fail "could not read the production schema"
cmp -s "$work/prod-shape-before.txt" "$work/prod-shape-after.txt" || fail "production schema changed during the rehearsal"
[[ "$(prod_psql -At -c "SELECT count(*) FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace")" == "$prod_counts_before" ]] || fail "production tables changed during the rehearsal"
[[ "$(sha256sum "$prod_env" | cut -d' ' -f1)" == "$prod_env_sha" ]] || fail "production runtime.env changed during the rehearsal"
echo "      OK — production schema identical ($(wc -l <"$work/prod-shape-after.txt") objects), runtime.env identical; the private cluster and the dump are removed now."
echo
echo "UPGRADE REHEARSAL PASS — $version ($artifact_sha) over a copy of «$prod_db» (PostgreSQL $prod_version)"
