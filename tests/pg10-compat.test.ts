// Directive 2027 §1 — production runs PostgreSQL 10.23. This container has no PostgreSQL 10, so this is a static check:
// the commercial (C0 → §3/§4/§5) schema block and the SQL of the new modules use nothing newer than PostgreSQL 10.
// The live proof is the pms-test install (same server, PostgreSQL 10.23) and the upgrade rehearsal on a production copy.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/** Syntax added after PostgreSQL 10 (version in the message). */
const NEWER: [RegExp, string][] = [
  [/GENERATED\s+ALWAYS\s+AS\s*\(/i, "stored generated columns (12)"],
  [/\bINCLUDE\s*\(/i, "covering indexes INCLUDE (11)"],
  [/CREATE\s+(OR\s+REPLACE\s+)?PROCEDURE/i, "procedures (11)"],
  [/\bCALL\s+\w+\s*\(/i, "CALL (11)"],
  [/NULLS\s+(NOT\s+)?DISTINCT/i, "NULLS NOT DISTINCT (15)"],
  [/\bMERGE\s+INTO\b/i, "MERGE (15)"],
  [/jsonb_path_|@\?|@@\s*'\$/i, "SQL/JSON path (12)"],
  [/\bWITH\s+TIES\b/i, "FETCH … WITH TIES (13)"],
  [/\bAS\s+(NOT\s+)?MATERIALIZED\b/i, "CTE MATERIALIZED (12)"],
  [/gen_random_uuid\s*\(/i, "gen_random_uuid without pgcrypto (13)"],
  [/\bjson_object\s*\(|\bJSON_TABLE\b|\bIS\s+JSON\b/i, "SQL/JSON constructors (16)"],
  [/\bRANGE\s+BETWEEN\b.*\bGROUPS\b|\bGROUPS\s+BETWEEN\b|\bEXCLUDE\s+(CURRENT|GROUP|TIES)/i, "window GROUPS / EXCLUDE (11)"],
  [/ALTER\s+TABLE\s+\w+\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+\w+\s+\w+[^;]*\bDEFAULT\b[^;]*NOT\s+NULL/i, "fast default on ADD COLUMN (rewrites the table before 11)"],
  [/\bstring_to_table\b|\bunistr\b|\btrim_array\b|\bbit_count\b|\bdate_bin\b/i, "functions from 14+"],
  [/PARTITION\s+BY\s+HASH|DEFAULT\s+PARTITION|PARTITION\s+OF\s+\w+\s+DEFAULT/i, "hash / default partitions (11)"],
];

const schema = readFileSync("server/postgres-schema.sql", "utf8");
const c0 = schema.slice(schema.indexOf("\n-- C0 (commercial 2027): payment hold lifecycle"));
const sources = ["lib/economics-ledger-core.ts", "lib/booking-economics-core.ts", "lib/approval-center-core.ts", "scripts/ai-gateway-core.mjs", "scripts/test-credentials-core.mjs", "scripts/room-hold-core.mjs", "lib/guest-orders.ts"];

test("the commercial schema block uses only PostgreSQL 10 syntax", () => {
  assert.ok(c0.length > 1000, "C0 block found");
  const sql = c0.replace(/--[^\n]*/g, "");
  assert.deepEqual(NEWER.filter(([re]) => re.test(sql)).map(([, what]) => what), []);
  // ON CONFLICT on a partial unique index needs the same WHERE in the conflict target; the code only uses bare DO NOTHING.
  assert.match(sql, /uq_approval_decisions_live ON approval_decisions\(owner_id,source,item_id\) WHERE outcome IN/);
});

test("the SQL of the new modules uses only PostgreSQL 10 syntax", () => {
  for (const f of sources) {
    const src = readFileSync(f, "utf8").replace(/\/\/[^\n]*/g, "");
    const hits = NEWER.filter(([re]) => re.test(src)).map(([, what]) => what);
    assert.deepEqual(hits, [], f);
  }
  const ap = readFileSync("lib/approval-center-core.ts", "utf8");
  assert.doesNotMatch(ap, /ON CONFLICT\s*\(owner_id,\s*source,\s*item_id\)/, "a conflict target on the partial index would need its predicate");
});
