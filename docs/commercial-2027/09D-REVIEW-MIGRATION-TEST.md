# Review: tests/v207-migration-compat.test.ts change in bec592c

> **Applied.** All five suggestions were implemented in `tests/v207-migration-compat.test.ts` on the same branch. Four of the harmful changes listed in §1 were re-run one at a time and the test now fails on each. Details: [08 §5](08-C0-REPORT.md).

Verdict: **ACCEPT WITH CHANGES**. The schema additions are safe, and the allowlist covers exactly what was added. But the matching in the allowlist is much looser than it needs to be, and the "rows unchanged" check proves nothing for the two existing tables that got new columns.

Evidence: a scratch probe at a scratch PGlite probe (not committed). It installs the v206 schema (e0b36ae) in PGlite, adds one campaigns row, then applies the current schema (plus an optional extra SQL file). It uses the test's own shape queries and its C0_SHAPE predicate.

## 1. Does the change weaken protection more than necessary? Yes.

Shape keys (from shapeOf):
- column: `table.column:type:nullable:default`
- constraint: `table:conname:def`
- index: the full `indexdef`
- trigger: `tgname:table`
- function: `name(args):md5(src)`

The C0 rule accepts any key that contains a substring, and that substring can appear in a different part of the key from the one intended:
- `C0_TABLES.some(t => k.includes(t))`
- `k.includes(t) && k.includes(col)`, where the table and the column name can match in different fields, and `col` can be a prefix of a longer name
- `includes("idx_booking_sessions_paid_no_room")`

The allowlist also doesn't pin the type, the nullability or the default.

I added the following file to the probe as `evil.sql`. **Every item was reported "allowed"**, and the removed list stayed empty:

| Change slipped through | Why it matches |
|---|---|
| `campaigns.approved_at_v2 TEXT NOT NULL DEFAULT 'x'` (plus its NOT NULL constraint) | contains "campaigns" and "approved_at" |
| `bookings.campaigns_approved_at BIGINT` (column on an unrelated table) | contains "campaigns" and "approved_at" |
| `rooms.price_change_log_id BIGINT` | contains "price_change_log" |
| `ALTER TABLE campaigns ADD CONSTRAINT campaigns_approved_at_chk CHECK (approved_at > 0)` | contains "campaigns" and "approved_at". On prod this can fail, or take a long lock while it validates |
| `CREATE UNIQUE INDEX ux_campaigns_hash ON campaigns(approved_hash)` | prod upgrade fails if duplicate values exist |
| `CREATE INDEX ix_bs_x ON booking_sessions(status) WHERE fulfilled_booking_id IS NULL` | any index on booking_sessions that mentions a C0 column |
| `FUNCTION price_change_log_wipe()` that does `DELETE FROM bookings` | function name contains "price_change_log" |
| `TRIGGER trg_price_change_log AFTER INSERT ON bookings` | trigger name contains the C0 table name, even though it sits on an unrelated table |
| `UPDATE campaigns SET status='draft' WHERE status='scheduled'` | data change. Not detected, because the fixture has no campaigns rows (see §3) |

The same gaps also mean a C0 column could be NOT NULL without a default and still pass. Such a column fails on a populated production table but passes on the empty test table.

Gaps that already existed before this change, which C0 now sits inside:
- The `NEW_TABLES.some(t => k.includes(t))` filter is just as loose. For example, a trigger named `tv_devices_x` on `bookings` would pass.
- Line 195 (the "v207 only appends" text check) removes everything from `-- v207: reconciliation` to the end of the file. All C0 SQL sits after that marker, so **no text-level check covers the C0 block**, and any statement appended there (UPDATE, DELETE, DROP ...) is never seen by that assertion.

## 2. Does the allowlist cover the actual additions exactly?

What the diff adds (checked against the probe output):
- 2 tables (`partner_change_requests`, `price_change_log`)
- 6 columns on booking_sessions and 3 on campaigns, all nullable with no default
- 1 partial index (`idx_booking_sessions_paid_no_room`)
- 2 indexes on the new tables, plus their primary keys and NOT NULL constraints

Every added key is matched, and no added key is left unmatched. The table list is checked as exact equality, so the tables are covered in both directions.

The columns and the index are only checked one way (added ⊆ allowed). If a C0 column or the C0 index were dropped from the schema, the test would not notice. So the allowlist is "no less", but it is not "no more".

## 3. Does "rows of t unchanged" still hold for booking_sessions and campaigns?

It passes only because **v206WithData() inserts no rows into booking_sessions or campaigns** (neither table appears anywhere in the fixtures). The snapshot hashes `md5(x::text)` over the whole row. Adding a column changes that text: the probe shows `(…,1,1)` becoming `(…,1,1,,,)`, and `md5 equal: false`.

If those tables had rows, the assertion would fail as written. Since they don't, it compares `[]` with `[]` and guarantees nothing about data in the two existing tables that this branch touches. Any data change to them, such as the UPDATE above, goes undetected.

## 4. Are the additions safe for a production upgrade?

Yes, with two notes.
- **Idempotent:** every ADD COLUMN, CREATE TABLE and CREATE INDEX uses IF NOT EXISTS. The test's second run gives an identical snapshot.
- **No table rewrite:** the new columns are nullable with no default, so adding them only changes the catalog. That holds on PG10 as well.
- **Works on PG10:** there are no inline CHECK, REFERENCES or UNIQUE clauses (the test's own check confirms this). `ADD COLUMN IF NOT EXISTS` needs PG9.6+, and IF NOT EXISTS indexes and partial indexes need PG9.5+.
- **No data statements** in the C0 SQL.
- **Note: index lock.** `idx_booking_sessions_paid_no_room` is built without CONCURRENTLY, which isn't possible inside the migration transaction anyway. The build takes a SHARE lock that blocks writes to booking_sessions while it scans the whole table. That is acceptable for a table of hotel-PMS size, but worth knowing for a busy system.
- **Note: missing FK.** `fulfilled_booking_id` has no foreign key. That is consistent with the PG10 rule, and integrity relies on the code.

Changes in how the campaign worker behaves (scripts/campaign-worker.mjs):
- **Scheduled campaigns revert to draft.** A campaign that is already `scheduled` but has no approval goes back to `draft`, and its schedule and approval are cleared, on the worker's first run. Only an `out.blocked` counter records this; nobody is notified. This **is documented** in docs/commercial-2027/08-C0-REPORT.md §2 ("Μία συνέπεια…").
- **Recipients left in `sending` are not retried.** A recipient row stuck in `sending` for more than 10 minutes is now marked `unconfirmed` instead of being sent again. That affects campaigns that are mid-send during the upgrade, and it is **not** listed in §2 of the report.
- **The report overstates the test.** §5 says «Κάθε άλλη προσθήκη εξακολουθεί να απορρίπτεται» ("every other addition is still refused"). As §1 above shows, that is not accurate.

## 5. Test run

`node --experimental-strip-types --test tests/v207-migration-compat.test.ts tests/schema-compat.test.ts`: **13 tests, 13 pass, 0 fail** (about 55 s).

## Suggested tighter matching (described here, not applied)

1. **Exact expected keys for the changes to existing tables, checked both ways:**
   ```ts
   const C0_EXISTING = [
     "booking_sessions.provider_session_id:text:YES:", "booking_sessions.fulfilled_booking_id:bigint:YES:",
     "booking_sessions.async_pending_at:bigint:YES:", "booking_sessions.unbooked_payment_provider:text:YES:",
     "booking_sessions.unbooked_payment_reference:text:YES:", "booking_sessions.unbooked_payment_cents:bigint:YES:",
     "campaigns.approved_by:bigint:YES:", "campaigns.approved_at:bigint:YES:", "campaigns.approved_hash:text:YES:",
     "CREATE INDEX idx_booking_sessions_paid_no_room ON public.booking_sessions USING btree (owner_id, status) WHERE (status = 'paid_no_room'::text)",
   ].sort();
   ```
2. **New tables matched by the structure of the key, not by substring.** A key belongs to new table `t` only if one of these holds:
   - `k.startsWith(t + ".")` (a column)
   - `k.startsWith(t + ":")` (a constraint)
   - `/ ON public\.${t} USING /.test(k)` (an index)
   - `k.endsWith(":" + t)` (a trigger)

   Functions are never allowed. Apply the same rule to NEW_TABLES.
3. **Then assert both directions:**
   `assert.deepEqual(added.filter(k => !belongsToNewTable(k)).sort(), C0_EXISTING)`
4. **Make the row check meaningful:**
   - In v206WithData, insert at least one row into booking_sessions and campaigns, including a `scheduled` campaign.
   - In snapshot, hash only the columns the table had before. Either compare `to_jsonb(x)` with the new C0 columns removed, or hash `row(<v206 column list>)::text`, so that adding a nullable column doesn't change the hash and any value change does.
5. **Re-cover the tail of the schema file:** replace the "strip to EOF after reconciliation" regex with an exact check of the C0 tail text (or strip only the known C0 block), so that no unreviewed SQL can be appended after the reconciliation block.
