import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { sealSecrets } from "../scripts/integration-state-core.mjs";
import { RECON_UNCHECKED_TEXT, checkReliability, recoverReliability, runReliabilityAlerts, stripeReconcileKeyAt } from "../scripts/reliability-core.mjs";

process.env.PMS_DOCUMENT_KEY = "test-document-key-0123456789abcdef0123456789abcdef";

test("v188 reliability center: unfinished work per area, recovery, one alert per problem, a stopped cron", async () => {
  const db = new PGlite();
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z");
    // Nothing yet: everything OK, channel manager inactive.
    let r = await checkReliability({ pool, owner: o, now });
    // Nothing yet: only «no backup / no rehearsal / no post-install check recorded» (warnings), channel inactive.
    assert.equal(r.status, "warn");
    assert.deepEqual(r.areas.filter((a) => a.status === "warn").map((a) => a.key), ["backups", "release"]);
    assert.equal(r.areas.find((a) => a.key === "channel")?.status, "inactive");

    await db.query(`INSERT INTO channel_sync_state(owner_id,last_run_at,last_ok_at) VALUES($1,$2,$3)`, [o, now - 60_000, now - 3 * 3_600_000]);
    await db.query(`INSERT INTO channel_sync_outbox(owner_id,date_from,date_to,reason,status,attempts,last_error,created_at,updated_at) VALUES($1,'2026-08-01','2026-08-03','direct_booking','failed',4,'Channex 503',$2,$2)`, [o, now - 45 * 60_000]);
    // v202: a sync that ran is not enough — without a saved, activated connection the channel stays «inactive».
    r = await checkReliability({ pool, owner: o, now });
    assert.equal(r.areas.find((a) => a.key === "channel")?.status, "inactive");
    await db.query(`INSERT INTO provider_connections(owner_id,provider_key,active,secrets_encrypted,updated_by,updated_at) VALUES($1,'channelManager',1,$3,'qa',$2)`, [o, now, sealSecrets({ apiKey: "k" }, process.env.PMS_DOCUMENT_KEY!)]);
    await db.query(`UPDATE provider_connections SET settings_json='{"propertyCode":"p"}'`);
    await db.query(`INSERT INTO integration_activation(owner_id,provider_key,activated_at,activated_by) VALUES($1,'channelManager',$2,'qa')`, [o, now - 86_400_000]);
    await db.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(5,$1,'112','double',2,1,1,'clean')`, [o]);
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-07-14','2026-07-18','checked_in',5,1,0,1)`, [o]);
    await db.query(`INSERT INTO message_deliveries(owner_id,booking_id,event_key,channel,scheduled_at,status,last_error,attempts,created_at,updated_at) VALUES($1,1,'checkin','email',$2,'failed','SMTP 550',3,$2,$2)`, [o, now - 3_600_000]);
    await db.query(`INSERT INTO fiscal_documents(owner_id,booking_id,payer,invoice_type,series,aa,issue_date,buckets_json,document_json,total_cents,status,attempts,last_error,created_by,created_at,updated_at) VALUES($1,1,'guest','11.1','A',7,'2026-07-15','[]','{}',12000,'failed',3,'AADE 101','system',$2,$2)`, [o, now - 3_600_000]);
    await db.query(`INSERT INTO tv_screens(owner_id,room_id,token,last_seen_at,created_at) VALUES($1,5,'t',$2,1)`, [o, now - 40 * 60_000]);
    await db.query(`INSERT INTO automation_status(owner_id,name,last_run_at,last_ok_at,last_status,last_error,consecutive_failures) VALUES($1,'Guest messages',$2,$2,'ok','',0)`, [o, now - 25 * 60_000]);

    r = await checkReliability({ pool, owner: o, now });
    const area = (k: string) => r.areas.find((a) => a.key === k)!;
    assert.equal(r.status, "fail");
    assert.equal(area("channel").status, "fail");
    assert.match(area("channel").items[0].text, /2026-08-01 → 2026-08-03 \(direct_booking\) δεν έχει συγχρονιστεί.*4 προσπάθειες.*Channex 503/);
    assert.deepEqual(area("channel").items.find((i) => i.key.startsWith("outbox:"))!.action, { type: "retry_outbox", id: 1 });
    assert.equal(area("messaging").status, "fail");
    assert.equal(area("mydata").items[0].action?.type, "retry_fiscal");
    assert.match(area("devices").items[0].text, /Τηλεόραση δωματίου 112 \(με πελάτη\)/);
    assert.match(area("automations").items[0].text, /Το cron δεν έχει τρέξει/);

    // Recovery: the stuck availability change, the message and the document are queued again.
    assert.equal(await recoverReliability({ pool, owner: o, type: "retry_outbox", id: 1, now }), 1);
    assert.equal((await db.query<{ status: string; attempts: number }>(`SELECT status,attempts FROM channel_sync_outbox`)).rows[0].status, "pending");
    assert.equal(await recoverReliability({ pool, owner: o, type: "retry_delivery", now }), 1);
    assert.equal(await recoverReliability({ pool, owner: o, type: "retry_fiscal", now }), 1);

    // Alerts: once per problem; a problem that clears and comes back is told again.
    const n = async () => Number((await db.query<{ n: number }>(`SELECT count(*)::int n FROM pms_notifications WHERE link='/pms/reliability'`)).rows[0].n);
    const a1 = await runReliabilityAlerts({ pool, owner: o, now });
    assert.ok(a1.told >= 3, `told ${a1.told}`);
    const before = await n();
    await runReliabilityAlerts({ pool, owner: o, now: now + 10 * 60_000 });
    assert.equal(await n(), before, "no repeated alerts");
    await db.query(`UPDATE automation_status SET last_run_at=$1`, [now + 20 * 60_000]);
    await db.query(`UPDATE tv_screens SET last_seen_at=$1`, [now + 20 * 60_000]);
    const cleared = await runReliabilityAlerts({ pool, owner: o, now: now + 21 * 60_000 });
    assert.equal(cleared.told, 0);
    await db.query(`UPDATE tv_screens SET last_seen_at=$1`, [now]);
    const back = await runReliabilityAlerts({ pool, owner: o, now: now + 40 * 60_000 });
    assert.ok(back.told >= 1, "the TV problem came back and was told again");
  } finally { await db.close(); }
});

test("v189 reliability center: heartbeat, devices never connected, backups, release check, reconciliations, undelivered alerts", async () => {
  const db = new PGlite();
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z"), H = 3_600_000;
    await db.query(`INSERT INTO rooms(id,owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES(5,$1,'112','double',2,1,1,'clean'),(6,$1,'113','double',2,1,1,'clean')`, [o]);
    // The cron's last start was 12 minutes ago (it stopped), and an earlier run never ended.
    await db.query(`INSERT INTO cron_heartbeat(owner_id,job,last_start_at,last_finish_at,running_since,last_status,runs) VALUES($1,'automations',$2,$3,NULL,'ok',500)`, [o, now - 12 * 60_000, now - 11 * 60_000]);
    // A TV paired yesterday that never opened; an A/C set up two hours ago that never answered.
    await db.query(`INSERT INTO tv_screens(owner_id,room_id,token,last_seen_at,created_at) VALUES($1,6,'tv-never',NULL,$2)`, [o, now - 24 * H]);
    await db.query(`INSERT INTO room_ac_devices(owner_id,room_id,device_id,updated_at) VALUES($1,6,'ac-1',$2)`, [o, now - 2 * H]);
    // Backup 30 hours old, rehearsal only partial.
    await db.query(`INSERT INTO backup_runs(owner_id,kind,started_at,finished_at,status,file,size_bytes) VALUES($1,'backup',$2,$2,'ok','corali-db-x.dump.enc',1048576)`, [o, now - 30 * H]);
    await db.query(`INSERT INTO backup_runs(owner_id,kind,started_at,finished_at,status,file,details_json) VALUES($1,'rehearsal',$2,$2,'partial','corali-db-x.dump.enc','{"tables":120,"checks":[{"name":"x","ok":true}]}')`, [o, now - 2 * H]);
    // The installed version's post-install check failed on an ON CONFLICT.
    await db.query(`INSERT INTO release_checks(version,ran_at,status,checks_json,qa_json) VALUES('v189',$1,'failed',$2,'{"verdict":"PASS","passed":14,"total":14,"at":"2026-07-14","commit":"abc"}')`, [now - H, JSON.stringify([{ name: "ON CONFLICT στη βάση παραγωγής", status: "fail", detail: "payment_transactions(provider,provider_reference) 42P10" }])]);
    // Stripe reconciliation found a payment the PMS never recorded.
    await db.query(`INSERT INTO reconciliation_runs(owner_id,kind,ran_at,status,issues_json) VALUES($1,'stripe',$2,'fail',$3)`, [o, now - H, JSON.stringify([{ kind: "stripe_not_recorded", level: "fail", reference: "CR-9", amountCents: 12000, providerRef: "pi_missing", detail: "Το Stripe χρέωσε €120.00 (pi_missing) αλλά το PMS δεν το κατέγραψε" }])]);
    // An alert whose e-mail could not be delivered.
    await db.query(`INSERT INTO alerts(id,owner_id,alert_key,title,created_at) VALUES(1,$1,'rel:x','Πρόβλημα Χ',$2)`, [o, now - 2 * H]);
    await db.query(`INSERT INTO alert_outbox(owner_id,alert_id,channel,recipient,status,attempts,last_error,created_at,updated_at) VALUES($1,1,'email','maria@hotel.gr','failed',6,'550 mailbox',$2,$2)`, [o, now - 2 * H]);

    await db.query(`INSERT INTO provider_connections(owner_id,provider_key,active,secrets_encrypted,updated_by,updated_at) VALUES($1,'stripe',1,$2,'qa',$3)`, [o, sealSecrets({ secretKey: "sk_test_x" }, process.env.PMS_DOCUMENT_KEY!), now]); // R24 review: Stripe items count only while Stripe is usable
    const r = await checkReliability({ pool, owner: o, now, version: "v189" });
    const items = (k: string) => r.areas.find((a) => a.key === k)!.items;
    const text = (k: string) => items(k).map((i) => `${i.level}:${i.text}`).join("\n");
    assert.match(text("automations"), /fail:Το cron δεν έχει ξεκινήσει/);
    assert.match(text("automations"), /fail:Η ειδοποίηση «Πρόβλημα Χ» δεν παραδόθηκε \(email maria@hotel\.gr\).*550/);
    assert.deepEqual(items("automations").find((i) => i.key.startsWith("alertdelivery:"))!.action, { type: "retry_alert", id: 1 });
    assert.match(text("devices"), /warn:Τηλεόραση δωματίου 113: ρυθμίστηκε .* αλλά δεν συνδέθηκε ποτέ/);
    assert.match(text("devices"), /warn:Κλιματισμός 113: ρυθμίστηκε αλλά δεν έχει απαντήσει ποτέ/);
    assert.match(text("backups"), /fail:Τελευταίο αντίγραφο ασφαλείας .* το ημερήσιο δεν έγινε/);
    assert.match(text("backups"), /warn:Δοκιμή .* δεν επαναφέρθηκε σε βάση — ορίστε REHEARSAL_DATABASE_URL/);
    assert.match(text("release"), /fail:Έλεγχος εγκατάστασης v189: ON CONFLICT .*42P10/);
    assert.match(r.areas.find((a) => a.key === "release")!.info.join(" "), /QA 14\/14 PASS/);
    assert.match(text("payments"), /fail:Συμφωνία με Stripe: Το Stripe χρέωσε €120\.00/);

    // Recovery of the alert delivery: queued again from the start.
    assert.equal(await recoverReliability({ pool, owner: o, type: "retry_alert", id: 1, now }), 1);
    assert.equal((await db.query<{ status: string; attempts: number }>(`SELECT status,attempts FROM alert_outbox`)).rows[0].status, "pending");
    // A message being sent right now is not taken back (no double send); a stuck one (20 minutes) is.
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-07-14','2026-07-18','checked_in',5,1,0,1)`, [o]);
    await db.query(`INSERT INTO message_deliveries(id,owner_id,booking_id,event_key,channel,scheduled_at,status,attempts,created_at,updated_at) VALUES(10,$1,1,'checkin','email',$2,'processing',1,$2,$3),(11,$1,1,'review','email',$2,'processing',1,$2,$4)`, [o, now - H, now - 60_000, now - 20 * 60_000]);
    // v190: neither one is taken back automatically — «processing» may be sending right now or may have gone.
    assert.equal(await recoverReliability({ pool, owner: o, type: "retry_delivery", now }), 0);
    assert.deepEqual((await db.query<{ id: number; status: string }>(`SELECT id,status FROM message_deliveries ORDER BY id`)).rows.map((x) => `${x.id}:${x.status}`), ["10:processing", "11:processing"]);
    // The cron marks the stuck one «uncertain»; the center asks a person, with both choices.
    await db.query(`UPDATE message_deliveries SET status='uncertain' WHERE id IN (11,10)`);
    const r2 = await checkReliability({ pool, owner: o, now, version: "v190" });
    const unc = r2.areas.find((a) => a.key === "messaging")!.items.find((i) => i.key === "uncertain:11")!;
    assert.match(unc.text, /αβέβαιο αν στάλθηκε/);
    assert.deepEqual([unc.action, unc.altAction], [{ type: "resend_uncertain", id: 11 }, { type: "mark_sent", id: 11 }]);
    await assert.rejects(recoverReliability({ pool, owner: o, type: "resend_uncertain", now }), /ID_REQUIRED/, "never «all» for uncertain sends");
    assert.equal(await recoverReliability({ pool, owner: o, type: "resend_uncertain", id: 11, now }), 1);
    assert.equal(await recoverReliability({ pool, owner: o, type: "mark_sent", id: 10, now }), 1);
    assert.deepEqual((await db.query<{ id: number; status: string }>(`SELECT id,status FROM message_deliveries ORDER BY id`)).rows.map((x) => `${x.id}:${x.status}`), ["10:sent", "11:pending"]);
    // v190: the release check is installation-wide, read by its explicit scope.
    await db.query(`INSERT INTO release_checks(version,ran_at,status,checks_json,qa_json,scope) VALUES('v-other',$1,'ok','[]','{}','something-else')`, [now]);
    assert.match((await checkReliability({ pool, owner: o, now, version: "v189" })).areas.find((a) => a.key === "release")!.items.map((i) => i.text).join(" "), /v189/);
  } finally { await db.close(); }
});

test("v190→v202 every critical problem is alerted (none dropped) — as ONE aggregated incident per kind, not one per row", async () => {
  const db = new PGlite();
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z");
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-07-14','2026-07-18','checked_in',1,0,1)`, [o]);
    for (let i = 0; i < 45; i++) await db.query(`INSERT INTO fiscal_documents(owner_id,booking_id,payer,invoice_type,series,aa,issue_date,buckets_json,document_json,total_cents,status,attempts,last_error,created_by,created_at,updated_at) VALUES($1,1,'guest','11.1','A',$2,'2026-07-15','[]','{}',100,'failed',3,'AADE','system',$3,$3)`, [o, i + 1, now - 3_600_000]);
    const r = await runReliabilityAlerts({ pool, owner: o, now, emails: [] });
    // v202 Alert Intelligence: the 45 failing documents are ONE incident (none dropped: the count is in it).
    const alerts = (await db.query<{ alert_key: string; details_json: string }>(`SELECT alert_key,details_json FROM alerts WHERE alert_key LIKE 'rel:fiscal:%'`)).rows;
    assert.deepEqual(alerts.map((a) => a.alert_key), ["rel:fiscal:*"], "one alert for all 45 documents");
    assert.equal(JSON.parse(alerts[0].details_json).count, 45);
    assert.ok(r.failing >= 45 && r.alerts < r.failing);
    const notes = (await db.query<{ title_el: string }>(`SELECT title_el FROM pms_notifications ORDER BY id`)).rows;
    assert.ok(notes.length <= 11);
  } finally { await db.close(); }
});

test("13/12 review: a balance checkout stuck in checkout_pending is reported (the query used a column that does not exist and failed silently)", async () => {
  const db = new PGlite();
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z");
    await db.query(`INSERT INTO bookings(id,owner_id,reference,guest_name,check_in,check_out,status,total_cents,balance_cents,created_at) VALUES(1,$1,'CR-1','Anna','2026-07-20','2026-07-22','confirmed',100,100,1)`, [o]);
    await db.query(`INSERT INTO balance_payment_links(owner_id,booking_id,token_hash,status,expires_at,created_at,checkout_session_id,checkout_expires_at,amount_cents) VALUES($1,1,'h1','checkout_pending',$2,$3,'cs_1',$4,100),($1,1,'h2','checkout_pending',$2,$3,'cs_2',$5,100)`, [o, now + 86_400_000, now - 5 * 3_600_000, now - 3 * 3_600_000, now - 10 * 60_000]);
    const r = await checkReliability({ pool, owner: o, now });
    const texts = r.areas.find((a) => a.key === "payments")!.items.map((i) => i.text);
    assert.equal(texts.filter((t) => /CR-1: η σελίδα πληρωμής υπολοίπου έληξε/.test(t)).length, 1, "only the page that expired over 2h ago");
  } finally { await db.close(); }
});

test("R16 MED-2: a reconciliation issue of level `info` (e.g. not_checked) is shown as information, never as a red ✕; warn / fail keep their level", async () => {
  const db = new PGlite();
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z");
    await db.query(`INSERT INTO reconciliation_runs(owner_id,kind,ran_at,status,issues_json) VALUES($1,'stripe',$2,'ok',$3)`, [o, now - 3_600_000, JSON.stringify([
      { kind: "not_checked", level: "info", reference: "CR-1", amountCents: 100, providerRef: "pi_info", detail: "Πληρωμή pi_info: δεν ελέγχθηκε στο Stripe" },
      { kind: "x", level: "warn", reference: "CR-2", amountCents: 200, providerRef: "pi_warn", detail: "warn one" },
      { kind: "y", level: "fail", reference: "CR-3", amountCents: 300, providerRef: "pi_fail", detail: "fail one" },
    ])]);
    await db.query(`INSERT INTO provider_connections(owner_id,provider_key,active,secrets_encrypted,updated_by,updated_at) VALUES($1,'stripe',1,$2,'qa',$3)`, [o, sealSecrets({ secretKey: "sk_test_x" }, "r16-doc-key"), now]); // R24 review: Stripe items count only while Stripe is usable
    const payments = (await checkReliability({ pool, owner: o, now, documentKey: "r16-doc-key" })).areas.find((a) => a.key === "payments")!;
    assert.ok(!payments.items.some((i) => i.text.includes("pi_info")), "not a fail / warn item");
    assert.ok(payments.info.some((s: string) => s.includes("pi_info")), "listed as information");
    assert.equal(payments.items.find((i) => i.text.includes("warn one"))?.level, "warn");
    assert.equal(payments.items.find((i) => i.text.includes("fail one"))?.level, "fail");
    // only info: the area is not red
    await db.query(`UPDATE reconciliation_runs SET issues_json=$1`, [JSON.stringify([{ kind: "not_checked", level: "info", reference: "CR-1", amountCents: 100, providerRef: "pi_info", detail: "Πληρωμή pi_info: δεν ελέγχθηκε" }])]);
    assert.equal((await checkReliability({ pool, owner: o, now, documentKey: "r16-doc-key" })).areas.find((a) => a.key === "payments")!.status, "ok");
  } finally { await db.close(); }
});

test("R17 NIT-2: a reconciliation run with only information items says «χωρίς διαφορές· ορισμένες πληρωμές δεν ελέγχθηκαν», a clean run «χωρίς διαφορές»", async () => {
  const db = new PGlite();
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z");
    assert.deepEqual(RECON_UNCHECKED_TEXT, { el: "χωρίς διαφορές· ορισμένες πληρωμές δεν ελέγχθηκαν", en: "no differences; some payments not checked" });
    await db.query(`INSERT INTO reconciliation_runs(owner_id,kind,ran_at,status,issues_json) VALUES($1,'stripe',$2,'ok',$3)`, [o, now - 3_600_000, JSON.stringify([{ kind: "not_checked", level: "info", reference: "CR-1", amountCents: 100, providerRef: "pi_info", detail: "Πληρωμή pi_info: δεν ελέγχθηκε" }])]);
    // R24 NIT: a Stripe run counts only while Stripe is usable here
    await db.query(`INSERT INTO provider_connections(owner_id,provider_key,active,secrets_encrypted,updated_by,updated_at) VALUES($1,'stripe',1,$2,'qa',$3)`, [o, sealSecrets({ secretKey: "sk_test_x" }, "r17-doc-key"), now]);
    const info = async () => (await checkReliability({ pool, owner: o, now, documentKey: "r17-doc-key" })).areas.find((a) => a.key === "payments")!.info.filter((s: string) => s.startsWith("Συμφωνία με Stripe ") && !s.includes("pi_info"));
    assert.equal((await info()).length, 1);
    assert.match((await info())[0], /: χωρίς διαφορές· ορισμένες πληρωμές δεν ελέγχθηκαν$/);
    await db.query(`UPDATE reconciliation_runs SET issues_json='[]'`);
    assert.match((await info())[0], /\d: χωρίς διαφορές$/);
  } finally { await db.close(); }
});

test("R20B-2: a folio reconciliation that did not complete (error run) is a fail on the board — the check did not run; a Stripe error stays a warning", async () => {
  const db = new PGlite();
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z");
    await db.query(`INSERT INTO reconciliation_runs(owner_id,kind,ran_at,status,issues_json,error) VALUES($1,'folio',$2,'error','[]','statement timeout'),($1,'stripe',$2,'error','[]','STRIPE_HTTP_503')`, [o, now - 3_600_000]);
    // R23 L2: a Stripe error is shown only while Stripe is usable
    await db.query(`INSERT INTO provider_connections(owner_id,provider_key,active,secrets_encrypted,updated_by,updated_at) VALUES($1,'stripe',1,$2,'qa',$3)`, [o, sealSecrets({ secretKey: "sk_test_x" }, "r20b-doc-key"), now]);
    const payments = (await checkReliability({ pool, owner: o, now, documentKey: "r20b-doc-key" })).areas.find((a) => a.key === "payments")!;
    const folio = payments.items.find((i) => i.text.startsWith("Συμφωνία folio"))!;
    assert.equal(folio.level, "fail", JSON.stringify(folio));
    assert.match(folio.text, /δεν ολοκληρώθηκε · statement timeout/);
    assert.equal(payments.items.find((i) => i.text.startsWith("Συμφωνία με Stripe"))?.level, "warn");
    assert.equal(payments.status, "fail");
  } finally { await db.close(); }
});

test("R21B HIGH-1: a payment reconciliation that has never run while Stripe / the folio is in use is a warning «δεν έχει τρέξει ποτέ»; nothing in use → nothing", async () => {
  const db = new PGlite();
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z");
    const payments = async () => (await checkReliability({ pool, owner: o, now })).areas.find((a) => a.key === "payments")!;
    assert.ok(!(await payments()).items.some((i) => /δεν έχει τρέξει ποτέ/.test(i.text)), "nothing in use: no warning");
    // a folio payment line: the folio check is in use
    await db.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,description,amount_cents,actor_id,payment_method,receipt_reference,created_at) VALUES($1,1,'payment','Cash',-1000,'7','cash','r1',$2)`, [o, now - 86_400_000]);
    let p = await payments();
    const folio = p.items.find((i) => i.key === "recon:folio:never");
    assert.equal(folio?.level, "warn", JSON.stringify(p.items));
    assert.match(folio!.text, /^Συμφωνία folio: δεν έχει τρέξει ποτέ/);
    assert.deepEqual(folio!.action, { type: "reconcile_now" });
    assert.ok(!p.items.some((i) => i.key === "recon:stripe:never"), "Stripe not in use");
    // Stripe connected (a readable key — R22B: usable as the cron works it out): the Stripe check is in use too
    await db.query(`INSERT INTO provider_connections(owner_id,provider_key,active,secrets_encrypted,updated_by,updated_at) VALUES($1,'stripe',1,$2,'qa',$3)`, [o, sealSecrets({ secretKey: "sk_test_x" }, "r21b-doc-key"), now]);
    p = (await checkReliability({ pool, owner: o, now, documentKey: "r21b-doc-key" })).areas.find((a) => a.key === "payments")!;
    assert.equal(p.items.find((i) => i.key === "recon:stripe:never")?.level, "warn");
    // once each has run, the «never» warning is gone
    await db.query(`INSERT INTO reconciliation_runs(owner_id,kind,ran_at,status) VALUES($1,'folio',$2,'ok'),($1,'stripe',$2,'ok')`, [o, now - 3_600_000]);
    p = await payments();
    assert.ok(!p.items.some((i) => /never/.test(i.key)), JSON.stringify(p.items));
  } finally { await db.close(); }
});

test("R22B NIT-2: «Stripe never ran» warns only when Stripe is usable as the cron works it out (an active connection with a readable key / STRIPE_SECRET_KEY, allowed here) — never from old payment_transactions", async () => {
  const db = new PGlite();
  const saved = process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_SECRET_KEY;
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z"), documentKey = "r22b-doc-key";
    const never = async () => (await checkReliability({ pool, owner: o, now, documentKey })).areas.find((a) => a.key === "payments")?.items.some((i) => i.key === "recon:stripe:never") ?? false;
    // old Stripe payments, no connection, no key: not usable
    await db.query(`INSERT INTO payment_transactions(owner_id,booking_id,provider,provider_reference,kind,status,amount_cents,created_at) VALUES($1,1,'stripe','pi_old','payment','succeeded',1000,1)`, [o]);
    assert.equal(await never(), false, "old payment_transactions alone");
    // a disabled connection: not usable
    await db.query(`INSERT INTO provider_connections(owner_id,provider_key,active,secrets_encrypted,updated_by,updated_at) VALUES($1,'stripe',0,$2,'qa',$3)`, [o, sealSecrets({ secretKey: "sk_test_x" }, documentKey), now]);
    assert.equal(await never(), false, "disabled connection");
    // an active connection whose key is unreadable: not usable (the cron would not run it either)
    await db.query(`UPDATE provider_connections SET active=1,secrets_encrypted='x'`);
    assert.equal(await never(), false, "unreadable key");
    // a live key in a Corali test environment: refused
    await db.query(`UPDATE provider_connections SET secrets_encrypted=$1`, [sealSecrets({ secretKey: "sk_live_x" }, documentKey)]);
    await db.exec(`CREATE TABLE IF NOT EXISTS public.corali_test_environment(owner_id text)`);
    await db.query(`INSERT INTO public.corali_test_environment(owner_id) VALUES($1)`, [o]);
    assert.equal(await never(), false, "live key refused in a test environment");
    // a test key there: usable → the warning
    await db.query(`UPDATE provider_connections SET secrets_encrypted=$1`, [sealSecrets({ secretKey: "sk_test_x" }, documentKey)]);
    assert.equal(await never(), true, "usable");
  } finally { if (saved === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved; await db.close(); }
});

test("R23 L2: a Stripe reconciliation's error / stale age is shown only while Stripe is usable; the folio's always", async () => {
  const db = new PGlite();
  const saved = process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_SECRET_KEY;
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z"), documentKey = "r23-doc-key";
    const keys = async () => (await checkReliability({ pool, owner: o, now, documentKey })).areas.find((a) => a.key === "payments")!.items.map((i) => i.key);
    // two days old: stale; Stripe's also an error
    await db.query(`INSERT INTO reconciliation_runs(owner_id,kind,ran_at,status,issues_json,error) VALUES($1,'folio',$2,'ok','[]',''),($1,'stripe',$2,'error','[]','STRIPE_HTTP_401')`, [o, now - 48 * 3_600_000]);
    let k = await keys();
    assert.ok(k.includes("recon:folio:stale"), JSON.stringify(k));
    assert.ok(!k.includes("recon:stripe:stale") && !k.includes("recon:stripe:error"), `Stripe not usable: ${JSON.stringify(k)}`);
    // a disabled connection: still not usable
    await db.query(`INSERT INTO provider_connections(owner_id,provider_key,active,secrets_encrypted,updated_by,updated_at) VALUES($1,'stripe',0,$2,'qa',$3)`, [o, sealSecrets({ secretKey: "sk_test_x" }, documentKey), now]);
    k = await keys();
    assert.ok(!k.some((x) => x.startsWith("recon:stripe:")), JSON.stringify(k));
    // usable: both shown
    await db.query(`UPDATE provider_connections SET active=1`);
    k = await keys();
    assert.ok(k.includes("recon:stripe:stale") && k.includes("recon:stripe:error"), JSON.stringify(k));
  } finally { if (saved === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved; await db.close(); }
});

test("R24 NIT: when Stripe is not usable, an old Stripe run's «no differences» is not shown as current — it says Stripe is not checked here", async () => {
  const db = new PGlite();
  const saved = process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_SECRET_KEY;
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z"), documentKey = "r24-doc-key";
    const info = async () => (await checkReliability({ pool, owner: o, now, documentKey })).areas.find((a) => a.key === "payments")!.info.filter((i) => /Stripe/.test(i));
    await db.query(`INSERT INTO reconciliation_runs(owner_id,kind,ran_at,status,issues_json,error) VALUES($1,'stripe',$2,'ok','[]','')`, [o, now - 3_600_000]);
    let lines = await info();
    assert.ok(lines.some((l) => /δεν ελέγχεται — το Stripe δεν είναι σε χρήση εδώ/.test(l)), JSON.stringify(lines));
    assert.ok(!lines.some((l) => /χωρίς διαφορές/.test(l)), JSON.stringify(lines));
    await db.query(`INSERT INTO provider_connections(owner_id,provider_key,active,secrets_encrypted,updated_by,updated_at) VALUES($1,'stripe',1,$2,'qa',$3)`, [o, sealSecrets({ secretKey: "sk_test_x" }, documentKey), now]);
    lines = await info();
    assert.ok(lines.some((l) => /χωρίς διαφορές/.test(l)) && !lines.some((l) => /δεν ελέγχεται/.test(l)), JSON.stringify(lines));
  } finally { if (saved === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved; await db.close(); }
});

test("R24 review: while Stripe is not usable, an old Stripe run's «not checked» items are not shown as current; its money differences stay", async () => {
  const db = new PGlite();
  const saved = process.env.STRIPE_SECRET_KEY;
  delete process.env.STRIPE_SECRET_KEY;
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z"), documentKey = "r24r-doc-key";
    const issues = [
      { kind: "amount_mismatch", level: "fail", reference: "CR-9", amountCents: 500, providerRef: "pi_fail", detail: "Πληρωμή pi_fail: διαφορά ποσού" },
      { kind: "not_checked", level: "info", reference: "CR-8", amountCents: 100, providerRef: "pi_info", detail: "Πληρωμή pi_info: δεν ελέγχθηκε" },
    ];
    await db.query(`INSERT INTO reconciliation_runs(owner_id,kind,ran_at,status,issues_json,error) VALUES($1,'stripe',$2,'ok',$3,'')`, [o, now - 3_600_000, JSON.stringify(issues)]);
    const area = async () => (await checkReliability({ pool, owner: o, now, documentKey })).areas.find((a) => a.key === "payments")!;
    let p = await area();
    // the money difference stays (a fact of a real run, not fixed by switching Stripe off); «not checked» goes
    assert.ok(p.items.some((i: { key: string; level: string }) => i.key.startsWith("recon:stripe:amount_mismatch:pi_fail") && i.level === "fail"), JSON.stringify(p.items));
    assert.ok(!p.info.some((l: string) => /pi_info/.test(l)), JSON.stringify(p.info));
    assert.match(p.items.find((i: { key: string }) => i.key.startsWith("recon:stripe:amount_mismatch"))!.text, /δεν είναι πλέον σε χρήση εδώ: ελέγξτε το στο Stripe/);
    assert.ok(p.info.some((l: string) => /δεν ελέγχεται — το Stripe δεν είναι σε χρήση εδώ/.test(l)), JSON.stringify(p.info));
    await db.query(`INSERT INTO provider_connections(owner_id,provider_key,active,secrets_encrypted,updated_by,updated_at) VALUES($1,'stripe',1,$2,'qa',$3)`, [o, sealSecrets({ secretKey: "sk_test_x" }, documentKey), now]);
    p = await area();
    assert.ok(p.items.some((i: { key: string; level: string }) => i.key.startsWith("recon:stripe:amount_mismatch:pi_fail") && i.level === "fail"), JSON.stringify(p.items));
    assert.ok(p.info.some((l: string) => /pi_info: δεν ελέγχθηκε/.test(l)), JSON.stringify(p.info));
  } finally { if (saved === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved; await db.close(); }
});

test("R24 review: «Έλεγχος τώρα» uses the same Stripe key rule as the board and the daily run (a secret key alone is enough; blank = unset)", async () => {
  const src = readFileSync("lib/reliability.ts", "utf8");
  const body = src.slice(src.indexOf("async function reconcileNow"), src.indexOf("let lastSync"));
  assert.match(body, /stripeReconcileKeyAt\(/);
  assert.doesNotMatch(src, /stripeCredentials/, "not the webhook-secret rule of the payment pages");
  const db = new PGlite();
  try {
    await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
    const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
    assert.equal(await stripeReconcileKeyAt({ pool, owner: "hotel-corali", envKey: "sk_test_env" }), "sk_test_env", "no connection: the environment key alone");
    assert.equal(await stripeReconcileKeyAt({ pool, owner: "hotel-corali", envKey: "   " }), null, "a blank key is no key");
  } finally { await db.close(); }
});

test("R24 NIT: the availability diagnostics probe uses the engine's validity rule (valid_from < check-out)", () => {
  const src = readFileSync("app/api/pms/diagnostics/route.ts", "utf8");
  const probe = src.slice(src.indexOf('name:"availability_5"'), src.indexOf('name:"availability_5"') + 600);
  assert.match(probe, /valid_from<\$3/);
  assert.doesNotMatch(probe, /valid_from<=\$3/);
  assert.match(probe, /calculation_mode,valid_from,valid_to FROM/);
  assert.match(readFileSync("lib/public-rate.ts", "utf8"), /valid_from\s*<\s*\$/);
});
