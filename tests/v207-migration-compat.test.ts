// v207 adversarial check: migration and rollback compatibility with production v206 (commit e0b36ae).
// • v206 DB with data → v207 through the real migrate path (twice): idempotent, nothing of v206 changed, = clean v207.
// • v207 → v206 rollback: the v206 installer (its own migrate-core + schema, taken from e0b36ae) runs on the v207 DB,
//   drops nothing; the v206 code (also from e0b36ae) and the current code give the same results for 1.20 / 1.21 TVs
//   with and without the v207 tables; rows v207 wrote (tv_screens.install_id = 'tv2:<id>') are tested under v206 code.
// • TV app 1.20 stays LEGACY, 1.21 flows unchanged, no TV is told to update (TV_APP_LATEST unchanged since v206).
// • An injected failure while migrating v206 → v207 leaves the v206 database exactly as it was.
// The v206 sources are extracted with `git archive` into a temporary directory at test time.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { migrate } from "../scripts/migrate-core.mjs";
import * as curIdentity from "../scripts/tv-identity.mjs";
import * as curAuth from "../scripts/tv-device-auth.mjs";
import * as tv2 from "../scripts/tv2.mjs";
import { deviceIdOf, signedMessage } from "../scripts/tv2-core.mjs";
import { mayClear, mayUseScreen } from "../scripts/tv-identity-core.mjs";
import * as curAgent from "../scripts/tv-agent-privacy.mjs";
import * as curCmd from "../scripts/tv-command-core.mjs";
const { claimAgentJob } = curAgent;
const { APP_UPDATE_APP, TV_APP_LATEST } = curCmd;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- rows of many shapes from PGlite
type Row = Record<string, any>;
const o = "hotel-corali", origin = "https://booking.example";
const V206_COMMIT = "e0b36ae";
// sha256 of the v207 reconciliation block to the end of the file as of the C0 base 8bb24c5, i.e. before the C0 block was appended.
const V207_RECONCILIATION_SHA256 = "8721f423a7bee8820e02c489b0c148fbe4a1530ddf413b1eb4ac4e8a63614927";
// Commercial 2027 C0 (branch claude/commercial-c0): two new tables, and new nullable columns (no default) plus one partial
// index on the existing tables booking_sessions and campaigns. The changes to existing tables are listed key by key and
// checked both ways (nothing more, nothing less); the new tables are matched by the structure of each shape key.
// C0 + Commercial 2027 §7 (AI Gateway: ai_usage, ai_budget) — new tables only, nothing existing changes.
// + Directive 2027 §4/§5 (AI Gateway v2 reservations/caps/alerts/invoices, Approval Center decisions) — new tables only;
// the two ai_budget columns are on a C0 table that v206 never had.
// + Social Manager S2 (marketing_assets, asset_versions) — new tables only.
const C0_TABLES = ["partner_change_requests", "price_change_log", "ai_budget", "ai_usage", "ai_reservations", "ai_feature_budget", "ai_budget_alerts", "ai_invoices", "approval_decisions", "channel_commission_versions", "economics_cost_versions", "ota_invoices", "economics_snapshots", "guest_identity_decisions", "marketing_assets", "asset_versions", "marketing_settings", "marketing_offers",
  // Social Manager S4 (Meta Ads) — new tables only.
  "ads_settings", "ad_campaigns", "ad_campaign_events", "ad_approval_requests", "ad_spend_daily",
  // + Social Manager S6 inbox (new tables only)
  "marketing_leads", "marketing_lead_events", "inbox_suggestions", "inbox_outbox", "inbox_settings", "marketing_review_drafts", "ugc_mentions",
  // Social Manager S5 (content studio) — new tables.
  "brand_profiles", "content_items", "marketing_kill_switches", "social_publish_log",
  // Social Manager S7 (analytics, A/B registry, proposals, weekly reports) — new tables only.
  "marketing_analytics_settings", "marketing_ab_tests", "marketing_proposals", "marketing_weekly_reports",
  // Social Manager · Video & Reels (media files, render sources, uploads, recipes, render queue) — new tables only.
  "marketing_media_files", "marketing_asset_sources", "video_upload_sessions", "video_recipes", "video_render_jobs",
  // Social Manager · automatic subtitles (speech-to-text settings + transcript cache) — new tables only.
  "marketing_transcribe_settings", "marketing_transcripts",
  // v207.7: one-night stay surcharge (owner 19/12/2026) — a new table only.
  "one_night_surcharges",
  // Π2 (26/12/2026): Stripe refunds booked on the folio, one row per refund id and reservation — a new table only.
  "stripe_refunds",
  // guest messages & hotel notifications (owner 26/12/2026): settings, hotel-notification outbox, unpaid-booking reminders — new tables only.
  "booking_notice_settings", "hotel_alerts", "abandoned_reminders",
  // Tuya smart locks and per-booking door codes (owner 26/12/2026) — new tables only.
  "smart_locks", "smart_lock_settings", "door_codes", "lock_identities", "lock_events",
  // T6 (27/12/2026): how staff resolved a «Πληρωμή χωρίς κράτηση» (paid_no_room) — a new table only.
  "unbooked_payment_resolutions",
  // owner 30/12/2026: the online check-in preference fields managed in the PMS — a new table only.
  "checkin_form_settings",
  // owner 30/12/2026: the booking form «Important access information» box managed in the PMS — a new table only.
  "booking_access_settings",
  // owner 02/01/2027: price and online availability per room type (PMS → Δωμάτια → Τύποι δωματίων) — new tables only.
  "room_type_settings", "room_type_limits"];

const C0_COLUMNS: Record<string, string[]> = {
  // v208: each selected extra of an online checkout (nullable, no default)
  booking_sessions: ["extras_breakdown", "provider_session_id", "fulfilled_booking_id", "async_pending_at", "unbooked_payment_provider", "unbooked_payment_reference", "unbooked_payment_cents",
    // S3 attribution (nullable)
    "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "cid", "lead_id", "landing_at",
    // multi-room money split: each room's own price at checkout (nullable, no default)
    "room_prices_json",
    // 26/12/2026: the booking number shown on the Stripe page (nullable, no default)
    "booking_reference"],
  bookings: ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "cid", "lead_id", "landing_at",
    // multi-room money split: the checkout session of each room's reservation (nullable, no default)
    "booking_session_id",
    // TV language (15/12/2026): when the booking got its current room (nullable, no default)
    "room_assigned_at"],
  campaigns: ["approved_by", "approved_at", "approved_hash"],
  // S6 inbox (nullable): comment / mention kind, lead link, thread reference
  social_messages: ["kind", "lead_id", "thread_ref"],
  // S5 content studio (nullable, no default)
  social_posts: ["content_item_id", "asset_id", "account_key", "format", "campaign_key", "blocked_reason", "expires_at", "cancelled_at"],
  // owner 13/12/2026: the minimum volume per room (nullable, no default)
  tv_sound_policies: ["min_volume"],
  // review finding 7: the last accepted TOTP step (nullable, no default)
  pms_staff_users: ["totp_last_step"],
  // v207.5 (owner 19/12/2026): when the room's presence sensor last saw someone (nullable, no default)
  room_ac_devices: ["presence_motion_at", "presence_empty_at"],
  // review 14: when a card hold capture was sent (nullable, no default)
  payment_transactions: ["capture_sent_at"],
  // owner 15/12/2026: the TV's current language and when it reported it (nullable, no default)
  tv_screens: ["system_locale", "system_locale_at", "dnd_booking_id"],
  // 11th review 16/12/2026: a reception notice sent to ALL rooms (nullable, no default)
  tv_messages: ["to_all", "booking_id"],
  // v207.7 (owner 26/12/2026): scheduled hotel messages → phones + room TVs when they start (nullable, no default)
  guest_announcements: ["on_tv", "deliver_pending", "delivered_at", "deliver_result"],
  // v208 (owner 26/12/2026): closed periods «Κλείσιμο κρατήσεων» (nullable, no default)
  booking_restrictions: ["kind", "guest_message"],
};
const C0_EXISTING = [
  "booking_sessions.provider_session_id:text:YES:", "booking_sessions.fulfilled_booking_id:bigint:YES:", "booking_sessions.async_pending_at:bigint:YES:",
  "booking_sessions.unbooked_payment_provider:text:YES:", "booking_sessions.unbooked_payment_reference:text:YES:", "booking_sessions.unbooked_payment_cents:bigint:YES:",
  "campaigns.approved_by:bigint:YES:", "campaigns.approved_at:bigint:YES:", "campaigns.approved_hash:text:YES:",
  // S3 attribution: nullable columns + one index on bookings.
  "booking_sessions.utm_source:text:YES:", "booking_sessions.utm_medium:text:YES:", "booking_sessions.utm_campaign:text:YES:", "booking_sessions.utm_content:text:YES:", "booking_sessions.utm_term:text:YES:", "booking_sessions.cid:text:YES:", "booking_sessions.lead_id:text:YES:", "booking_sessions.landing_at:bigint:YES:", "bookings.utm_source:text:YES:", "bookings.utm_medium:text:YES:", "bookings.utm_campaign:text:YES:", "bookings.utm_content:text:YES:", "bookings.utm_term:text:YES:", "bookings.cid:text:YES:", "bookings.lead_id:text:YES:", "bookings.landing_at:bigint:YES:",
  "CREATE INDEX idx_bookings_owner_cid ON public.bookings USING btree (owner_id, cid)",
  // multi-room money split: each room's own price at checkout.
  "booking_sessions.room_prices_json:text:YES:",
  // multi-room money split: the checkout session of each room's reservation.
  "bookings.booking_session_id:bigint:YES:",
  // review 13: the index on each reservation's checkout session (stay-wide money checks).
  "CREATE INDEX idx_bookings_session ON public.bookings USING btree (owner_id, booking_session_id) WHERE (booking_session_id IS NOT NULL)",
  // S6 inbox: nullable columns + one index on social_messages.
  "social_messages.kind:text:YES:", "social_messages.lead_id:bigint:YES:", "social_messages.thread_ref:text:YES:",
  "CREATE INDEX idx_social_messages_lead ON public.social_messages USING btree (owner_id, lead_id)",
  // S5 content studio: nullable columns on social_posts.
  "social_posts.content_item_id:bigint:YES:", "social_posts.asset_id:bigint:YES:", "social_posts.account_key:text:YES:", "social_posts.format:text:YES:", "social_posts.campaign_key:text:YES:", "social_posts.blocked_reason:text:YES:", "social_posts.expires_at:bigint:YES:", "social_posts.cancelled_at:bigint:YES:",
  // TV minimum volume: one nullable column on tv_sound_policies.
  "tv_sound_policies.min_volume:integer:YES:",
  // TOTP replay protection: one nullable column on pms_staff_users.
  "pms_staff_users.totp_last_step:bigint:YES:",
  // v207.5 (19/12/2026): when the room's presence sensor last SAW someone (the TV's check-in «on»).
  "room_ac_devices.presence_empty_at:bigint:YES:",
  "room_ac_devices.presence_motion_at:bigint:YES:",
  // review 14: one nullable column on payment_transactions.
  "payment_transactions.capture_sent_at:bigint:YES:",
  // TV language (15/12/2026): the TV's current language on tv_screens + when a booking got its room.
  "tv_screens.system_locale:text:YES:", "tv_screens.system_locale_at:bigint:YES:", "bookings.room_assigned_at:bigint:YES:",
  // 11th review: a reception notice sent to ALL rooms.
  "tv_messages.to_all:bigint:YES:",
  "tv_messages.booking_id:bigint:YES:",
  // 3rd review 17/12/2026: whose «Do not disturb» it is.
  "tv_screens.dnd_booking_id:bigint:YES:",
  // v207.7: scheduled hotel messages (nullable columns + one partial index).
  "guest_announcements.on_tv:bigint:YES:", "guest_announcements.deliver_pending:bigint:YES:", "guest_announcements.delivered_at:bigint:YES:", "guest_announcements.deliver_result:text:YES:",
  "CREATE INDEX guest_announcements_pending_idx ON public.guest_announcements USING btree (owner_id, starts_at) WHERE (deliver_pending = 1)",
  "CREATE INDEX idx_booking_sessions_paid_no_room ON public.booking_sessions USING btree (owner_id, status) WHERE (status = 'paid_no_room'::text)",
  // booking history (owner 26/12/2026): the staff audit trail of one booking, read by entity.
  "CREATE INDEX idx_audit_logs_owner_entity_id ON public.audit_logs USING btree (owner_id, entity_name, entity_id)",
  // 26/12/2026: the booking number shown on the Stripe page (one nullable column on booking_sessions).
  "booking_sessions.booking_reference:text:YES:",
  // v208 (26/12/2026): closed periods on booking_restrictions + each selected extra of an online checkout.
  "booking_restrictions.kind:text:YES:", "booking_restrictions.guest_message:text:YES:", "booking_sessions.extras_breakdown:text:YES:",
].sort();
/** A shape key (see shapeOf) that belongs to table t: its column, constraint, index or trigger — never a function. */
const ofTable = (k: string, t: string) => k.startsWith(`${t}.`) || k.startsWith(`${t}:`) || k.includes(` ON public.${t} USING `) || k.endsWith(`:${t}`);
const NEW_TABLES = ["tv_install_windows", "tv_devices", "tv_device_challenges", "tv_device_sessions2", "tv_profiles", "tv_capability_evidence", "tv_device_events", "tv_lock_watch", "tv_privacy_account_runs", "tv_account_registry", "tv_account_sight", "tv_identity_pepper", "tv_protected_identities"];

// ───────────── the v206 release (schema + scripts), exactly as committed ─────────────
const V206_DIR = mkdtempSync(join(tmpdir(), "corali-v206-"));
execFileSync("sh", ["-c", `git archive ${V206_COMMIT} scripts server/postgres-schema.sql | tar -x -C "${V206_DIR}"`]);
after(() => rmSync(V206_DIR, { recursive: true, force: true }));
const V206 = readFileSync(join(V206_DIR, "server/postgres-schema.sql"), "utf8");
const V207 = readFileSync("server/postgres-schema.sql", "utf8");
const imp = async <T>(p: string): Promise<T> => (await import(pathToFileURL(join(V206_DIR, p)).href)) as T;
// The v206 modules have the same API as today's (typed as such; the behaviour is v206's).
const v206 = {
  migrate: (await imp<{ migrate: typeof migrate }>("scripts/migrate-core.mjs")).migrate,
  identity: await imp<typeof curIdentity>("scripts/tv-identity.mjs"),
  auth: await imp<typeof curAuth>("scripts/tv-device-auth.mjs"),
  agent: await imp<typeof curAgent>("scripts/tv-agent-privacy.mjs"),
  cmd: await imp<typeof curCmd>("scripts/tv-command-core.mjs"),
};
const cur = { migrate, identity: curIdentity, auth: curAuth };
type Code = typeof cur;

// ───────────── database helpers ─────────────
async function database() {
  const pg = new PGlite();
  const c = {
    query: async (sql: string, params?: unknown[]) => {
      if (params === undefined) { const r = await pg.exec(sql); const l = r.at(-1); return { rows: (l?.rows ?? []) as Row[], rowCount: l?.affectedRows ?? 0 }; }
      const r = await pg.query<Row>(sql, params);
      return { rows: r.rows, rowCount: r.affectedRows || r.rows.length };
    },
  };
  const q = (sql: string, p: unknown[] = []) => c.query(sql, p).then((r) => r.rows);
  return { pg, c, q };
}
type DB = Awaited<ReturnType<typeof database>>;
const install = (code: Code | typeof v206, db: DB, schema: string, version: string, failAt: "early" | "middle" | "final" | null = null) => code.migrate(db.c, { schema, ownerId: o, version, failAt });

/** Every table's shape and rows (migration_runs excluded — it is the run log). */
async function snapshot(q: DB["q"]) {
  const tables = (await q(`SELECT relname FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace AND relname<>'migration_runs' ORDER BY 1`)).map((r) => String(r.relname));
  const shape = await shapeOf(q, true);
  const data: Record<string, string[]> = {};
  // Rows are hashed without the C0 columns (C0_COLUMNS, every table listed there): adding a nullable column must not count as
  // a row change, but any change of a value (v206 column) still does.
  for (const t of tables) {
    const drop = C0_COLUMNS[t] ? ` - ARRAY[${C0_COLUMNS[t].map((c) => `'${c}'`).join(",")}]::text[]` : "";
    data[t] = (await q(`SELECT md5((to_jsonb(x)${drop})::text) AS h FROM "${t}" x`)).map((r) => String(r.h)).sort();
  }
  return { tables, shape, data };
}
async function shapeOf(q: DB["q"], noRuns = false) {
  const nr = (col: string) => (noRuns ? ` AND ${col}<>'migration_runs'` : "");
  return [
    ...(await q(`SELECT table_name||'.'||column_name||':'||data_type||':'||is_nullable||':'||COALESCE(column_default,'') AS k FROM information_schema.columns WHERE table_schema='public'${nr("table_name")}`)),
    ...(await q(`SELECT conrelid::regclass::text||':'||conname||':'||pg_get_constraintdef(oid) AS k FROM pg_constraint WHERE connamespace='public'::regnamespace${nr("conrelid::regclass::text")}`)),
    ...(await q(`SELECT indexdef AS k FROM pg_indexes WHERE schemaname='public'${nr("tablename")}`)),
    ...(await q(`SELECT tgname||':'||tgrelid::regclass::text AS k FROM pg_trigger WHERE NOT tgisinternal`)),
    ...(await q(`SELECT p.proname||'('||pg_get_function_identity_arguments(p.oid)||'):'||md5(p.prosrc) AS k FROM pg_proc p WHERE p.pronamespace='public'::regnamespace`)),
  ].map((r) => String(r.k)).sort();
}
const n = async (db: DB, sql: string, p: unknown[] = []) => Number((await db.q(sql, p))[0].n);

// ───────────── fixtures ─────────────
const A = "1b4e28ba-2fa1-4d2a-9f3c-1a2b3c4d5e6f", B = "7d444840-9dc0-41e2-b0a1-0123456789ab";
const keyA = "a1".repeat(32), keyB = "b2".repeat(32);
async function room(db: DB, code: string) {
  const now = Date.now();
  const id = Number((await db.q(`INSERT INTO rooms(owner_id,code,room_type,capacity,active,base_rate_cents,operational_status) VALUES($1,$2,'double',2,1,10000,'clean') RETURNING id`, [o, code]))[0].id);
  const token = `tok-${code}-abcdefghijklmnop`;
  const screen = Number((await db.q(`INSERT INTO tv_screens(owner_id,room_id,token,created_at,active,privacy_clear,privacy_executor,app_version) VALUES($1,$2,$3,$4,1,1,'tv_agent',21) RETURNING id`, [o, id, token, now]))[0].id);
  return { id, screen, token, code };
}
const inTx = async <T>(db: DB, fn: () => Promise<T>) => { await db.c.query("BEGIN"); try { const r = await fn(); await db.c.query("COMMIT"); return r; } catch (e) { await db.c.query("ROLLBACK"); throw e; } };

/** A v206 production-like database: installed by the v206 installer, then used by v206 code (1.20 paired, 1.21 enrolled, a stay, a checkout clearing). */
async function v206WithData() {
  const db = await database();
  await install(v206, db, V206, "v206");
  const now = Date.now();
  const r113 = await room(db, "113"), r112 = await room(db, "112"), r114 = await room(db, "114");
  // 1.20 TV in 113: paired by staff with the code shown on the TV
  const acc = await v206.auth.deviceAccess(db.c, { token: r113.token, cookie: null });
  const req = (await v206.auth.legacyPairingRequest(db.c, { access: acc, userAgent: "Corali TV 1.20", ip: "10.0.0.13", now }))!;
  assert.equal((await v206.auth.approveLegacyPairing(db.c, { owner: o, screenId: r113.screen, code: req.code, staffId: "1", now })).ok, true);
  // 1.21 TV in 112: enrolled with a staff setup code, has a device session
  const e = await inTx(db, () => v206.identity.enrollOnSetup(db.c, { owner: o, screenId: r112.screen, installId: A, deviceKey: keyA, version: 22, now }));
  assert.equal(e.state, "VERIFIED");
  const id = await v206.identity.checkIdentity(db.c, { owner: o, screenId: r112.screen, installId: A, deviceKey: keyA, binding: 1, version: 22, now });
  assert.equal((await v206.auth.createDeviceSession(db.c, { owner: o, identity: id, now })).ok, true);
  // a guest checked out of 114 (the v206 trigger makes the clearing job) and one staying in 112
  await db.q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'CR-OUT','G','2026-11-25','2026-11-30','checked_in',$2,1,0,$3,$3)`, [o, r114.id, now]);
  await db.q(`UPDATE bookings SET status='checked_out',checked_out_at=$1 WHERE reference='CR-OUT'`, [now - 60_000]);
  await db.q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'CR-IN','G','2026-11-29','2026-12-03','checked_in',$2,1,0,$3,$3)`, [o, r112.id, now]);
  // a booking-engine session and a scheduled + a draft campaign (tables C0 adds columns to), so "rows unchanged" means something
  await db.q(`INSERT INTO booking_sessions(owner_id,token,guest_first_name,guest_last_name,guest_email,guest_phone,country,check_in,check_out,room_key,room_subtotal_cents,total_cents,status,recovery_due_at,created_at,updated_at) VALUES($1,'tok-bs-1','A','B','a@example.invalid','+300','GR','2027-06-01','2027-06-04','double',30000,30000,'payment_pending',$2,$2,$2)`, [o, now]);
  await db.q(`INSERT INTO campaigns(owner_id,name,status,scheduled_at,created_at,updated_at) VALUES($1,'Spring','scheduled',$2,$2,$2),($1,'Draft','draft',NULL,$2,$2)`, [o, now]);
  return { db, r113, r112, r114, legacyCookie: `corali_tv_legacy=${req.cookie}` };
}

// A simulated Corali TV 1.22 (P-256 key), as in tests/tv2.test.ts.
function makeTv() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const deviceId = deviceIdOf(spki);
  const signFor = (purpose: string, nonce: string, ts: number, body: unknown = null) => sign("sha256", Buffer.from(signedMessage({ owner: o, origin, deviceId, purpose, nonce, ts, body })), { key: privateKey, dsaEncoding: "der" }).toString("base64");
  return { spki, deviceId, signFor, info: { manufacturer: "HORIZON", model: "43HQ8590U/D", deviceName: "tv", androidRelease: "11", sdkInt: 30, buildFingerprint: "horizon/fw:11/RP1A/100:user/release-keys", appVersion: 23, keySecurity: "TEE" }, caps: { volume_control: { mechanisms: ["audiomanager"], permission: true } } };
}
type Tv = ReturnType<typeof makeTv>;
const nonceFor = async (db: DB, deviceId: string, purpose: string) => ((await tv2.issueChallenge(db.c, { owner: o, deviceId, purpose })) as unknown as { nonce: string }).nonce;
async function tvSession(db: DB, tv: Tv) {
  const nonce = await nonceFor(db, tv.deviceId, "session"); const ts = Date.now();
  return inTx(db, () => tv2.createSession(db.c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("session", nonce, ts) }));
}
/** register in a window → identify → ack → match → approve (current code). */
async function enrollTv2(db: DB, tv: Tv, screenId: number, replace = false) {
  await inTx(db, () => tv2.openWindow(db.c, { owner: o, minutes: 30, maxDevices: 5, by: "1" }));
  const pre = deviceIdOf(Buffer.from(generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ type: "spki", format: "der" })).toString("base64"));
  let nonce = await nonceFor(db, pre, "register"); let ts = Date.now();
  const payload = JSON.stringify({ spki: tv.spki, device: tv.info, caps: tv.caps, attestation: null });
  assert.equal((await inTx(db, () => tv2.register(db.c, { owner: o, origin, payload, challengeId: pre, nonce, ts, sig: tv.signFor("register", nonce, ts, payload), ip: "10.0.0.5" }))).ok, true);
  assert.equal((await inTx(db, () => tv2.requestIdentify(db.c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  nonce = await nonceFor(db, tv.deviceId, "identify-ack"); ts = Date.now();
  assert.equal((await inTx(db, () => tv2.identifyAck(db.c, { owner: o, origin, deviceId: tv.deviceId, nonce, ts, sig: tv.signFor("identify-ack", nonce, ts) }))).ok, true);
  assert.equal((await inTx(db, () => tv2.confirmMatch(db.c, { owner: o, deviceId: tv.deviceId, by: "1" }))).ok, true);
  return inTx(db, () => tv2.approve(db.c, { owner: o, deviceId: tv.deviceId, screenId, replace, by: "1" }));
}
async function upgradeTv2(db: DB, tv: Tv, installId: string, deviceKey: string) {
  const nonce = await nonceFor(db, tv.deviceId, "upgrade"); const ts = Date.now();
  const payload = JSON.stringify({ installId, spki: tv.spki, device: tv.info, caps: tv.caps });
  return inTx(db, () => tv2.upgrade(db.c, { owner: o, origin, installId, deviceKey, payload, nonce, ts, sig: tv.signFor("upgrade", nonce, ts, payload) }));
}

// ───────────── 1. v206 → v207 ─────────────
test("1. v206 DB with data → v207 via migrate-core, twice: idempotent, no v206 row / column / constraint / index / trigger changed, = clean v207", async () => {
  const { db } = await v206WithData();
  // Pre-existing v206 behaviour (not v207): every install backfills tv_screens.power_method of rooms added since the
  // last install (server/postgres-schema.sql:2252 «UPDATE tv_screens … WHERE power_method IS NULL»). Reach v206's own
  // fixed point first, so the comparison isolates what v207 changes.
  const raw = await snapshot(db.q);
  await install(v206, db, V206, "v206");
  const before = await snapshot(db.q);
  assert.deepEqual(Object.keys(before.data).filter((t) => JSON.stringify(before.data[t]) !== JSON.stringify(raw.data[t])), ["tv_screens"], "only the v206 power_method backfill");
  assert.ok(NEW_TABLES.every((t) => !before.tables.includes(t)), "the v206 database has none of the v207 tables");

  await install(cur, db, V207, "v207");
  const once = await snapshot(db.q);
  for (const t of before.tables) if (t !== "schema_data_migrations") assert.deepEqual(once.data[t], before.data[t], `rows of ${t} unchanged`);
  // schema_data_migrations: every v206 row unchanged, and ONE row added — when Stripe refunds started being booked on the
  // folio (lib/stripe-refunds liveKey, recorded once by migrate-core: a refund Stripe made before it is never booked again)
  const sdm = { before: before.data.schema_data_migrations, once: once.data.schema_data_migrations };
  assert.ok(sdm.before.every((h) => sdm.once.includes(h)), "rows of schema_data_migrations unchanged");
  assert.equal(sdm.once.filter((h) => !sdm.before.includes(h)).length, 1, "one row added to schema_data_migrations");
  assert.deepEqual((await db.q(`SELECT key,how FROM schema_data_migrations WHERE key LIKE 'feature:%'`)).map((r) => [r.key, r.how]), [[`feature:stripe-refunds-live:${o}`, "applied"]]);
  assert.deepEqual(once.tables, [...before.tables, ...NEW_TABLES, ...C0_TABLES].sort(), "only the v207 and C0 tables are added");
  for (const t of [...NEW_TABLES, ...C0_TABLES]) assert.deepEqual(once.data[t], [], `${t} starts empty`);
  const added = once.shape.filter((k) => !before.shape.includes(k));
  const removed = before.shape.filter((k) => !once.shape.includes(k));
  assert.deepEqual(removed, [], "no v206 column / constraint / index / trigger / function changed or dropped");
  for (const t of ["booking_sessions", "campaigns"]) assert.ok(before.data[t].length > 0, `the fixture has rows in ${t}`);
  const newTable = (k: string) => [...NEW_TABLES, ...C0_TABLES].some((t) => ofTable(k, t));
  assert.deepEqual(added.filter((k) => !newTable(k)).sort(), C0_EXISTING, "on existing tables exactly the C0 columns + index are added, nothing more or less");

  await install(cur, db, V207, "v207");
  assert.deepEqual(await snapshot(db.q), once, "the second v207 run changes nothing");
  assert.deepEqual((await db.q(`SELECT version,result FROM migration_runs ORDER BY id`)).map((r) => `${r.version}:${r.result}`), ["v206:PASS", "v206:PASS", "v207:PASS", "v207:PASS"]);

  const clean = await database();
  await install(cur, clean, V207, "v207");
  assert.deepEqual(await shapeOf(db.q), await shapeOf(clean.q), "upgraded v206 = clean v207 install (columns, constraints, indexes, triggers, functions)");
  // The schema itself also respects the PG10 rule (no inline CHECK / UNIQUE / REFERENCES in ADD COLUMN IF NOT EXISTS).
  const inline = V207.replace(/--[^\n]*/g, "").split(";").filter((st) => /ADD COLUMN IF NOT EXISTS/i.test(st) && /\b(CHECK|REFERENCES|UNIQUE|PRIMARY KEY)\b/i.test(st));
  assert.deepEqual(inline.map((x) => x.trim().slice(0, 80)), []);
  // v207 only appends to the v206 schema file.
  // (the v207 tables after tv_legacy_pairings + the idempotent reconciliation at the very end)
  // The C0 block sits at the very end (after the reconciliation); split it off and allow only additive DDL there.
  const c0At = V207.indexOf("\n-- C0 (commercial 2027): payment hold lifecycle");
  assert.ok(c0At > 0, "the C0 block is found");
  const head = V207.slice(0, c0At), c0 = V207.slice(c0At + 1);
  // (R23 L1: comment-only notes on the two baselined climate-fee blocks are not schema changes)
  assert.ok(head.replace(/-- R23 L1:[^\n]*\n(?:--[^\n]*\n)*/g, "").replace(/-- v207[\s\S]*?CREATE INDEX IF NOT EXISTS tv_device_events_dev_idx[^\n]*\n/, "").replace(/-- v207: reconciliation[\s\S]*$/, "") === V206, "v207 schema = v206 schema + the v207 blocks only");
  // the reconciliation block itself is unchanged since v207 (pinned by its hash, so nothing can hide in it either)
  const recon = head.slice(head.indexOf("-- v207: reconciliation"));
  assert.equal(createHash("sha256").update(recon).digest("hex"), V207_RECONCILIATION_SHA256, "the v207 reconciliation block is unchanged");
  const c0Statements = c0.replace(/--[^\n]*/g, "").split(";").map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean);
  const c0Allowed = new RegExp(`^(ALTER TABLE (booking_sessions|bookings|campaigns|social_messages|social_posts|pms_staff_users|payment_transactions|tv_screens|tv_messages|room_ac_devices|guest_announcements|booking_restrictions) ADD COLUMN IF NOT EXISTS (${Object.values(C0_COLUMNS).flat().join("|")}) (TEXT|BIGINT)|ALTER TABLE tv_sound_policies ADD COLUMN IF NOT EXISTS min_volume INTEGER|ALTER TABLE door_codes ADD COLUMN IF NOT EXISTS (manual|cleared_at|cleared_by) BIGINT|ALTER TABLE door_codes ADD COLUMN IF NOT EXISTS resend_state TEXT|ALTER TABLE ai_budget ADD COLUMN IF NOT EXISTS (eur_per_usd NUMERIC\\(8,4\\)|eur_rate_set_at BIGINT)|CREATE TABLE IF NOT EXISTS (${C0_TABLES.join("|")}) \\([^;]*\\)|CREATE (UNIQUE )?INDEX IF NOT EXISTS \\w+ ON (booking_sessions|bookings|social_messages|guest_announcements|audit_logs|${C0_TABLES.join("|")}) ?\\([^;]*)$`);
  assert.deepEqual(c0Statements.filter((x) => !c0Allowed.test(x)), [], "the C0 block holds only additive DDL (no UPDATE / DELETE / DROP / trigger / function)");
  // 116 = 115 + the TV minimum volume column (tv_sound_policies.min_volume, owner 13/12/2026)
  // 117 = 116 + the TOTP replay column (pms_staff_users.totp_last_step, review finding 7)
  // 118 = 117 + each room's own price at checkout (booking_sessions.room_prices_json, multi-room money split)
  // 119 = 118 + the checkout session of each room's reservation (bookings.booking_session_id, multi-room money split)
  // 120 = 119 + the index on each reservation's checkout session (idx_bookings_session, review 13)
  // 121 = 120 + when a card hold capture was sent (payment_transactions.capture_sent_at, review 14)
  // 124 = 121 + the TV's current language (tv_screens.system_locale, system_locale_at) + when a booking got its room (bookings.room_assigned_at)
  // 125 = 124 + a reception notice sent to ALL rooms (tv_messages.to_all, 11th review); 126 = + the journey welcome's booking (14th review)
  // 127 = 126 + whose «Do not disturb» it is (tv_screens.dnd_booking_id, 3rd review 17/12/2026)
  // 128 = 127 + when the room's presence sensor last saw someone (room_ac_devices.presence_motion_at, v207.5)
  // 129 = 128 + when it last saw the room empty (room_ac_devices.presence_empty_at, v207.5 review)
  // 131 = 129 + the one-night surcharge table and its index (one_night_surcharges, v207.7)
  // 136 = 131 + the scheduled hotel messages: four nullable columns + one partial index (guest_announcements, v207.7)
  // 159 = 136 + smart locks / door codes (5 tables + 5 indexes) + audit_logs index by booking (booking history) + stripe_refunds with 2 indexes + booking_sessions.booking_reference + guest messages/hotel notifications (3 tables + 2 indexes) + closed periods (2 columns) + extras breakdown (1 column), 26/12/2026
  // 163 = 159 + door codes review (door_codes.manual, cleared_at, cleared_by, resend_state — a C0 table, nullable, no default), 26/12/2026
  // 165 = 163 + «Πληρωμή χωρίς κράτηση» resolutions (unbooked_payment_resolutions: 1 table + 1 index, T6), 27/12/2026
  // 166 = 165 + the online check-in preference fields (checkin_form_settings: 1 table, owner 30/12/2026)
  // 167 = 166 + the booking form access information box (booking_access_settings: 1 table, owner 30/12/2026)
  // 170 = 167 + price / online availability per room type (room_type_settings, room_type_limits + 1 index), owner 02/01/2027
  assert.equal(c0Statements.length, 170, "(+ 1 index on audit_logs, + stripe_refunds with 2 indexes and booking_sessions.booking_reference) 6 + 3 + 2 + 16 + 3 + 8 + 1 + 1 + 1 + 1 + 2 + 2 + 4 columns (+ 1 index on guest_announcements), 2 + 2 + 5 + 4 + 1 + 2 + 2 + 5 + 7 + 4 + 4 + 5 + 2 + 1 tables (one-night surcharge + C0 + §7 AI Gateway + §4/§5 + §3 Economics + Γ+ Guest Identity + S2 assets + S3 attribution + S4 ads + S6 inbox + S5 content studio + S7 analytics + video & reels + subtitles + TV minimum volume + TOTP replay + room prices + booking session + capture sent), 3 + 1 + 4 + 1 + 2 + 3 + 6 + 5 + 3 + 1 + 2 + 1 + 1 indexes (+ booking session index)");
});

// ───────────── 2. rollback v207 → v206 ─────────────
test("2a. rollback: the v206 installer on a v207 DB (with v207 data) succeeds, drops nothing, leaves the v207 tables and rows alone", async () => {
  const x = await v206WithData();
  await install(cur, x.db, V207, "v207");
  const tv = makeTv();
  assert.equal((await enrollTv2(x.db, tv, x.r114.screen)).ok, true);
  const before = await snapshot(x.db.q);
  assert.ok(Object.values(before.data).some((r) => r.length) && before.data.tv_devices.length === 1);
  await install(v206, x.db, V206, "v206-rollback");
  await install(v206, x.db, V206, "v206-rollback");
  assert.deepEqual(await snapshot(x.db.q), before, "nothing dropped or changed (tables, shape, every row incl. v207 tables)");
  assert.deepEqual((await x.db.q(`SELECT result FROM migration_runs ORDER BY id`)).map((r) => r.result), ["PASS", "PASS", "PASS", "PASS"]);
});

/**
 * Everything a 1.20 and a 1.21 TV (and staff) do in v206, as a deterministic trace (random cookies / codes / hashes
 * left out). Run with the v206 code and with the current code on v206, v207 and rolled-back schemas.
 */
async function v206Trace(code: Code | typeof v206, db: DB) {
  const t: unknown[] = [];
  const now = 1_790_000_000_000;
  const r1 = await room(db, "Q1"), r2 = await room(db, "Q2");
  const strip = (a: Row | null) => (a ? { mode: a.mode, installId: a.installId ?? null, screen: a.screenId === r1.screen ? "Q1" : "Q2" } : null);
  // 1.20 in Q1 — LEGACY, pairing code on the TV
  const leg = await code.identity.checkIdentity(db.c, { owner: o, screenId: r1.screen, installId: null, binding: null, deviceKey: null, version: 21, now });
  t.push(["legacy-identity", leg.state, leg.code, mayUseScreen(leg), mayClear(leg)]);
  const a0 = await code.auth.deviceAccess(db.c, { token: r1.token, cookie: null, now });
  t.push(["legacy-unpaired", strip(a0)]);
  const p = (await code.auth.legacyPairingRequest(db.c, { access: a0, userAgent: "ua", ip: "1.2.3.4", now }))!;
  t.push(["pairing-request", p.isNew, /^[0-9]{6}$/.test(p.code)]);
  t.push(["pairing-wrong-code", await code.auth.approveLegacyPairing(db.c, { owner: o, screenId: r1.screen, code: p.code === "000000" ? "000001" : "000000", staffId: "1", now })]);
  t.push(["pairing-approve", await code.auth.approveLegacyPairing(db.c, { owner: o, screenId: r1.screen, code: p.code, staffId: "1", now })]);
  t.push(["legacy-paired", strip(await code.auth.deviceAccess(db.c, { token: r1.token, cookie: `corali_tv_legacy=${p.cookie}`, now }))]);
  t.push(["legacy-copied-link", strip(await code.auth.deviceAccess(db.c, { token: r1.token, cookie: null, now }))]);
  // 1.21 in Q2 — setup code, device key, session, replacement, release
  const e = await inTx(db, () => code.identity.enrollOnSetup(db.c, { owner: o, screenId: r2.screen, installId: A, deviceKey: keyA, version: 22, now }));
  t.push(["enroll", e.state, e.action, e.bindingVersion]);
  const idA = await code.identity.checkIdentity(db.c, { owner: o, screenId: r2.screen, installId: A, binding: 1, deviceKey: keyA, version: 22, now });
  t.push(["verified", idA.state, idA.code, mayClear(idA)]);
  t.push(["forged-key", (await code.identity.checkIdentity(db.c, { owner: o, screenId: r2.screen, installId: A, binding: 1, deviceKey: keyB, version: 22, now })).code]);
  const s = await code.auth.createDeviceSession(db.c, { owner: o, identity: idA, now });
  t.push(["session", s.ok]);
  t.push(["device-access", strip(await code.auth.deviceAccess(db.c, { token: r2.token, cookie: `corali_tv_device=${s.session}`, now }))]);
  t.push(["guest-access", strip(await code.auth.deviceAccess(db.c, { token: r2.token, cookie: "corali_tv2=" + "f".repeat(64), now }))]);
  t.push(["1.20-on-enrolled", (await code.identity.checkIdentity(db.c, { owner: o, screenId: r2.screen, installId: null, binding: null, deviceKey: null, version: 21, now })).code]);
  t.push(["pairing-on-enrolled", await code.auth.approveLegacyPairing(db.c, { owner: o, screenId: r2.screen, code: "123456", staffId: "1", now })]);
  const idB = await code.identity.checkIdentity(db.c, { owner: o, screenId: r2.screen, installId: B, binding: null, deviceKey: keyB, version: 22, now: now + 1 });
  t.push(["other-installation", idB.state, idB.code]);
  const bRow = (await db.q(`SELECT id,status FROM tv_installations WHERE install_id=$1`, [B]))[0];
  t.push(["b-recorded", bRow?.status]);
  t.push(["approve-b", await inTx(db, () => code.identity.approveInstallation(db.c, { owner: o, installationId: Number(bRow.id), staffId: "1", now: now + 2 }))]);
  t.push(["old-session-dead", strip(await code.auth.deviceAccess(db.c, { token: r2.token, cookie: `corali_tv_device=${s.session}`, now: now + 3 }))]);
  t.push(["a-now", (await code.identity.checkIdentity(db.c, { owner: o, screenId: r2.screen, installId: A, binding: 1, deviceKey: keyA, version: 22, now: now + 3 })).code]);
  t.push(["release", await inTx(db, () => code.identity.releaseBinding(db.c, { owner: o, screenId: r2.screen, staffId: "1", now: now + 4 }))]);
  t.push(["after-release", strip(await code.auth.deviceAccess(db.c, { token: r2.token, cookie: null, now: now + 5 }))]);
  const ov = await code.identity.identityOverview(db.c, o);
  t.push(["overview", ov.screens.map((x: Row) => [x.roomCode, x.installShort, x.bindingVersion, x.mismatchCode, Boolean(x.legacy.pairedAt)]), ov.installations.map((x: Row) => [x.installShort, x.status, x.code])]);
  t.push(["risks", await code.identity.identityRisks(db.c, o)]);
  t.push(["screens", await db.q(`SELECT r.code,s.install_id,s.binding_version,s.identity_mismatch_code,s.identity_mismatch_count FROM tv_screens s JOIN rooms r ON r.id=s.room_id ORDER BY r.code`)]);
  t.push(["installations", await db.q(`SELECT install_id,status,status_code,binding_version,enrolled_via FROM tv_installations ORDER BY install_id`)]);
  t.push(["pairings", await db.q(`SELECT status,user_agent FROM tv_legacy_pairings ORDER BY status`)]);
  return t;
}

test("2b. rollback: v206-era flows (1.20 pairing, 1.21 identity, device sessions, staff approve / release) give identical results with v206 code and current code, with and without the v207 tables", async () => {
  const schemas: Record<string, (db: DB) => Promise<void>> = {
    "v206 only": async (db) => { await install(v206, db, V206, "v206"); },
    "v206→v207": async (db) => { await install(v206, db, V206, "v206"); await install(cur, db, V207, "v207"); },
    "v206→v207→v206 rollback": async (db) => { await install(v206, db, V206, "v206"); await install(cur, db, V207, "v207"); await install(v206, db, V206, "v206"); },
  };
  const traces: Record<string, unknown> = {};
  for (const [name, setup] of Object.entries(schemas)) for (const [cn, code] of [["v206 code", v206], ["current code", cur]] as const) {
    const db = await database(); await setup(db);
    traces[`${cn} on ${name}`] = await v206Trace(code, db);
  }
  const ref = traces["v206 code on v206 only"];
  for (const [k, tr] of Object.entries(traces)) assert.deepEqual(tr, ref, `${k} = v206 code on v206`);
  // sanity: the trace really says what v206 promised
  const m = new Map((ref as unknown[][]).map((x) => [x[0], x.slice(1)]));
  assert.deepEqual(m.get("legacy-identity"), ["LEGACY", "NOT_ENROLLED_LEGACY_APP", true, false]);
  assert.deepEqual(m.get("legacy-paired"), [{ mode: "legacy", installId: null, screen: "Q1" }]);
  assert.deepEqual([(m.get("enroll") as unknown[])[0], (m.get("enroll") as unknown[])[2]], ["VERIFIED", 1]);
  assert.deepEqual(m.get("device-access"), [{ mode: "device", installId: A, screen: "Q2" }]);
  assert.deepEqual(m.get("guest-access"), [{ mode: "guest", installId: null, screen: "Q2" }]);
  assert.deepEqual(m.get("old-session-dead"), [{ mode: "guest", installId: null, screen: "Q2" }]);
});

test("2c. rollback with v207 rows: a room bound to 'tv2:<id>' (v207 approve) and a 1.21 TV upgraded to 1.22 — what v206 code does with them", async () => {
  const x = await v206WithData();
  await install(cur, x.db, V207, "v207");
  // v207: a 1.22 TV replaces the paired 1.20 TV in 113; the 1.21 TV in 112 upgrades to 1.22.
  const tvNew = makeTv(), tvUp = makeTv();
  assert.equal((await enrollTv2(x.db, tvNew, x.r113.screen)).ok, true);
  assert.equal((await upgradeTv2(x.db, tvUp, A, keyA)).ok, true);
  const s113 = await tvSession(x.db, tvNew);
  assert.equal(s113.ok, true);
  assert.equal((await curAuth.deviceAccess(x.db.c, { token: x.r113.token, cookie: `corali_tv2=${s113.session}` }))?.mode, "device", "v207: works");
  // A clearing claimed by the 1.22 TV (v207 writes tv_privacy_jobs.install_id = 'tv2:<id>').
  const sc = (await x.db.q(`SELECT binding_version FROM tv_screens WHERE id=$1`, [x.r113.screen]))[0];
  await x.db.q(`INSERT INTO bookings(owner_id,reference,guest_name,check_in,check_out,status,room_id,total_cents,balance_cents,created_at,checked_in_at) VALUES($1,'CR-113','G','2026-11-25','2026-11-30','checked_in',$2,1,0,$3,$3)`, [o, x.r113.id, Date.now()]);
  await x.db.q(`UPDATE bookings SET status='checked_out',checked_out_at=$1 WHERE reference='CR-113'`, [Date.now() - 60_000]);
  const tv2Identity: Parameters<typeof claimAgentJob>[1]["identity"] = { state: "VERIFIED", code: "", installId: `tv2:${tvNew.deviceId}`, binding: Number(sc.binding_version), screenId: x.r113.screen, roomCode: "113" };
  const claim = await claimAgentJob(x.db.c, { owner: o, roomId: x.r113.id, version: 23, identity: tv2Identity });
  assert.ok(claim, "v207: the 1.22 TV got the clearing");
  assert.equal((await x.db.q(`SELECT install_id FROM tv_privacy_jobs WHERE booking_id=(SELECT id FROM bookings WHERE reference='CR-113')`))[0].install_id, `tv2:${tvNew.deviceId}`);

  // ── rollback: v206 installer + v206 code ──
  await install(v206, x.db, V206, "v206-rollback");
  const screens = await x.db.q(`SELECT s.id,r.code,s.install_id FROM tv_screens s JOIN rooms r ON r.id=s.room_id ORDER BY r.code`);
  assert.deepEqual(screens.map((r) => [r.code, String(r.install_id ?? "").slice(0, 4)]), [["112", "tv2:"], ["113", "tv2:"], ["114", ""]]);
  // v206 never crashes on these rows (no SELECT * parsing; install_id only compared as text):
  const acc113 = await v206.auth.deviceAccess(x.db.c, { token: x.r113.token, cookie: `corali_tv2=${s113.session}` });
  assert.equal(acc113?.mode, "guest", "v206: the 1.22 session cookie is unknown → guest (no room data)");
  assert.equal((await v206.auth.deviceAccess(x.db.c, { token: x.r113.token, cookie: x.legacyCookie }))?.mode, "guest", "the old 1.20 pairing of 113 was deleted by v207 approve");
  // 1.22 TVs send «Authorization: CoraliTV2 …», which v206 ignores: no install id with app 23 → INSTALL_ID_MISSING.
  const id22 = await v206.identity.checkIdentity(x.db.c, { owner: o, screenId: x.r113.screen, installId: null, binding: null, deviceKey: null, version: 23 });
  assert.deepEqual([id22.state, id22.code], ["MISMATCH", "INSTALL_ID_MISSING"]);
  // Even a TV put back on 1.21 (same install id + key) is dead in 112: its installation was SUPERSEDED by the upgrade.
  const back121 = await v206.identity.checkIdentity(x.db.c, { owner: o, screenId: x.r112.screen, installId: A, binding: 1, deviceKey: keyA, version: 22 });
  assert.deepEqual([back121.state, back121.code, mayClear(back121)], ["MISMATCH", "INSTALLATION_REVOKED", false]);
  // A 1.20 TV put back in 113 cannot be paired again while the room names the 1.22 device.
  assert.equal((await v206.auth.approveLegacyPairing(x.db.c, { owner: o, screenId: x.r113.screen, code: "123456", staffId: "1" })).error, "ROOM_HAS_VERIFIED_TV");
  // The clearing the 1.22 TV held is never handed to any v206 client and is never READY.
  const job = (await x.db.q(`SELECT status FROM tv_privacy_jobs WHERE booking_id=(SELECT id FROM bookings WHERE reference='CR-113')`))[0];
  assert.notEqual(job.status, "READY");
  // The PMS overview / risks still load; the rooms show a (shortened) 'tv2:' binding.
  const ov = await v206.identity.identityOverview(x.db.c, o);
  assert.deepEqual(ov.screens.map((s: Row) => s.installShort?.slice(0, 4) ?? null), ["tv2:", "tv2:", null]);
  const risks = await v206.identity.identityRisks(x.db.c, o);
  assert.ok(!risks.notEnrolled.includes("113") && !risks.unbound.includes("113"), "KNOWN RISK: v206 does not list a tv2-bound room as «cannot clear» (only as an identity mismatch once a client reports)");
  assert.ok(risks.mismatch.some((m: Row) => m.roomCode === "113"), "…but the INSTALL_ID_MISSING above is a DEVICE_IDENTITY_MISMATCH for staff");
  // Staff recover with v206 tools: release the binding, then a setup code for a 1.21 TV.
  assert.equal((await inTx(x.db, () => v206.identity.releaseBinding(x.db.c, { owner: o, screenId: x.r113.screen, staffId: "1" }))).ok, true);
  const e = await inTx(x.db, () => v206.identity.enrollOnSetup(x.db.c, { owner: o, screenId: x.r113.screen, installId: B, deviceKey: keyB, version: 22 }));
  assert.equal(e.state, "VERIFIED", "a 1.21 TV can be enrolled into the released room");
  // …but v206 never touches tv_devices: the 1.22 device stays ACTIVE on 113 although 113 is now another TV's room.
  assert.deepEqual((await x.db.q(`SELECT status,tv_screen_id FROM tv_devices WHERE device_id=$1`, [tvNew.deviceId])).map((r) => [r.status, Number(r.tv_screen_id)]), [["ACTIVE", x.r113.screen]]);
});

test("2d. roll forward after a rollback: v207 must cope with ACTIVE devices v206 left orphaned (room released / re-enrolled under v206)", async () => {
  const x = await v206WithData();
  await install(cur, x.db, V207, "v207");
  const tvOld = makeTv();
  assert.equal((await enrollTv2(x.db, tvOld, x.r114.screen)).ok, true);
  await install(v206, x.db, V206, "v206-rollback");
  // under v206, staff release 114 (the 1.22 TV cannot work with v206)
  assert.equal((await inTx(x.db, () => v206.identity.releaseBinding(x.db.c, { owner: o, screenId: x.r114.screen, staffId: "1" }))).ok, true);
  // roll forward to v207 and install a new 1.22 TV in 114
  await install(cur, x.db, V207, "v207-again");
  assert.ok(["BINDING_CHANGED", "DEVICE_CLOSED"].includes(String((await tvSession(x.db, tvOld)).error)), "the orphan itself gets nothing (retired by the v207 reconciliation)");
  const tvNew = makeTv();
  let r: Row;
  try { r = await enrollTv2(x.db, tvNew, x.r114.screen); } catch (e) { r = { ok: false, error: String((e as Error).message) }; }
  assert.equal(r.ok, true, `approve of a new 1.22 TV in a room v206 released: ${JSON.stringify(r)}`);
});

test("2e. roll forward after a rollback: a v206 approval of a 1.21 TV in a tv2-bound room leaves the 1.22 device ACTIVE on that room", async () => {
  const x = await v206WithData();
  await install(cur, x.db, V207, "v207");
  const tv = makeTv();
  assert.equal((await enrollTv2(x.db, tv, x.r114.screen)).ok, true);
  await install(v206, x.db, V206, "v206-rollback");
  // 1.21 TV B checks in with 114's token → PENDING installation; staff approve it under v206.
  await v206.identity.checkIdentity(x.db.c, { owner: o, screenId: x.r114.screen, installId: B, binding: null, deviceKey: keyB, version: 22 });
  const b = (await x.db.q(`SELECT id FROM tv_installations WHERE install_id=$1`, [B]))[0];
  assert.equal((await inTx(x.db, () => v206.identity.approveInstallation(x.db.c, { owner: o, installationId: Number(b.id), staffId: "1" }))).ok, true);
  await install(cur, x.db, V207, "v207-again");
  const active = await x.db.q(`SELECT d.device_id FROM tv_devices d JOIN tv_screens s ON s.owner_id=d.owner_id AND s.id=d.tv_screen_id WHERE d.status='ACTIVE' AND s.install_id IS DISTINCT FROM 'tv2:'||d.device_id`);
  assert.deepEqual(active, [], "no ACTIVE device may point at a room it no longer has (the invariant retireTv2 keeps in v207)");
});

// ───────────── 3. TV app 1.20 / 1.21 on v207 ─────────────
test("3. on v207: 1.20 stays LEGACY (pairing code on the TV, never clears), 1.21 identity unchanged, no TV is told to update", async () => {
  const x = await v206WithData();
  await install(cur, x.db, V207, "v207");
  // 1.20 in 113 (paired under v206): still the room's TV page, still LEGACY, never gets a clearing
  assert.equal((await curAuth.deviceAccess(x.db.c, { token: x.r113.token, cookie: x.legacyCookie }))?.mode, "legacy");
  const leg = await curIdentity.checkIdentity(x.db.c, { owner: o, screenId: x.r113.screen, installId: null, binding: null, deviceKey: null, version: 21 });
  assert.deepEqual([leg.state, mayUseScreen(leg), mayClear(leg)], ["LEGACY", true, false]);
  assert.equal(await claimAgentJob(x.db.c, { owner: o, roomId: x.r113.id, version: 21, identity: leg }), null);
  // a new 1.20 TV in 114 (copied link → nothing; pairing code on the TV)
  const a = await curAuth.deviceAccess(x.db.c, { token: x.r114.token, cookie: null });
  assert.equal(a?.mode, "unpaired");
  const p = await curAuth.legacyPairingRequest(x.db.c, { access: a, userAgent: "Corali TV 1.20", ip: "10.0.0.14" });
  assert.match(String(p?.code), /^[0-9]{6}$/);
  assert.equal((await x.db.q(`SELECT count(*)::int AS n FROM tv_legacy_pairings WHERE code=$1 AND status='PENDING'`, [p?.code]))[0].n, 1);
  const leg114 = await curIdentity.checkIdentity(x.db.c, { owner: o, screenId: x.r114.screen, installId: null, binding: null, deviceKey: null, version: 21 });
  assert.equal(mayClear(leg114), false);
  assert.equal(await claimAgentJob(x.db.c, { owner: o, roomId: x.r114.id, version: 21, identity: leg114 }), null, "the v206 checkout clearing of 114 is never handed to a 1.20 app");
  // 1.21 in 112 (enrolled under v206): VERIFIED with the same id + key, its v206 device session still valid
  const id = await curIdentity.checkIdentity(x.db.c, { owner: o, screenId: x.r112.screen, installId: A, binding: 1, deviceKey: keyA, version: 22 });
  assert.deepEqual([id.state, id.code, mayClear(id)], ["VERIFIED", "", true]);
  const sess = await curAuth.createDeviceSession(x.db.c, { owner: o, identity: id });
  assert.equal((await curAuth.deviceAccess(x.db.c, { token: x.r112.token, cookie: `corali_tv_device=${sess.session}` }))?.mode, "device");
  assert.equal(await n(x.db, `SELECT count(*)::int AS n FROM tv_devices`), 0, "v207 creates no device for 1.20 / 1.21 TVs by itself");
  // No TV is told to update: the latest app the PMS hands out is still 1.20 (versionCode 21), identical to v206.
  assert.deepEqual(TV_APP_LATEST, v206.cmd.TV_APP_LATEST, "TV_APP_LATEST unchanged since v206");
  assert.deepEqual([TV_APP_LATEST.versionCode, TV_APP_LATEST.name], [21, "1.20"]);
  assert.equal(APP_UPDATE_APP, v206.cmd.APP_UPDATE_APP);
  for (const v of [21, 22]) assert.ok(v >= TV_APP_LATEST.versionCode, `app ${v}: the PMS answers ALREADY_LATEST (app/api/pms/tv/route.ts), no update button`);
  const route = readFileSync("app/api/pms/tv/route.ts", "utf8");
  assert.match(route, /if \(version >= TV_APP_LATEST\.versionCode\) return Response\.json\(\{ ok: false, error: "ALREADY_LATEST" \}/);
  assert.doesNotMatch(readFileSync("lib/tv-commands.ts", "utf8"), /corali-tv-1\.22|versionCode: 23/, "the APP_UPDATE command never points at the 1.22 APK");
});

// ───────────── 4. atomicity ─────────────
for (const failAt of ["early", "middle", "final"] as const) {
  test(`4. v206 → v207 with a failure injected at the ${failAt} stage: rolled back, the v206 database is exactly as it was; the retry succeeds`, async () => {
    const { db } = await v206WithData();
    const before = await snapshot(db.q);
    await assert.rejects(install(cur, db, V207, "v207", failAt), new RegExp(`INJECTED_FAILURE_${failAt.toUpperCase()}`));
    assert.deepEqual(await snapshot(db.q), before, "no v207 table / column / index and no row change stayed");
    for (const t of NEW_TABLES) assert.equal((await db.q(`SELECT to_regclass($1)::text AS r`, [`public.${t}`]))[0].r, null, `${t} not created`);
    const last = (await db.q(`SELECT version,result FROM migration_runs ORDER BY id DESC LIMIT 1`))[0];
    assert.deepEqual([last.version, last.result], ["v207", "FAILED"]);
    // v206 code keeps working on it (1.21 TV in 112 still VERIFIED)
    assert.equal((await v206.identity.checkIdentity(db.c, { owner: o, screenId: (await db.q(`SELECT s.id FROM tv_screens s JOIN rooms r ON r.id=s.room_id WHERE r.code='112'`))[0].id, installId: A, binding: 1, deviceKey: keyA, version: 22 })).state, "VERIFIED");
    await install(cur, db, V207, "v207");
    for (const t of NEW_TABLES) assert.notEqual((await db.q(`SELECT to_regclass($1)::text AS r`, [`public.${t}`]))[0].r, null);
  });
}

test("4b. a real SQL error inside the v207 schema block (after some v207 tables were created) rolls everything back", async () => {
  const { db } = await v206WithData();
  const before = await snapshot(db.q);
  const broken = V207.replace("CREATE TABLE IF NOT EXISTS tv_profiles (", "SELECT 1/0;\nCREATE TABLE IF NOT EXISTS tv_profiles (");
  assert.notEqual(broken, V207);
  await assert.rejects(install(cur, db, broken, "v207"), /division by zero/);
  assert.deepEqual(await snapshot(db.q), before);
  assert.equal((await db.q(`SELECT to_regclass('public.tv_devices')::text AS r`))[0].r, null, "tv_devices (created before the error) is gone");
});
