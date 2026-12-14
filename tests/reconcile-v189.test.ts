import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { athensToday, compareRemote, groupMismatches, missingCoverage, otaReconcile, parseRemoteAvailability, queueOtaResync } from "../scripts/ota-reconcile-core.mjs";
import { sendOutcome, failedStatus } from "../scripts/delivery-policy-core.mjs";
import { planOutbox } from "../scripts/channel-core.mjs";
import { spawnSync } from "node:child_process";
import { saveReconciliation, stripeReconcile } from "../scripts/stripe-reconcile-core.mjs";
import { reconcile } from "../scripts/reconcile-core.mjs";
import { moneyReconcileDue, moneyReconcileGate } from "../scripts/reliability-core.mjs";
import { REHEARSAL_MARKER, backupTime, evaluateRehearsal, newestBackup, sameDatabase, tablesWithData, targetDecision } from "../scripts/restore-rehearsal-core.mjs";
import { contentHash, fileManifest, verifyManifest } from "../scripts/release-evidence-core.mjs";

const o = "hotel-corali";
type Row = Record<string, unknown>;
const addDays = (d: string, n: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
async function fresh() {
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Row>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
  return { db, pool };
}

test("v189 OTA reconciliation: a change that never reached the OTAs is found; queued changes are not differences", async () => {
  const { db, pool } = await fresh();
  try {
    const now = Date.now(), today = athensToday(now);
    assert.equal((await otaReconcile({ pool, owner: o, now })).active, false, "no mapped room types: inactive");
    await db.query(`INSERT INTO channel_room_mappings(owner_id,room_type,external_room_type_id,updated_at) VALUES($1,'double','rt-1',1)`, [o]);
    await db.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(1,$1,'101','double',2,1,1,'clean'),(2,$1,'102','double',2,1,1,'clean')`, [o]);
    // Last push: 2 free for days +10..+14.
    for (let i = 10; i <= 14; i++) await db.query(`INSERT INTO channel_availability_state(owner_id,room_type,date,available,pushed_at) VALUES($1,'double',$2,2,1)`, [o, addDays(today, i)]);
    let r = await otaReconcile({ pool, owner: o, now, days: 20 });
    // v190: dates never sent are differences too (ota: null), queued like the others.
    assert.deepEqual(r.changed, []);
    assert.ok(r.neverPushed > 0);
    assert.deepEqual(r.unsent!.map((m) => `${m.from}..${m.to}:${m.pms}`), [`${today}..${addDays(today, 9)}:2`, `${addDays(today, 15)}..${addDays(today, 20)}:2`]);
    // Treat them as sent from here on, to test the «changed» case alone.
    await db.query(`INSERT INTO channel_availability_state(owner_id,room_type,date,available,pushed_at) SELECT $1,'double',d::date::text,2,1 FROM generate_series($2::date,$3::date,interval '1 day') d ON CONFLICT DO NOTHING`, [o, today, addDays(today, 20)]);
    // A booking for +11..+13 written without its availability change (the fault this check exists for).
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna',$2,$3,'confirmed',1,1,0,1)`, [o, addDays(today, 11), addDays(today, 13)]);
    r = await otaReconcile({ pool, owner: o, now, days: 20 });
    assert.deepEqual(r.mismatches, [{ roomType: "double", from: addDays(today, 11), to: addDays(today, 12), pms: 1, ota: 2 }]);
    // Queued again: no longer a difference (it is on its way), and the queue holds exactly that range.
    assert.equal(await queueOtaResync({ pool, owner: o, mismatches: r.mismatches, now }), 1);
    const after = await otaReconcile({ pool, owner: o, now, days: 20 });
    assert.deepEqual(after.mismatches, []);
    assert.equal(after.pendingSync, 2, "v191: the queued dates are «pending sync», not agreement");
    const q = (await db.query<Row>(`SELECT date_from,date_to,reason FROM channel_sync_outbox`)).rows;
    assert.deepEqual(q, [{ date_from: addDays(today, 11), date_to: addDays(today, 12), reason: "reconcile" }]);
    assert.deepEqual(groupMismatches([{ roomType: "a", date: "2026-08-02", pms: 1, ota: 2 }, { roomType: "a", date: "2026-08-01", pms: 1, ota: 2 }, { roomType: "a", date: "2026-08-04", pms: 1, ota: 2 }]).map((m) => `${m.from}..${m.to}`), ["2026-08-01..2026-08-02", "2026-08-04..2026-08-04"]);
  } finally { await db.close(); }
});

test("v189 Stripe reconciliation: a payment Stripe took that the PMS never recorded, a wrong amount, pagination", async () => {
  const { db, pool } = await fresh();
  try {
    const t = Date.parse("2026-07-15T10:00:00Z"), sec = Math.floor(t / 1000);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-08-01','2026-08-03','confirmed',30000,0,1),(2,$1,'CR-2','Ben','2026-08-01','2026-08-03','confirmed',20000,0,1)`, [o]);
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,1,'stripe','pi_ok','payment','succeeded',10000,$2),($1,2,'stripe','pi_amount','payment','succeeded',5000,$2),($1,2,'stripe','pi_gone','payment','succeeded',7000,$2)`, [o, t - 3_600_000]);
    const page1 = { data: [{ id: "pi_ok", status: "succeeded", amount_received: 10000, created: sec - 3600 }, { id: "pi_amount", status: "succeeded", amount_received: 6000, created: sec - 3600 }], has_more: true };
    const page2 = { data: [{ id: "pi_missing", status: "succeeded", amount_received: 12000, created: sec - 1800, metadata: { booking_reference: "CR-9" } }, { id: "pi_other_hotel", status: "succeeded", amount_received: 999, created: sec, metadata: { owner_id: "another" } }, { id: "pi_failed", status: "requires_payment_method", amount: 5000, created: sec }], has_more: false };
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push(url);
      assert.equal((init.headers as Record<string, string>).Authorization, "Bearer sk_test_x");
      return new Response(JSON.stringify(url.includes("starting_after=pi_amount") ? page2 : page1), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await stripeReconcile({ pool, owner: o, secretKey: "sk_test_x", fromMs: t - 86_400_000, toMs: t + 60_000, fetchImpl });
    assert.equal(calls.filter((u) => u.includes("/payment_intents?")).length, 2, "two list pages");
    assert.deepEqual(calls.filter((u) => !u.includes("/payment_intents?")), ["https://api.stripe.com/v1/payment_intents/pi_gone"], "R14: the PMS-only payment read on its own (not readable here: still reported)");
    assert.equal(r.complete, true);
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.providerRef}:${i.amountCents}`), ["amount_differs:pi_amount:1000", "stripe_not_recorded:pi_missing:12000", "pms_not_in_stripe:pi_gone:7000"]);
    assert.match(r.issues[1].detail, /CR-9.*webhook/);
    assert.equal(r.totals.stripeCents, 28000);
    assert.equal(await saveReconciliation(pool, o, "stripe", { issues: r.issues, totals: r.totals }), "fail");
    assert.equal(await saveReconciliation(pool, o, "folio", { issues: [] }), "ok");
    // Stripe unreachable: an error the PMS shows, never «no differences».
    const down = (async () => new Response(JSON.stringify({ error: { message: "Invalid API Key" } }), { status: 401 })) as unknown as typeof fetch;
    await assert.rejects(stripeReconcile({ pool, owner: o, secretKey: "sk_bad", fromMs: t - 1000, toMs: t, fetchImpl: down }), /STRIPE_HTTP_401: Invalid API Key/);
  } finally { await db.close(); }
});

test("v189 restore rehearsal verdicts and the release evidence of the installed files", () => {
  assert.equal(newestBackup(["x.txt", "corali-db-2026-07-14-03-40-00.dump.enc", "corali-db-2026-07-15-03-40-00.dump.enc"]), "corali-db-2026-07-15-03-40-00.dump.enc");
  assert.equal(backupTime("corali-db-2026-07-15-03-40-00.dump.enc"), Date.UTC(2026, 6, 15, 3, 40, 0));
  const toc = tablesWithData(`;\n; Archive created at 2026-07-15\n215; 1259 16390 TABLE public bookings corali\n3401; 0 16390 TABLE DATA public bookings corali\n3402; 0 16400 TABLE DATA public rooms corali\n3403; 0 16410 TABLE DATA public "folio_entries" corali\n`);
  assert.deepEqual([...toc].sort(), ["bookings", "folio_entries", "rooms"]);
  assert.equal(sameDatabase("postgres://a:b@localhost:5432/corali", "postgresql://c:d@127.0.0.1/corali"), true);
  assert.equal(sameDatabase("postgres://a:b@localhost/corali", "postgres://a:b@localhost/corali_rehearsal"), false);
  // Archive fine but not restored → partial; restored with the expected rows → ok; rows missing → failed.
  assert.equal(evaluateRehearsal({ toc, liveBefore: { bookings: 100, rooms: 20, folio_entries: 500 } }).status, "partial");
  assert.equal(evaluateRehearsal({ toc, restored: { bookings: 100, rooms: 20, folio_entries: 497 }, liveBefore: { bookings: 100, rooms: 20, folio_entries: 500 } }).status, "ok");
  const bad = evaluateRehearsal({ toc, restored: { bookings: 40, rooms: 20, folio_entries: 500 }, liveBefore: { bookings: 100, rooms: 20, folio_entries: 500 } });
  assert.equal(bad.status, "failed");
  assert.match(JSON.stringify(bad.checks.filter((c) => !c.ok)), /bookings.*επαναφορά 40/);
  assert.equal(evaluateRehearsal({ toc, liveBefore: { payment_transactions: 3 } }).status, "failed", "a table with live data missing from the archive");

  const dir = mkdtempSync(path.join(os.tmpdir(), "evidence-"));
  try {
    mkdirSync(path.join(dir, "scripts"));
    writeFileSync(path.join(dir, "server.js"), "console.log(1)");
    writeFileSync(path.join(dir, "scripts", "a.mjs"), "export {}");
    writeFileSync(path.join(dir, "runtime.env"), "SECRET=1");
    const m = fileManifest(dir);
    assert.deepEqual(Object.keys(m).sort(), ["scripts/a.mjs", "server.js"], "runtime.env is never part of it");
    assert.equal(contentHash(m), contentHash({ ...m }));
    assert.equal(verifyManifest(dir, m).ok, true);
    writeFileSync(path.join(dir, "added-on-server.txt"), "x");
    assert.equal(verifyManifest(dir, m).ok, true, "files added on the server are ignored");
    writeFileSync(path.join(dir, "server.js"), "console.log(2)");
    rmSync(path.join(dir, "scripts", "a.mjs"));
    assert.deepEqual(verifyManifest(dir, m), { total: 2, missing: ["scripts/a.mjs"], changed: ["server.js"], ok: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("v190 OTA read-back parsing and comparison", () => {
  const ext = { "rt-1": "double", "rt-2": "single" };
  assert.deepEqual(parseRemoteAvailability({ data: { "rt-1": { "2026-08-01": 2, "2026-08-02": { availability: 1 } }, "rt-x": { "2026-08-01": 5 } } }, ext), { "double|2026-08-01": 2, "double|2026-08-02": 1 });
  assert.deepEqual(parseRemoteAvailability({ data: [{ attributes: { room_type_id: "rt-2", date: "2026-08-01", availability: 3 } }] }, ext), { "single|2026-08-01": 3 });
  assert.equal(parseRemoteAvailability({ errors: ["x"] }, ext), null, "unknown shape: no conclusion");
  const current = [{ room_type: "double", date: "2026-08-01", free: 2 }, { room_type: "double", date: "2026-08-02", free: 0 }, { room_type: "double", date: "2026-08-03", free: 1 }];
  const c = compareRemote(current, { "double|2026-08-01": 2, "double|2026-08-02": 1, "double|2026-08-03": 4 }, [{ date_from: "2026-08-03", date_to: "2026-08-03" }]);
  assert.deepEqual(c.mismatches, [{ roomType: "double", from: "2026-08-02", to: "2026-08-02", pms: 0, ota: 1 }]);
  assert.deepEqual(c.counts, { MATCHED: 1, MISMATCHED: 1, NOT_RETURNED: 0, NOT_CHECKED: 1 });
  assert.equal(c.responseComplete, true);
  assert.equal(c.fullyReconciled, false, "v192: a complete answer with a difference and a queued date is not full agreement");
  const all = compareRemote(current, { "double|2026-08-01": 2, "double|2026-08-02": 0, "double|2026-08-03": 1 }, []);
  assert.deepEqual([all.responseComplete, all.fullyReconciled], [true, true]);
  // v191: a recognisable but partial answer is never full agreement.
  const partial = compareRemote(current, { "double|2026-08-01": 2 }, []);
  assert.deepEqual(partial.counts, { MATCHED: 1, MISMATCHED: 0, NOT_RETURNED: 2, NOT_CHECKED: 0 });
  assert.deepEqual([partial.responseComplete, partial.fullyReconciled], [false, false]);
  assert.deepEqual(partial.notReturned.map((m) => `${m.from}..${m.to}`), ["2026-08-02..2026-08-02", "2026-08-03..2026-08-03"]);
  assert.equal(compareRemote(current, {}, []).fullyReconciled, false, "an empty answer checks nothing");
  assert.equal(compareRemote([], {}, []).fullyReconciled, false, "nothing compared is not agreement");
});

test("v190 send outcome: a timeout may have delivered (no automatic retry); a refusal did not", () => {
  assert.equal(sendOutcome(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" })), "uncertain");
  assert.equal(sendOutcome(Object.assign(new Error("Client network socket disconnected"), { code: "ESOCKET" })), "uncertain");
  assert.equal(sendOutcome(new Error("CANCELLED: Guest messages passed its time limit")), "uncertain");
  assert.equal(sendOutcome(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })), "uncertain");
  assert.equal(sendOutcome(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9"), { code: "ECONNECTION" })), "not_sent");
  assert.equal(sendOutcome(Object.assign(new Error("550 5.1.1 user unknown"), { responseCode: 550 })), "not_sent");
  assert.equal(sendOutcome(new Error("SMTP_NOT_CONFIGURED")), "not_sent");
  assert.equal(sendOutcome(new Error("WHATSAPP_HTTP_400")), "not_sent");
  assert.equal(sendOutcome(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })), "not_sent");
  assert.equal(sendOutcome(new Error("something odd happened")), "uncertain", "unknown → the safe answer");
  assert.equal(failedStatus(new Error("timeout"), "email"), "uncertain");
  assert.equal(failedStatus(new Error("timeout"), "push"), "failed", "push repeats safely (same tag)");
});

test("v190 rehearsal target: never the live database, never a foreign non-empty one", () => {
  assert.equal(targetDecision({ sameUrl: true, nonceSeen: false, tables: [], marker: false }).ok, false);
  assert.match(targetDecision({ sameUrl: false, nonceSeen: true, tables: [], marker: false }).reason!, /βάση παραγωγής/);
  assert.match(targetDecision({ sameUrl: false, nonceSeen: false, tables: ["bookings", "rooms"], marker: false }).reason!, /δεν είναι κενή \(bookings, rooms\)/);
  assert.equal(targetDecision({ sameUrl: false, nonceSeen: false, tables: [], marker: false }).ok, true, "empty");
  assert.equal(targetDecision({ sameUrl: false, nonceSeen: false, tables: [REHEARSAL_MARKER, "bookings"], marker: true }).ok, true, "ours from a previous run");
});

test("v191 push coverage: a queued range counts as sent only if every room type × date was pushed", () => {
  const mappings = [{ room_type: "double", external_room_type_id: "rt-1" }, { room_type: "single", external_room_type_id: "rt-2" }];
  const full = [{ room_type_id: "rt-1", date_from: "2026-08-01", date_to: "2026-08-03" }, { room_type_id: "rt-2", date_from: "2026-08-01", date_to: "2026-08-01" }, { room_type_id: "rt-2", date_from: "2026-08-02", date_to: "2026-08-03" }];
  assert.deepEqual(missingCoverage({ mappings, values: full, from: "2026-08-01", to: "2026-08-03" }), []);
  assert.deepEqual(missingCoverage({ mappings, values: full.slice(0, 2), from: "2026-08-01", to: "2026-08-03" }), [{ roomType: "single", date: "2026-08-02" }, { roomType: "single", date: "2026-08-03" }]);
});

test("v192 queue rows: SENT only for dates inside today..+500; OUT_OF_RANGE beyond, SKIPPED in the past, split across", () => {
  const today = "2026-07-15", end = addDays(today, 500);
  const p = planOutbox([
    { id: 1, date_from: "2026-08-01", date_to: "2026-08-03" },
    { id: 2, date_from: "2026-07-01", date_to: "2026-07-10" },
    { id: 3, date_from: addDays(today, 600), date_to: addDays(today, 602) },
    { id: 4, date_from: addDays(today, 499), date_to: addDays(today, 503) },
    { id: 5, date_from: "2026-07-10", date_to: "2026-07-16" },
  ], today);
  assert.deepEqual(p.send, [1, 4, 5]);
  assert.deepEqual(p.skipped, [2]);
  assert.deepEqual(p.outOfRange, [{ id: 3, retryOn: addDays(today, 100) }]);
  assert.deepEqual(p.split, [{ id: 4, keepTo: end, restFrom: addDays(today, 501), restTo: addDays(today, 503), retryOn: addDays(today, 1) }]);
  assert.deepEqual([p.from, p.to], [today, end]);
  // The v191 fault: a queue with ONLY far-future dates must send nothing and mark nothing sent.
  const far = planOutbox([{ id: 9, date_from: addDays(today, 700), date_to: addDays(today, 701) }], today);
  assert.deepEqual([far.send, far.from, far.to], [[], null, null]);
  assert.equal(far.outOfRange.length, 1);
  assert.deepEqual(planOutbox([{ id: 8, date_from: "2026-01-01", date_to: "2026-01-02" }], today).send, [], "past only: nothing to send");
});

test("v192 post-install check: a package whose providers were not certified is refused unless explicitly accepted", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "accept-"));
  try {
    mkdirSync(path.join(dir, "scripts"));
    writeFileSync(path.join(dir, "app.js"), "x");
    const files = fileManifest(dir);
    const evidence = (acceptance: unknown) => writeFileSync(path.join(dir, "RELEASE-EVIDENCE.json"), JSON.stringify({ version: "vT", contentHash: contentHash(files), files, qa: { verdict: "PASS", passed: 17, total: 17, at: "2026-11-23", commit: "x", acceptance } }));
    const run = (...flags: string[]) => spawnSync(process.execPath, ["scripts/post-install-check.mjs", dir, "vT", "--no-db", ...flags], { encoding: "utf8" });
    evidence({ status: "NOT_ACCEPTED", reasons: ["Stripe test: NOT RUN"] });
    const refused = run();
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /FAIL Αποδοχή έκδοσης.*ΔΕΝ ΕΓΙΝΕ ΑΠΟΔΕΚΤΗ.*Stripe test: NOT RUN/);
    const accepted = run("--accept-uncertified-providers");
    assert.equal(accepted.status, 0);
    assert.match(accepted.stdout, /WARN Αποδοχή έκδοσης.*ΡΗΤΗ ΑΠΟΔΟΧΗ ΤΟΥ ΧΕΙΡΙΣΤΗ/);
    evidence({ status: "ACCEPTED", reasons: [] });
    assert.match(run().stdout, /OK {3}Αποδοχή έκδοσης/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R11 LOW-3 (F): a money hold (unknown row) is «Σε έλεγχο» — neither recorded nor missing; only succeeded / paid count as recorded", async () => {
  const { db, pool } = await fresh();
  try {
    const t = Date.parse("2026-07-15T10:00:00Z"), sec = Math.floor(t / 1000);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-08-01','2026-08-03','confirmed',30000,20000,1)`, [o]);
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,1,'stripe','pi_hold','payment','unknown',20000,$2),($1,1,'stripe','pi_failed_row','payment','failed',5000,$2),($1,1,'stripe','pi_rec','payment','succeeded',10000,$2)`, [o, t - 3_600_000]);
    await db.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,actor_id,payment_method,receipt_reference,created_at) VALUES($1,1,'payment','Stripe',-10000,'system','stripe','pi_rec',$2)`, [o, t - 3_600_000]);
    const page = { data: [{ id: "pi_hold", status: "succeeded", amount_received: 20000, created: sec - 3600 }, { id: "pi_failed_row", status: "succeeded", amount_received: 5000, created: sec - 3600 }, { id: "pi_rec", status: "succeeded", amount_received: 10000, created: sec - 3600 }], has_more: false };
    const fetchImpl = (async () => new Response(JSON.stringify(page), { status: 200 })) as unknown as typeof fetch;
    const r = await stripeReconcile({ pool, owner: o, secretKey: "sk_test_x", fromMs: t - 86_400_000, toMs: t + 60_000, fetchImpl });
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.providerRef}:${i.level}`), ["under_review:pi_hold:warn", "stripe_not_recorded:pi_failed_row:fail"]);
    assert.match(r.issues[0].detail, /^Σε έλεγχο/);
    assert.deepEqual([r.totals.recorded, r.totals.underReview], [1, 1]);
    assert.equal(await saveReconciliation(pool, o, "stripe", { issues: r.issues.slice(0, 1), totals: r.totals }), "warn", "a hold alone is a warning, not a failure");
    // the folio reconciliation: the hold is reported «Σε έλεγχο», never as a provider payment missing from the folio
    const f = await reconcile({ pool, owner: o, fromMs: t - 86_400_000, toMs: t + 60_000 });
    assert.deepEqual(f.issues.map((i: { kind: string; level?: string }) => `${i.kind}:${i.level ?? "fail"}`), ["under_review:warn"]);
    assert.match(f.issues[0].detail, /Σε έλεγχο: πληρωμή stripe pi_hold/);
    assert.equal(f.totals.providerCents, 10000);
  } finally { await db.close(); }
});

test("R12 LOW-2 / MED-1: Stripe reconciliation — `reviewed` is resolved, amounts compared net of refunds, an `authorized` row of a succeeded PaymentIntent is a capture never recorded", async () => {
  const { db, pool } = await fresh();
  try {
    const t = Date.parse("2026-07-15T10:00:00Z"), sec = Math.floor(t / 1000);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-08-01','2026-08-03','confirmed',30000,20000,1)`, [o]);
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES
      ($1,1,'stripe','pi_rev','payment','reviewed',20000,$2),($1,1,'stripe','pi_rev_kept','payment','reviewed',20000,$2),
      ($1,1,'stripe','pi_part','payment','succeeded',15000,$2),($1,1,'stripe','pi_part_bad','payment','succeeded',20000,$2),($1,1,'stripe','pi_auth','payment','authorized',20000,$2)`, [o, t - 3_600_000]);
    const pi = (id: string, refunded: number) => ({ id, status: "succeeded", amount_received: 20000, created: sec - 3600, latest_charge: { amount_refunded: refunded, refunded: refunded >= 20000 } });
    const page = { data: [pi("pi_rev", 20000), pi("pi_rev_kept", 0), pi("pi_part", 5000), pi("pi_part_bad", 5000), pi("pi_auth", 0)], has_more: false };
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => { urls.push(url); return new Response(JSON.stringify(page), { status: 200 }); }) as unknown as typeof fetch;
    const r = await stripeReconcile({ pool, owner: o, secretKey: "sk_test_x", fromMs: t - 86_400_000, toMs: t + 60_000, fetchImpl });
    assert.match(decodeURIComponent(urls[0]), /expand\[\]=data\.latest_charge/);
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.providerRef}:${i.level}`), ["amount_differs:pi_rev_kept:fail", "amount_differs:pi_part_bad:fail", "stripe_not_recorded:pi_auth:fail"]);
    assert.ok(!r.issues.some((i) => i.providerRef === "pi_rev"), "reviewed + fully refunded: resolved, not «not recorded»");
    assert.ok(!r.issues.some((i) => i.providerRef === "pi_part"), "recorded at the amount kept: matches");
    assert.match(r.issues.find((i) => i.providerRef === "pi_auth")!.detail, /δεσμευμένη/);
    assert.equal(r.issues.find((i) => i.providerRef === "pi_part_bad")!.amountCents, -5000);
    assert.equal(r.totals.recorded, 4);
  } finally { await db.close(); }
});

test("R13 NIT: an `authorized` row of a captured PaymentIntent is reported at the net kept; a `capturing` one is «Σε έλεγχο»", async () => {
  const { db, pool } = await fresh();
  try {
    const t = Date.parse("2026-07-15T10:00:00Z"), sec = Math.floor(t / 1000);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-08-01','2026-08-03','confirmed',30000,20000,1)`, [o]);
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES ($1,1,'stripe','pi_auth13','payment','authorized',20000,$2),($1,1,'stripe','pi_cap13','payment','capturing',20000,$2)`, [o, t - 3_600_000]);
    const pi = (id: string, refunded: number) => ({ id, status: "succeeded", amount_received: 20000, created: sec - 3600, latest_charge: { amount_refunded: refunded, refunded: refunded >= 20000 } });
    const page = { data: [pi("pi_auth13", 5000), pi("pi_cap13", 0)], has_more: false };
    const fetchImpl = (async () => new Response(JSON.stringify(page), { status: 200 })) as unknown as typeof fetch;
    const r = await stripeReconcile({ pool, owner: o, secretKey: "sk_test_x", fromMs: t - 86_400_000, toMs: t + 60_000, fetchImpl });
    const auth = r.issues.find((i) => i.providerRef === "pi_auth13")!;
    assert.deepEqual([auth.kind, auth.level, auth.amountCents], ["stripe_not_recorded", "fail", 15000], "the net kept (20000 − 5000 refunded)");
    const cap = r.issues.find((i) => i.providerRef === "pi_cap13")!;
    assert.deepEqual([cap.kind, cap.level], ["under_review", "warn"]);
    assert.equal(r.totals.underReview, 1);
  } finally { await db.close(); }
});

test("R14 MED-3: a PMS payment recorded in the window for a PaymentIntent created before it (a hold captured 5 days later) is read on its own — no false «not in Stripe»; unreadable or not succeeded → still reported", async () => {
  const { db, pool } = await fresh();
  try {
    const t = Date.parse("2026-07-15T10:00:00Z"), sec = Math.floor(t / 1000);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-08-01','2026-08-03','confirmed',30000,0,1)`, [o]);
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES ($1,1,'stripe','pi_hold5d','payment','succeeded',20000,$2),($1,1,'stripe','pi_gone14','payment','succeeded',7000,$2),($1,1,'stripe','pi_unread14','payment','succeeded',5000,$2)`, [o, t - 3_600_000]);
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      if (url.includes("/payment_intents/pi_hold5d")) return new Response(JSON.stringify({ id: "pi_hold5d", status: "succeeded", amount_received: 20000, created: sec - 5 * 86_400 }), { status: 200 });
      if (url.includes("/payment_intents/pi_gone14")) return new Response(JSON.stringify({ id: "pi_gone14", status: "canceled", created: sec - 5 * 86_400 }), { status: 200 });
      if (url.includes("/payment_intents/pi_unread14")) return new Response("{}", { status: 500 });
      return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await stripeReconcile({ pool, owner: o, secretKey: "sk_test_x", fromMs: t - 86_400_000, toMs: t + 60_000, fetchImpl });
    // (R15 LOW-4: a read Stripe did not answer is «not checked», never «not in Stripe»)
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.providerRef}`).sort(), ["not_checked:pi_unread14", "pms_not_in_stripe:pi_gone14"]);
    assert.ok(urls.some((u) => u.endsWith("/payment_intents/pi_hold5d")), "read on its own");
  } finally { await db.close(); }
});

test("R15 LOW-4: PMS-only payments are read at most 5 at a time with a pause; 429 / errors are «not checked» (info, run not a warning), 404 is «not in Stripe»", async () => {
  const { db, pool } = await fresh();
  try {
    const t = Date.parse("2026-07-15T10:00:00Z"), sec = Math.floor(t / 1000);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-08-01','2026-08-03','confirmed',30000,0,1)`, [o]);
    for (let i = 0; i < 12; i++) await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES ($1,1,'stripe',$2,'payment','succeeded',1000,$3)`, [o, `pi_r15_${String(i).padStart(2, "0")}`, t - 3_600_000]);
    let inFlight = 0, most = 0;
    const fetchImpl = (async (url: string) => {
      const m = url.match(/payment_intents\/(pi_r15_\d+)/);
      if (!m) return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 });
      inFlight++; most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      const n = Number(m[1].slice(-2));
      if (n === 0) return new Response(JSON.stringify({ error: { type: "invalid_request_error", code: "rate_limit" } }), { status: 429 });
      if (n === 1) return new Response(JSON.stringify({ error: { code: "resource_missing" } }), { status: 404 });
      if (n === 2) throw Error("socket hang up");
      return new Response(JSON.stringify({ id: m[1], status: "succeeded", amount_received: 1000, created: sec - 5 * 86_400 }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await stripeReconcile({ pool, owner: o, secretKey: "sk_test_x", fromMs: t - 86_400_000, toMs: t + 60_000, fetchImpl });
    assert.ok(most <= 5 && most >= 2, `concurrency ${most}`);
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.level}:${i.providerRef}`).sort(), ["not_checked:info:pi_r15_00", "not_checked:info:pi_r15_02", "pms_not_in_stripe:warn:pi_r15_01"]);
    assert.equal(await saveReconciliation(pool, o, "stripe", { issues: r.issues.filter((i) => i.level === "info"), totals: r.totals }), "ok", "«not checked» alone is not a warning");
  } finally { await db.close(); }
});

test("R19B MED-2: a card hold made on day 0 and captured on day 4 is compared at the time the money was recorded — no false totals_differ; a capture with no folio line still fails", async () => {
  const { db, pool } = await fresh();
  try {
    const day = 86_400_000, d0 = Date.parse("2026-07-10T10:00:00Z"), d4 = d0 + 4 * day;
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-08-01','2026-08-03','confirmed',30000,0,1)`, [o]);
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at,capture_sent_at) VALUES($1,1,'stripe','pi_late','payment','succeeded',20000,$2,$3)`, [o, d0, d4]);
    await db.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,actor_id,payment_method,receipt_reference,created_at) VALUES($1,1,'payment','Stripe capture',-20000,'system','stripe','pi_late',$2)`, [o, d4 + 1000]);
    const around4 = await reconcile({ pool, owner: o, fromMs: d4 - day, toMs: d4 + day });
    assert.deepEqual(around4.issues, [], JSON.stringify(around4.issues));
    assert.deepEqual([around4.totals.providerCents, around4.totals.folioOnlineCents], [20000, 20000]);
    // the hold's own day: nothing recorded yet on either side
    const around0 = await reconcile({ pool, owner: o, fromMs: d0 - day, toMs: d0 + day });
    assert.deepEqual([around0.issues.length, around0.totals.providerCents, around0.totals.folioOnlineCents], [0, 0, 0]);
    // a genuine difference: another hold captured on day 4 whose folio line was never written
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at,capture_sent_at) VALUES($1,1,'stripe','pi_late_lost','payment','succeeded',7000,$2,$3)`, [o, d0, d4]);
    const lost = await reconcile({ pool, owner: o, fromMs: d4 - day, toMs: d4 + day });
    assert.deepEqual(lost.issues.map((i: { kind: string }) => i.kind), ["provider_without_folio"]);
    assert.match(lost.issues[0].detail, /pi_late_lost/);
    assert.deepEqual([lost.totals.providerCents, lost.totals.folioOnlineCents], [27000, 20000]);
  } finally { await db.close(); }
});

test("R19B LOW-3: a succeeded PaymentIntent of a PMS card charge / automatic collection whose row is still pending / unknown under its operation (metadata.pms_operation) is «Σε έλεγχο», not stripe_not_recorded", async () => {
  const { db, pool } = await fresh();
  try {
    const t = Date.parse("2026-07-15T10:00:00Z"), sec = Math.floor(t / 1000);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-08-01','2026-08-03','confirmed',30000,20000,1)`, [o]);
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,1,'stripe','pmsop_19b','payment','unknown',20000,$2),($1,1,'stripe','autoop_19b','payment','pending',5000,$2),($1,1,'stripe','pmsop_19b_failed','payment','failed',3000,$2)`, [o, t - 3_600_000]);
    const pi = (id: string, amount: number, op: string) => ({ id, status: "succeeded", amount_received: amount, created: sec - 3600, metadata: { pms_operation: op } });
    const page = { data: [pi("pi_op1", 20000, "pmsop_19b"), pi("pi_op2", 5000, "autoop_19b"), pi("pi_op3", 3000, "pmsop_19b_failed")], has_more: false };
    const fetchImpl = (async () => new Response(JSON.stringify(page), { status: 200 })) as unknown as typeof fetch;
    const r = await stripeReconcile({ pool, owner: o, secretKey: "sk_test_x", fromMs: t - 86_400_000, toMs: t + 60_000, fetchImpl });
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.providerRef}:${i.level}`), ["under_review:pi_op1:warn", "under_review:pi_op2:warn", "stripe_not_recorded:pi_op3:fail"]);
    assert.match(r.issues[0].detail, /^Σε έλεγχο/);
    assert.equal(r.issues[0].reference, "CR-1");
    assert.equal(r.totals.underReview, 2);
  } finally { await db.close(); }
});

test("R20B MED-3: an operation row (pmsop_ / autoop_) resolved as «Δεν έγινε χρέωση» (`reviewed`) whose PaymentIntent is still succeeded goes through the reviewed branch — refunded: resolved; money kept: a failure since R21B (a warning only with a dispute), never stripe_not_recorded", async () => {
  const { db, pool } = await fresh();
  try {
    const t = Date.parse("2026-07-15T10:00:00Z"), sec = Math.floor(t / 1000);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-08-01','2026-08-03','confirmed',30000,20000,1)`, [o]);
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,1,'stripe','pmsop_20b','payment','reviewed',20000,$2),($1,1,'stripe','autoop_20b','payment','reviewed',5000,$2)`, [o, t - 3_600_000]);
    const pi = (id: string, amount: number, refunded: number, op: string) => ({ id, status: "succeeded", amount_received: amount, created: sec - 3600, metadata: { pms_operation: op }, latest_charge: { amount_refunded: refunded } });
    const page = { data: [pi("pi_op20_refunded", 20000, 20000, "pmsop_20b"), pi("pi_op20_kept", 5000, 0, "autoop_20b")], has_more: false };
    const fetchImpl = (async () => new Response(JSON.stringify(page), { status: 200 })) as unknown as typeof fetch;
    const r = await stripeReconcile({ pool, owner: o, secretKey: "sk_test_x", fromMs: t - 86_400_000, toMs: t + 60_000, fetchImpl });
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.providerRef}:${i.level}`), ["amount_differs:pi_op20_kept:fail"]);
    assert.equal(r.issues[0].reference, "CR-1");
    assert.match(r.issues[0].detail, /Δεν έγινε χρέωση/);
    assert.deepEqual([r.totals.recorded, r.totals.underReview], [2, 0]);
  } finally { await db.close(); }
});

test("R20B MED-4: the folio reconciliation reads a provider payment's recorded time only within a bounded look-back, on its own stay's folios (the session's rooms included, `#k` refs)", async () => {
  const { db, pool } = await fresh();
  try {
    const day = 86_400_000, d0 = Date.parse("2026-07-10T10:00:00Z"), d4 = d0 + 4 * day;
    const src = readFileSync("scripts/reconcile-core.mjs", "utf8");
    assert.match(src, /RECORDED_AT_LOOKBACK_MS\s*=\s*35\s*\*\s*86_400_000/);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at,booking_session_id) VALUES
      (1,$1,'CR-1','Anna','2026-08-01','2026-08-03','cancelled',30000,0,1,7),(2,$1,'CR-2','Anna','2026-08-01','2026-08-03','confirmed',30000,0,1,7),(3,$1,'CR-3','Bob','2026-08-01','2026-08-03','confirmed',30000,0,1,NULL),(4,$1,'CR-4','Eve','2026-08-01','2026-08-03','confirmed',30000,0,1,NULL)`, [o]);
    // multi-room: the hold sits on the session's first room (cancelled), the capture went to the other room as `<pi>#2`
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,1,'stripe','pi_mr20','payment','succeeded',20000,$2)`, [o, d0]);
    await db.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,actor_id,payment_method,receipt_reference,created_at) VALUES($1,2,'payment','Stripe capture',-20000,'system','stripe','pi_mr20#2',$2)`, [o, d4]);
    const mr = await reconcile({ pool, owner: o, fromMs: d4 - day, toMs: d4 + day });
    assert.deepEqual(mr.issues, [], JSON.stringify(mr.issues));
    assert.deepEqual([mr.totals.providerCents, mr.totals.folioOnlineCents], [20000, 20000]);
    // a line with the same reference on another stay's folio is not this payment's recording
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,3,'stripe','pi_other20','payment','succeeded',5000,$2)`, [o, d0]);
    await db.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,actor_id,payment_method,receipt_reference,created_at) VALUES($1,4,'payment','Typed',-1,'staff','cash','pi_other20',$2)`, [o, d4]);
    const other = await reconcile({ pool, owner: o, fromMs: d4 - day, toMs: d4 + day });
    assert.equal(other.totals.providerCents, 20000, "pi_other20 is dated by its own row (day 0), not by another stay's line");
    // a payment made long before the look-back (+ window) whose folio line is not in the window is not read
    // (R21B: one whose folio line falls in the window is — see the test below)
    const old = d4 - 40 * day;
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,4,'stripe','pi_old20','payment','succeeded',9000,$2)`, [o, old]);
    await db.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,actor_id,payment_method,receipt_reference,created_at) VALUES($1,4,'payment','Stripe',-9000,'system','stripe','pi_old20',$2)`, [o, old]);
    const bounded = await reconcile({ pool, owner: o, fromMs: d4 - day, toMs: d4 + day });
    assert.equal(bounded.totals.providerCents, 20000, "pi_old20 is outside the look-back");
  } finally { await db.close(); }
});

test("R20B MED-4: a failed folio reconciliation is saved as a failed run and the Stripe reconciliation still runs", async () => {
  const worker = readFileSync("scripts/run-message-automations.mjs", "utf8");
  const start = worker.indexOf("async function runReconciliations(){");
  const end = worker.indexOf("return out}", start) + "return out}".length;
  assert.ok(start > 0 && end > start);
  const saved: Array<[string, Record<string, unknown>]> = [];
  let stripeRan = false;
  const deps = {
    athens: () => ({ hour: 4, minute: 12 }),
    moneyReconcileGate: () => ({ folio: true, stripe: true, due: true }),
    otaReconcile: async () => ({ active: false, mismatches: [] }),
    queueOtaResync: async () => undefined,
    pool: { query: async () => ({ rows: [{ at: null }] }) }, owner: o,
    saveReconciliation: async (_p: unknown, _o: unknown, kind: string, run: Record<string, unknown>) => { saved.push([kind, run]); return run.error ? "error" : "ok"; },
    reconcile: async () => { throw Error("statement timeout"); },
    credentials: async () => ({ disabled: false, secrets: { secretKey: "sk_test_x" } }),
    stripeKeyAllowed: () => true,
    testEnvironmentAt: async () => true,
    stripeReconcile: async () => { stripeRan = true; return { issues: [], totals: {} }; },
    process: { env: {} },
  };
  const make = new Function(...Object.keys(deps), `${worker.slice(start, end)}; return runReconciliations;`);
  const run = make(...Object.values(deps));
  await assert.rejects(run(), /statement timeout/, "the cron step still reports the failure");
  assert.ok(stripeRan, "the Stripe reconciliation ran after the folio one failed");
  assert.deepEqual(saved.map(([k, r]) => `${k}:${r.error ?? ""}`), ["folio:statement timeout", "stripe:"]);
});

test("R21B HIGH-1: the daily money reconciliation is due once per Athens day after 04:00 — a missed minute or a restart still runs it, never twice", () => {
  // 2026-07-15: Athens = UTC+3 → 04:00 Athens = 01:00Z
  const at = (iso: string) => Date.parse(iso);
  assert.equal(moneyReconcileDue(at("2026-07-15T00:30:00Z"), null), false, "03:30 Athens: before 04:00");
  assert.equal(moneyReconcileDue(at("2026-07-15T00:59:00Z"), at("2026-07-14T01:03:00Z")), false, "03:59 Athens, ran yesterday: not yet");
  assert.equal(moneyReconcileDue(at("2026-07-15T01:03:00Z"), null), true, "04:03 Athens, never ran");
  assert.equal(moneyReconcileDue(at("2026-07-15T01:03:00Z"), at("2026-07-14T01:03:00Z")), true, "04:03 Athens, ran yesterday");
  assert.equal(moneyReconcileDue(at("2026-07-15T09:13:00Z"), at("2026-07-14T23:00:00Z")), true, "a restart at 12:13 Athens: last run was 02:00 today (before 04:00) → runs");
  assert.equal(moneyReconcileDue(at("2026-07-15T01:13:00Z"), at("2026-07-15T01:03:30Z")), false, "already ran today after 04:00");
  assert.equal(moneyReconcileDue(at("2026-07-15T20:53:00Z"), at("2026-07-15T01:03:30Z")), false, "23:53 Athens: still the same day");
  assert.equal(moneyReconcileDue(at("2026-07-16T01:03:00Z"), at("2026-07-15T01:03:30Z")), true, "next day after 04:00");
  // winter time (UTC+2): 04:00 Athens = 02:00Z
  assert.equal(moneyReconcileDue(at("2026-12-14T01:59:00Z"), null), false);
  assert.equal(moneyReconcileDue(at("2026-12-14T02:03:00Z"), null), true);
  assert.equal(moneyReconcileDue(at("2026-12-14T02:03:00Z"), String(at("2026-12-14T02:01:00Z"))), false, "ran_at read as a string (BIGINT)");
});

test("R21B HIGH-1: the cron gates the money checks on moneyReconcileDue and the last saved folio run (never on an exact minute); RECONCILE_NOW=1 kept", () => {
  const worker = readFileSync("scripts/run-message-automations.mjs", "utf8");
  const start = worker.indexOf("async function runReconciliations(){");
  const body = worker.slice(start, worker.indexOf("return out}", start));
  // (R21C: the last successful run and the last attempt — an ERROR run is retried hourly that day)
  // (R22B: each part from its own runs — GROUP BY kind — through moneyReconcileGate)
  assert.match(body, /const gate=process\.env\.RECONCILE_NOW==="1"\?\{folio:true,stripe:Boolean\(key\)\}:moneyReconcileGate\(Date\.now\(\),runs,Boolean\(key\)\)/);
  assert.doesNotMatch(body, /t\.minute===12/);
  assert.match(worker, /import \{moneyReconcileGate,runReliabilityAlerts\} from "\.\/reliability-core\.mjs";/);
});

test("R21B HIGH-1: runReconciliations runs the money checks when due, skips them when a folio run was saved today after 04:00", async () => {
  const worker = readFileSync("scripts/run-message-automations.mjs", "utf8");
  const start = worker.indexOf("async function runReconciliations(){");
  const end = worker.indexOf("return out}", start) + "return out}".length;
  const make = (lastAt: number | null, env: Record<string, string> = {}) => {
    const kinds: string[] = [];
    const deps = {
      athens: () => ({ hour: 10, minute: 33 }), moneyReconcileGate,
      otaReconcile: async () => ({ active: false, mismatches: [] }), queueOtaResync: async () => undefined,
      pool: { query: async (sql: string) => { assert.match(sql, /reconciliation_runs/); return { rows: [{ kind: "folio", ok_at: lastAt == null ? null : String(lastAt), at: lastAt == null ? null : String(lastAt) }] }; } }, owner: o,
      saveReconciliation: async (_p: unknown, _o: unknown, kind: string) => { kinds.push(kind); },
      reconcile: async () => ({ issues: [], totals: {} }),
      credentials: async () => null, stripeKeyAllowed: () => true, testEnvironmentAt: async () => true, stripeReconcile: async () => ({ issues: [], totals: {} }),
      process: { env },
    };
    const run = new Function(...Object.keys(deps), `${worker.slice(start, end)}; return runReconciliations;`)(...Object.values(deps));
    return { run, kinds };
  };
  const RealDate = Date;
  const now = Date.parse("2026-07-15T07:33:00Z"); // 10:33 Athens
  (globalThis as { Date: DateConstructor }).Date = class extends RealDate { constructor(...a: []) { super(...(a.length ? a : [now] as unknown as [])); } static now() { return now; } } as DateConstructor;
  try {
    const never = make(null); await never.run(); assert.deepEqual(never.kinds, ["folio"], "never ran → runs at 10:33 (the 04:12 minute was missed)");
    const today = make(Date.parse("2026-07-15T01:03:00Z")); await today.run(); assert.deepEqual(today.kinds, [], "already ran today");
    const forced = make(Date.parse("2026-07-15T01:03:00Z"), { RECONCILE_NOW: "1" }); await forced.run(); assert.deepEqual(forced.kinds, ["folio"], "RECONCILE_NOW=1");
  } finally { (globalThis as { Date: DateConstructor }).Date = RealDate; }
});

test("R21B MED-3: a `reviewed` row («Δεν έγινε χρέωση») whose PaymentIntent succeeded with money kept and no dispute is a FAIL (double-charge risk); with a dispute it stays a warning", async () => {
  const { db, pool } = await fresh();
  try {
    const t = Date.parse("2026-07-15T10:00:00Z"), sec = Math.floor(t / 1000);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-08-01','2026-08-03','confirmed',30000,20000,1)`, [o]);
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,1,'stripe','pmsop_21b','payment','reviewed',5000,$2),($1,1,'stripe','autoop_21b','payment','reviewed',5000,$2),($1,1,'stripe','pmsop_21b_ref','payment','reviewed',5000,$2)`, [o, t - 3_600_000]);
    const pi = (id: string, op: string, charge: Record<string, unknown>) => ({ id, status: "succeeded", amount_received: 5000, created: sec - 3600, metadata: { pms_operation: op }, latest_charge: { amount_refunded: 0, ...charge } });
    const page = { data: [pi("pi_21b_kept", "pmsop_21b", {}), pi("pi_21b_disputed", "autoop_21b", { disputed: true }), pi("pi_21b_refunded", "pmsop_21b_ref", { amount_refunded: 5000, refunded: true })], has_more: false };
    const fetchImpl = (async () => new Response(JSON.stringify(page), { status: 200 })) as unknown as typeof fetch;
    const r = await stripeReconcile({ pool, owner: o, secretKey: "sk_test_x", fromMs: t - 86_400_000, toMs: t + 60_000, fetchImpl });
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.providerRef}:${i.level}`), ["amount_differs:pi_21b_kept:fail", "amount_differs:pi_21b_disputed:warn"]);
    assert.match(r.issues[0].detail, /χρεώθηκε στο Stripe αλλά έκλεισε στο PMS χωρίς πληρωμή \(«Δεν έγινε χρέωση» \/ «Κλείσιμο ελέγχου»\) — κίνδυνος διπλής χρέωσης, ελέγξτε/);
    assert.match(r.issues[1].detail, /αμφισβήτηση/);
    // the run is a failure
    const saved: unknown[][] = [];
    await saveReconciliation({ query: async (_s: string, p: unknown[] = []) => { saved.push(p); return { rows: [] }; } }, o, "stripe", { issues: r.issues });
    assert.equal(saved[0][5], "fail");
  } finally { await db.close(); }
});

test("R21B MED-4: an unknown row created 60 days ago, resolved today with a folio line today, is counted on both sides — no totals_differ", async () => {
  const { db, pool } = await fresh();
  try {
    const day = 86_400_000, now = Date.parse("2026-07-15T10:00:00Z"), made = now - 60 * day;
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-05-10','2026-05-13','checked_out',30000,0,1)`, [o]);
    // a card charge whose answer was unknown 60 days ago; staff resolve it today as «Η χρέωση έγινε»: succeeded + a folio line now
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,1,'stripe','pi_late60','payment','succeeded',12000,$2)`, [o, made]);
    await db.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,actor_id,payment_method,receipt_reference,created_at) VALUES($1,1,'payment','Stripe',-12000,'7','stripe','pi_late60',$2)`, [o, now - 3_600_000]);
    const r = await reconcile({ pool, owner: o, fromMs: now - 3 * day, toMs: now });
    assert.deepEqual(r.issues, [], JSON.stringify(r.issues));
    assert.deepEqual([r.totals.providerCents, r.totals.folioOnlineCents], [12000, 12000]);
    // the cheap bound reads the window's folio lines (idx_folio_owner_created), not every old payment row
    assert.match(readFileSync("scripts/reconcile-core.mjs", "utf8"), /t\.created_at>=\$2::bigint-\$\{RECORDED_AT_LOOKBACK_MS\} OR t\.provider_reference IN \(SELECT split_part\(w\.receipt_reference,'#',1\) FROM folio_entries w WHERE w\.owner_id=\$1 AND w\.created_at>=\$2 AND w\.created_at<\$3 AND w\.entry_type='payment'/);
  } finally { await db.close(); }
});

// ───────────── review 21C ─────────────

test("R21C-1: a saved ERROR folio run does not count as done — retried at most once an hour that day; a successful run ends the day", () => {
  // 2026-07-15: Athens = UTC+3. Error at 04:13 Athens (01:13Z).
  const at = (iso: string) => Date.parse(iso), err = at("2026-07-15T01:13:00Z");
  assert.equal(moneyReconcileDue(at("2026-07-15T01:23:00Z"), null, err), false, "04:23: an attempt 10′ ago — not yet");
  assert.equal(moneyReconcileDue(at("2026-07-15T02:12:59Z"), null, err), false, "05:12:59: still under an hour");
  assert.equal(moneyReconcileDue(at("2026-07-15T02:13:00Z"), null, err), true, "05:13: retried an hour after the error");
  assert.equal(moneyReconcileDue(at("2026-07-15T02:23:00Z"), at("2026-07-14T01:03:00Z"), String(err)), true, "last success yesterday, error today 70′ ago (string BIGINT)");
  // a second error at 05:13 → next retry from 06:13
  assert.equal(moneyReconcileDue(at("2026-07-15T03:03:00Z"), null, at("2026-07-15T02:13:00Z")), false);
  assert.equal(moneyReconcileDue(at("2026-07-15T03:13:00Z"), null, at("2026-07-15T02:13:00Z")), true);
  // a successful run (after an earlier error) → nothing more that day, however long after
  const ok = at("2026-07-15T02:13:30Z");
  assert.equal(moneyReconcileDue(at("2026-07-15T03:23:00Z"), ok, ok), false, "succeeded at 05:13 → done for the day");
  assert.equal(moneyReconcileDue(at("2026-07-15T20:53:00Z"), ok, ok), false, "23:53 still done");
  assert.equal(moneyReconcileDue(at("2026-07-16T01:03:00Z"), ok, ok), true, "next day");
  // an error before 04:00 (RECONCILE_NOW at 03:50) never delays the 04:00 run; an error yesterday neither
  assert.equal(moneyReconcileDue(at("2026-07-15T01:03:00Z"), null, at("2026-07-15T00:50:00Z")), true);
  assert.equal(moneyReconcileDue(at("2026-07-15T01:03:00Z"), null, at("2026-07-14T23:00:00Z")), true);
});

test("R21C-1: the cron reads the last successful folio run and the last attempt from reconciliation_runs; an error at 04:13 → not at 04:23, again at 05:13", async () => {
  const worker = readFileSync("scripts/run-message-automations.mjs", "utf8");
  const start = worker.indexOf("async function runReconciliations(){");
  const end = worker.indexOf("return out}", start) + "return out}".length;
  const body = worker.slice(start, end);
  assert.match(body, /max\(ran_at\) FILTER \(WHERE status<>'error'\) AS ok_at,max\(ran_at\) AS at FROM reconciliation_runs WHERE owner_id=\$1 AND kind IN \('folio','stripe'\) GROUP BY kind/);
  assert.match(body, /moneyReconcileGate\(Date\.now\(\),runs,Boolean\(key\)\)/);
  const RealDate = Date;
  const runAt = async (nowIso: string, row: { ok_at: string | null; at: string | null }) => {
    const now = Date.parse(nowIso), kinds: string[] = [];
    const deps = {
      moneyReconcileGate,
      otaReconcile: async () => ({ active: false, mismatches: [] }), queueOtaResync: async () => undefined,
      pool: { query: async (sql: string) => { assert.match(sql, /reconciliation_runs/); return { rows: [{ kind: "folio", ...row }] }; } }, owner: o,
      saveReconciliation: async (_p: unknown, _o: unknown, kind: string) => { kinds.push(kind); },
      reconcile: async () => ({ issues: [], totals: {} }),
      credentials: async () => null, stripeKeyAllowed: () => true, testEnvironmentAt: async () => true, stripeReconcile: async () => ({ issues: [], totals: {} }),
      process: { env: {} },
    };
    (globalThis as { Date: DateConstructor }).Date = class extends RealDate { constructor(...a: []) { super(...(a.length ? a : [now] as unknown as [])); } static now() { return now; } } as DateConstructor;
    try { await new Function(...Object.keys(deps), `${body}; return runReconciliations;`)(...Object.values(deps))(); } finally { (globalThis as { Date: DateConstructor }).Date = RealDate; }
    return kinds;
  };
  const err = String(Date.parse("2026-07-15T01:13:00Z")); // ERROR run saved at 04:13 Athens
  assert.deepEqual(await runAt("2026-07-15T01:23:00Z", { ok_at: null, at: err }), [], "04:23: not retried 10′ after the error");
  assert.deepEqual(await runAt("2026-07-15T02:13:00Z", { ok_at: null, at: err }), ["folio"], "05:13: retried the same day");
  const ok = String(Date.parse("2026-07-15T02:13:30Z"));
  assert.deepEqual(await runAt("2026-07-15T03:23:00Z", { ok_at: ok, at: ok }), [], "a successful run → no more runs that day");
  assert.deepEqual(await runAt("2026-07-15T20:53:00Z", { ok_at: ok, at: ok }), []);
});

test("R21C-3: a `reviewed` PaymentIntent row (pi_ — «Δεν έγινε χρέωση» on an unknown charge, or «Κλείσιμο ελέγχου» on a card hold) with money kept is the same FAIL; the wording names both PMS actions and the pi_ once", async () => {
  const { db, pool } = await fresh();
  try {
    const t = Date.parse("2026-07-15T10:00:00Z"), sec = Math.floor(t / 1000);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-08-01','2026-08-03','confirmed',30000,20000,1)`, [o]);
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,1,'stripe','pi_21c_kept','payment','reviewed',5000,$2),($1,1,'stripe','pmsop_21c','payment','reviewed',5000,$2),($1,99,'stripe','pi_21c_nobooking','payment','reviewed',5000,$2)`, [o, t - 3_600_000]);
    const pi = (id: string, meta: Record<string, string> = {}) => ({ id, status: "succeeded", amount_received: 5000, created: sec - 3600, metadata: meta, latest_charge: { amount_refunded: 0 } });
    const page = { data: [pi("pi_21c_kept"), pi("pi_21c_op", { pms_operation: "pmsop_21c" }), pi("pi_21c_nobooking")], has_more: false };
    const fetchImpl = (async () => new Response(JSON.stringify(page), { status: 200 })) as unknown as typeof fetch;
    const r = await stripeReconcile({ pool, owner: o, secretKey: "sk_test_x", fromMs: t - 86_400_000, toMs: t + 60_000, fetchImpl });
    assert.deepEqual(r.issues.map((i) => `${i.kind}:${i.providerRef}:${i.level}`), ["amount_differs:pi_21c_kept:fail", "amount_differs:pi_21c_op:fail", "amount_differs:pi_21c_nobooking:fail"]);
    for (const i of r.issues) assert.match(i.detail, /χρεώθηκε στο Stripe αλλά έκλεισε στο PMS χωρίς πληρωμή \(«Δεν έγινε χρέωση» \/ «Κλείσιμο ελέγχου»\) — κίνδυνος διπλής χρέωσης, ελέγξτε \(το Stripe κρατά €50\.00/, i.detail);
    assert.equal(r.issues[0].detail, "CR-1: χρεώθηκε στο Stripe αλλά έκλεισε στο PMS χωρίς πληρωμή («Δεν έγινε χρέωση» / «Κλείσιμο ελέγχου») — κίνδυνος διπλής χρέωσης, ελέγξτε (το Stripe κρατά €50.00 · pi_21c_kept).");
    assert.equal((r.issues[2].detail.match(/pi_21c_nobooking/g) ?? []).length, 1, `the pi_ named once without a booking reference: ${r.issues[2].detail}`);
  } finally { await db.close(); }
});

// ───────────── review 22B ─────────────

test("R22B LOW-2: the money gate reads each part's own runs — folio OK + Stripe ERROR today retries Stripe hourly; a hotel without Stripe never loops on Stripe", () => {
  const at = (iso: string) => Date.parse(iso);
  const ok = String(at("2026-07-15T01:03:00Z")), err = String(at("2026-07-15T01:03:30Z")); // 04:03 Athens
  const runs = { folio: { ok_at: ok, at: ok }, stripe: { ok_at: null, at: err } };
  assert.deepEqual(moneyReconcileGate(at("2026-07-15T01:33:00Z"), runs, true), { folio: false, stripe: false, due: false }, "04:33: Stripe error 30′ ago — not yet");
  assert.deepEqual(moneyReconcileGate(at("2026-07-15T02:13:00Z"), runs, true), { folio: false, stripe: true, due: true }, "05:13: Stripe retried, folio not run again");
  assert.deepEqual(moneyReconcileGate(at("2026-07-15T02:13:00Z"), runs, false), { folio: false, stripe: false, due: false }, "Stripe not usable: never due for Stripe");
  assert.deepEqual(moneyReconcileGate(at("2026-07-15T02:13:00Z"), { folio: { ok_at: ok, at: ok } }, false), { folio: false, stripe: false, due: false }, "no Stripe run ever, no Stripe: no loop");
  assert.deepEqual(moneyReconcileGate(at("2026-07-15T02:13:00Z"), { folio: { ok_at: ok, at: ok } }, true), { folio: false, stripe: true, due: true }, "Stripe usable, never ran: due");
  assert.deepEqual(moneyReconcileGate(at("2026-07-15T02:13:00Z"), {}, false), { folio: true, stripe: false, due: true });
  assert.deepEqual(moneyReconcileGate(at("2026-07-15T00:13:00Z"), {}, true), { folio: false, stripe: false, due: false }, "before 04:00");
});

test("R22B LOW-2: the cron works out whether Stripe is usable before the gate, reads the runs GROUP BY kind and runs only the due part(s)", async () => {
  const worker = readFileSync("scripts/run-message-automations.mjs", "utf8");
  const start = worker.indexOf("async function runReconciliations(){");
  const end = worker.indexOf("return out}", start) + "return out}".length;
  const body = worker.slice(start, end);
  assert.match(body, /SELECT kind,max\(ran_at\) FILTER \(WHERE status<>'error'\) AS ok_at,max\(ran_at\) AS at FROM reconciliation_runs WHERE owner_id=\$1 AND kind IN \('folio','stripe'\) GROUP BY kind/);
  assert.ok(body.indexOf("stripeKeyAllowed(rawKey,await testEnvironmentAt") < body.indexOf("moneyReconcileGate("), "Stripe usable worked out before the gate");
  assert.match(body, /moneyReconcileGate\(Date\.now\(\),runs,Boolean\(key\)\)/);
  assert.match(worker, /import \{moneyReconcileGate,runReliabilityAlerts\} from "\.\/reliability-core\.mjs";/);
  const RealDate = Date;
  const runAt = async (nowIso: string, rows: Record<string, unknown>[], key: string | null) => {
    const now = Date.parse(nowIso), kinds: string[] = [];
    const deps = {
      moneyReconcileGate,
      otaReconcile: async () => ({ active: false, mismatches: [] }), queueOtaResync: async () => undefined,
      pool: { query: async (sql: string) => { assert.match(sql, /reconciliation_runs/); return { rows }; } }, owner: o,
      saveReconciliation: async (_p: unknown, _o: unknown, kind: string) => { kinds.push(kind); },
      reconcile: async () => ({ issues: [], totals: {} }),
      credentials: async () => (key ? { secrets: { secretKey: key } } : null), stripeKeyAllowed: () => true, testEnvironmentAt: async () => false, stripeReconcile: async () => ({ issues: [], totals: {} }),
      process: { env: {} },
    };
    (globalThis as { Date: DateConstructor }).Date = class extends RealDate { constructor(...a: []) { super(...(a.length ? a : [now] as unknown as [])); } static now() { return now; } } as DateConstructor;
    try { await new Function(...Object.keys(deps), `${body}; return runReconciliations;`)(...Object.values(deps))(); } finally { (globalThis as { Date: DateConstructor }).Date = RealDate; }
    return kinds;
  };
  const ok = String(Date.parse("2026-07-15T01:03:00Z")), err = String(Date.parse("2026-07-15T01:03:30Z"));
  const rows = [{ kind: "folio", ok_at: ok, at: ok }, { kind: "stripe", ok_at: null, at: err }];
  assert.deepEqual(await runAt("2026-07-15T01:33:00Z", rows, "sk_test_x"), [], "Stripe error 30′ ago");
  assert.deepEqual(await runAt("2026-07-15T02:13:00Z", rows, "sk_test_x"), ["stripe"], "folio OK + Stripe error → only Stripe retried an hour later");
  assert.deepEqual(await runAt("2026-07-15T02:13:00Z", [{ kind: "folio", ok_at: ok, at: ok }], null), [], "no Stripe: nothing, every pass");
  assert.deepEqual(await runAt("2026-07-15T02:13:00Z", [], null), ["folio"]);
});
