// Route contract tests for the Social / Marketing / video pages: the REAL exported handlers, in-process, against the
// REAL schema (PGlite), with real sessions (tests/helpers-marketing-contract.ts). Each flow checks that the answer has
// every field its page reads (tests/helpers-marketing-contract-list.ts), on success and on the main errors — the bug
// class where a route and its page each pass their own unit tests but disagree on the response shape.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, missing, OWNER, route, startContractDb, type Answer, type ContractDb, type Staff } from "./helpers-marketing-contract.ts";
import { CONTRACTS, ELEMENT_READS } from "./helpers-marketing-contract-list.ts";

const FFMPEG = ["/usr/bin/ffmpeg", process.env.FFMPEG_PATH ?? ""].find((p) => p && existsSync(p)) ?? "";

let db: ContractDb;
let owner: Staff, manager: Staff, reception: Staff, readonly: Staff;
let work: string;
type H = Record<string, (r: Request, c?: unknown) => Promise<Response>>;
const R: Record<string, H> = {};

/** Every field the contract lists (or the given list) is present in the answer. */
function hasAll(a: Answer, fields: readonly string[], label: string) {
  assert.deepEqual(missing(a.body, fields), [], `${label}: fields the page reads are missing (status ${a.status}, body keys ${Object.keys(a.body).join(",")})`);
}
function okContract(a: Answer, key: keyof typeof CONTRACTS, label = String(key)) {
  assert.equal(a.status, 200, `${label}: ${a.text.slice(0, 400)}`);
  assert.equal(a.body.ok, true, label);
  hasAll(a, CONTRACTS[key].reads.filter((f) => !OPTIONAL_PER_ACTION.has(f)), label);
}
/** Fields only some actions return (checked in the action's own test). */
const OPTIONAL_PER_ACTION = new Set(["decision.outcome", "recipe.id", "recipe.version", "recipe.recipe", "ids", "overlays", "subtitles", "srt", "status", "token", "chunkBytes", "id", "detail.lead.id", "detail.lead.status", "detail.messages", "detail.history", "detail.suggestions"]);
function errContract(a: Answer, key: keyof typeof CONTRACTS, status: number, code: string, label = `${String(key)} ${code}`) {
  assert.equal(a.status, status, `${label}: ${a.text.slice(0, 400)}`);
  assert.equal(a.body.ok, false, label);
  assert.equal(a.body.error, code, label);
}
function element(list: unknown, fields: readonly string[], label: string) {
  assert.ok(Array.isArray(list) && list.length > 0, `${label}: the list is empty`);
  assert.deepEqual(missing(list[0] as Record<string, unknown>, fields), [], `${label}: element fields the page reads are missing`);
}

before(async () => {
  db = await startContractDb();
  owner = await db.staff("owner");
  manager = await db.staff("admin"); // the Manager: drafts, does not approve or spend
  reception = await db.staff("reception");
  readonly = await db.staff("readonly");
  work = mkdtempSync(join(tmpdir(), "corali-mk-contract-files-"));
  for (const p of ["campaigns", "campaigns/guests", "campaigns/image", "marketing/links", "marketing/assets", "marketing/video-upload", "marketing/studio", "marketing/video", "marketing/transcribe/settings", "marketing/ads", "marketing/inbox", "marketing/analytics", "social"]) {
    R[p] = await route<H>(`app/api/pms/${p}/route.ts`);
  }
});
after(async () => { await db?.stop(); rmSync(work, { recursive: true, force: true }); });

const rights = { creator: "Corali", source: "Δική μας λήψη", licence: "Ιδιοκτησία ξενοδοχείου", licenceExpiresAt: null, peoplePictured: "no", consentRef: "", attested: true };
let imageId = 0;

test("assets: register an image, list, confirm rights — every field the assets page reads", { skip: !FFMPEG && "no ffmpeg" }, async () => {
  const jpg = join(work, "photo.jpg");
  execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=1080x1080", "-frames:v", "1", "-q:v", "8", jpg]);
  const dataUrl = `data:image/jpeg;base64,${readFileSync(jpg).toString("base64")}`;

  // signed out / no permission: the codes the page maps
  errContract(await call(R["marketing/assets"].GET, null), "assets.list", 401, "UNAUTHENTICATED");
  const reg = await call(R["marketing/assets"].POST, owner, { json: { action: "register", title: "Πισίνα", dataUrl } });
  okContract(reg, "assets.action", "assets register");
  element(reg.body.assets, ELEMENT_READS.asset, "assets register → assets[0]");
  imageId = Number((reg.body.assets as { id: number }[])[0].id);

  const list = await call(R["marketing/assets"].GET, owner);
  okContract(list, "assets.list");
  element(list.body.assets, ELEMENT_READS.asset, "assets list → assets[0]");
  assert.ok(Array.isArray(list.body.blockedSocialPostIds));

  const conf = await call(R["marketing/assets"].POST, owner, { json: { action: "confirm", id: imageId, ...rights } });
  okContract(conf, "assets.action", "assets confirm");
  assert.equal((conf.body.assets as { id: number; usable: boolean }[]).find((a) => a.id === imageId)?.usable, true);

  // a bad file: error code the page maps (ma.err.* or VIDEO_ERROR_TEXT)
  const bad = await call(R["marketing/assets"].POST, owner, { json: { action: "register", title: "x", dataUrl: "data:image/jpeg;base64,AAAA" } });
  assert.equal(bad.body.ok, false);
  assert.match(String(bad.body.error), /^[A-Z_]+$/);
});

let videoId = 0;
test("video upload: start → chunk → finish — token, chunkBytes, received, id", { skip: !FFMPEG && "no ffmpeg" }, async () => {
  const mp4 = join(work, "clip.mp4");
  execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=4", "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", mp4]);
  const bytes = readFileSync(mp4);
  const start = await call(R["marketing/video-upload"].POST, owner, { json: { action: "start", kind: "video", title: "Παραλία", size: bytes.length } });
  okContract(start, "video-upload.post", "upload start");
  hasAll(start, ["token", "chunkBytes"], "upload start");
  const token = String(start.body.token), chunk = Number(start.body.chunkBytes);
  assert.ok(chunk > 0);

  // a wrong offset: OFFSET_MISMATCH with the server's offset in errors[0] (the page resumes from it)
  const wrong = await call(R["marketing/video-upload"].PUT, owner, { method: "PUT", body: bytes.subarray(0, 10), headers: { "content-type": "application/octet-stream", "x-upload-token": token, "x-upload-offset": "5" } });
  assert.equal(wrong.body.error, "OFFSET_MISMATCH", wrong.text);
  hasAll(wrong, CONTRACTS["video-upload.put"].errorReads, "OFFSET_MISMATCH");
  assert.equal(Number((wrong.body.errors as unknown[])[0]), 0);

  let offset = 0;
  while (offset < bytes.length) {
    const part = bytes.subarray(offset, Math.min(bytes.length, offset + chunk));
    const put = await call(R["marketing/video-upload"].PUT, owner, { method: "PUT", body: part, headers: { "content-type": "application/octet-stream", "x-upload-token": token, "x-upload-offset": String(offset) } });
    okContract(put, "video-upload.put", "upload chunk");
    offset = Number(put.body.received);
  }
  const fin = await call(R["marketing/video-upload"].POST, owner, { json: { action: "finish", token } });
  okContract(fin, "video-upload.post", "upload finish");
  hasAll(fin, ["id"], "upload finish");
  videoId = Number(fin.body.id);
  const conf = await call(R["marketing/assets"].POST, owner, { json: { action: "confirm", id: videoId, ...rights } });
  okContract(conf, "assets.action", "video confirm");
});

test("content studio: draft → submit → owner decision — state, items and decision the studio page reads", { skip: !FFMPEG && "no ffmpeg" }, async () => {
  assert.ok(imageId > 0, "needs the asset test");
  const deny = await call(R["marketing/studio"].POST, readonly, { json: { action: "generate", formats: ["facebook_feed"], languages: ["el"], market: "GR", topic: "general", mode: "fallback" } });
  errContract(deny, "studio.post", 403, "FORBIDDEN");

  // A connected (test) Facebook page, as Integrations → Meta stores it; only the page id matters to the studio.
  await db.query(`INSERT INTO provider_connections(owner_id,provider_key,active,status,settings_json,secrets_encrypted,updated_by,updated_at) VALUES($1,'meta',1,'configured',$2,'',$3,$4)
    ON CONFLICT (owner_id,provider_key) DO UPDATE SET active=1, settings_json=EXCLUDED.settings_json`, [OWNER, JSON.stringify({ pageId: "100200300", testPage: true }), "contract", Date.now()]);
  const date = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  const gen = await call(R["marketing/studio"].POST, manager, { json: { action: "generate", formats: ["facebook_feed"], languages: ["el"], market: "GR", topic: "general", assetId: imageId, date, time: "10:00", mode: "fallback" } });
  okContract(gen, "studio.post", "studio generate");
  element(gen.body.items, ELEMENT_READS.studioItem, "studio generate → items[0]");
  assert.ok(Array.isArray(gen.body.ids) && (gen.body.ids as number[]).length === 1);
  // music tracks are not post media: the Generator's asset list matches the page's first render
  assert.ok((gen.body.assets as { kind: string }[]).every((a) => a.kind !== "audio"));
  const itemId = (gen.body.ids as number[])[0];

  // A draft that does not pass its checks: error + problems, the two things the page shows (both mapped to Greek).
  const loose = await call(R["marketing/studio"].POST, manager, { json: { action: "generate", formats: ["facebook_feed"], languages: ["el"], market: "GR", topic: "general", mode: "fallback" } });
  okContract(loose, "studio.post", "studio generate (unscheduled)");
  const refused = await call(R["marketing/studio"].POST, manager, { json: { action: "submit", id: (loose.body.ids as number[])[0] } });
  errContract(refused, "studio.post", refused.status, "CHECKS_FAILED");
  hasAll(refused, CONTRACTS["studio.post"].errorReads, "studio submit refused");
  assert.ok((refused.body.problems as string[]).includes("NO_SCHEDULE"));

  const sub = await call(R["marketing/studio"].POST, manager, { json: { action: "submit", id: itemId } });
  okContract(sub, "studio.post", "studio submit");
  const it = (sub.body.items as { id: number; status: string; hash: string }[]).find((x) => x.id === itemId)!;
  assert.equal(it.status, "pending_approval");

  // the Manager may not decide; the owner may
  const no = await call(R["marketing/studio"].POST, manager, { json: { action: "decide", id: itemId, approve: true, hash: it.hash, viewedAt: Number(sub.body.viewedAt), idempotencyKey: "contract-decide-0001" } });
  errContract(no, "studio.post", 403, "FORBIDDEN");
  const dec = await call(R["marketing/studio"].POST, owner, { json: { action: "decide", id: itemId, approve: false, reason: "Όχι τώρα", hash: it.hash, viewedAt: Number(sub.body.viewedAt), idempotencyKey: "contract-decide-0002" } });
  okContract(dec, "studio.post", "studio decide");
  hasAll(dec, ["decision.outcome"], "studio decide");
  assert.equal((dec.body.decision as { outcome: string }).outcome, "rejected");
});

test("video editor: create project → render request → status — recipe, job and state the editor reads", { skip: !FFMPEG && "no ffmpeg" }, async () => {
  assert.ok(videoId > 0, "needs the upload test");
  const get = await call(R["marketing/video"].GET, manager);
  okContract(get, "video.get");
  errContract(await call(R["marketing/video"].GET, null), "video.get", 401, "UNAUTHENTICATED");

  const recipe = { platform: "instagram_reel", clips: [{ assetId: videoId, in: 0, out: 4 }], aspect: "9:16", overlays: [], subtitles: { mode: "off", segments: [] } };
  const bad = await call(R["marketing/video"].POST, manager, { json: { action: "save_recipe", title: "x", recipe: { ...recipe, aspect: "16:9" } } });
  errContract(bad, "video.post", 400, "INVALID_RECIPE");
  hasAll(bad, CONTRACTS["video.post"].errorReads, "INVALID_RECIPE");

  const saved = await call(R["marketing/video"].POST, manager, { json: { action: "save_recipe", title: "Reel", recipe } });
  okContract(saved, "video.post", "save_recipe");
  hasAll(saved, ["recipe.id", "recipe.version", "recipe.recipe"], "save_recipe");
  element(saved.body.recipes, ELEMENT_READS.videoRecipe, "save_recipe → recipes[0]");
  const id = Number((saved.body.recipe as { id: number }).id);

  const prev = await call(R["marketing/video"].POST, manager, { json: { action: "preview", id } });
  okContract(prev, "video.post", "preview");
  element(prev.body.jobs, ELEMENT_READS.videoJob, "preview → jobs[0]");

  // the editor polls GET while a job is queued / running: the job and its status are there
  const poll = await call(R["marketing/video"].GET, manager);
  okContract(poll, "video.get", "poll");
  const job = (poll.body.jobs as { recipeId: number; status: string; kind: string }[]).find((j) => j.recipeId === id);
  assert.ok(job && ["queued", "running", "done", "failed"].includes(job.status) && job.kind === "preview", JSON.stringify(job));

  // submit without a linked content item: a code the editor maps (no generic FAILED)
  const sub = await call(R["marketing/video"].POST, manager, { json: { action: "submit", id } });
  errContract(sub, "video.post", 400, "NO_CONTENT_ITEM");
  // ai_captions: the new caption items come back as captionItems; «items» stays the editor state (content items to link)
  const cap = await call(R["marketing/video"].POST, manager, { json: { action: "ai_captions", id, description: "Παραλία Πίσω Λιβάδι", languages: ["el", "en"], mode: "fallback" } });
  okContract(cap, "video.post", "ai_captions");
  hasAll(cap, ["ids", "captionItems"], "ai_captions");
  const capIds = cap.body.ids as number[];
  assert.ok(capIds.length >= 1);
  assert.deepEqual((cap.body.captionItems as { id: number }[]).map((x) => x.id).sort(), [...capIds].sort());
  const stateItems = (await call(R["marketing/video"].GET, manager)).body.items as { id: number }[];
  assert.deepEqual((cap.body.items as { id: number }[]).map((x) => x.id), stateItems.map((x) => x.id), "items is the full editor state, not only the new captions");
  element(cap.body.items, ["id", "format", "language", "caption", "status", "assetId"], "ai_captions → items[0] (editor state)");
  const srt = await call(R["marketing/video"].POST, manager, { json: { action: "srt", id } });
  okContract(srt, "video.post", "srt");
  hasAll(srt, ["srt"], "srt");
});

test("transcription settings: the API key is stored but never returned; owner (marketing.spend) only", async () => {
  const KEY = "sk-contract-test-0123456789abcdefSECRET";
  const put = await call(R["marketing/transcribe/settings"].PUT, owner, { method: "PUT", json: { enabled: false, provider: "openai", endpointHost: "api.openai.com", capCents: 500, priceMicrosPerMin: 6000, apiKey: KEY } });
  okContract(put, "transcribe-settings.put");
  assert.equal((put.body.settings as { keyConfigured: boolean }).keyConfigured, true);
  assert.ok(!put.text.includes(KEY) && !put.text.includes("SECRET"), "the key is never in the answer");
  assert.ok(!("apiKey" in (put.body.settings as object)));

  const get = await call(R["marketing/transcribe/settings"].GET, owner);
  assert.equal(get.status, 200);
  hasAll(get, CONTRACTS["transcribe-settings.put"].reads, "settings GET");
  assert.ok(!get.text.includes(KEY));
  const audit = await db.query(`SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE COALESCE(payload_before::text,'')||COALESCE(payload_after::text,'') LIKE $1)::int leaked FROM audit_logs WHERE owner_id=$2 AND entity_name='marketing_transcribe_settings'`, [`%${KEY}%`, OWNER]);
  assert.ok(Number(audit.rows[0].n) >= 1, "the change is audited");
  assert.equal(Number(audit.rows[0].leaked), 0, "the key is not in the audit log");

  errContract(await call(R["marketing/transcribe/settings"].PUT, reception, { method: "PUT", json: { capCents: 1 } }), "transcribe-settings.put", 403, "FORBIDDEN");
  errContract(await call(R["marketing/transcribe/settings"].PUT, owner, { method: "PUT", json: { apiKey: 5 } }), "transcribe-settings.put", 400, "INVALID_INPUT");
});

test("ads in sandbox: settings (ok, result, state; token never returned) + proposal refusals the ads page maps", { skip: !FFMPEG && "no ffmpeg" }, async () => {
  const TOKEN = "EAAcontractSandboxToken0123456789";
  const s = await call(R["marketing/ads"].POST, owner, { json: { action: "settings", adAccountId: "act_1234567", pageId: "1234567", sandbox: true, token: TOKEN, dailyLimitCents: 5000, nearLimitPercent: 80 } });
  okContract(s, "ads.post", "ads settings");
  assert.ok(!s.text.includes(TOKEN), "the ads token is never in the answer");

  const d = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const proposal = {
    action: "propose", name: "Καλοκαίρι contract", objective: "OUTCOME_TRAFFIC", stayFrom: d(30), stayTo: d(37), runFrom: d(2), runUntil: d(20),
    audience: { countries: ["GR"], ageMin: 25, ageMax: 60, languages: [] }, roomTypes: ["double"], dailyBudgetCents: 1000, lifetimeBudgetCents: 10000, measurement: "cid_clicks_bookings",
    creative: { assetId: imageId || 1, headline: "Πάρος", primaryText: "Διακοπές στην Πάρο με θέα θάλασσα.", cta: "BOOK_TRAVEL", lang: "el" },
  };
  const above = await call(R["marketing/ads"].POST, manager, { json: { ...proposal, dailyBudgetCents: 20000 } });
  errContract(above, "ads.post", 400, "DAILY_ABOVE_LIFETIME");
  hasAll(above, CONTRACTS["ads.post"].errorReads, "DAILY_ABOVE_LIFETIME");
  const p = await call(R["marketing/ads"].POST, manager, { json: proposal });
  // No rooms / rates in this database, so the landing-page check refuses the proposal: the code AND every problem
  // must be ones the ads page maps (BOOKING_CLOSED / SOLD_OUT were shown raw before this audit).
  errContract(p, "ads.post", p.status, "LANDING_UNAVAILABLE");
  hasAll(p, CONTRACTS["ads.post"].errorReads, "ads propose refused");
  const adsUi = readFileSync(join(import.meta.dirname, "../app/pms/marketing/ads/ads-tools.tsx"), "utf8");
  for (const c of [String(p.body.error), ...(p.body.problems as string[])]) assert.match(adsUi, new RegExp(`\\b${c}:`), `ads page maps ${c}`);
  errContract(await call(R["marketing/ads"].POST, readonly, { json: { action: "run" } }), "ads.post", 403, "FORBIDDEN");
});

test("inbox: list → lead detail (reply draft) → discard / status — every field the inbox page reads", async () => {
  const now = Date.now();
  const ins = await db.query(`INSERT INTO social_messages(owner_id,platform,sender_id,sender_name,direction,body,external_id,status,created_at) VALUES($1,'facebook','psid-contract','Maria','in',$2,'m-contract-1','new',$3) RETURNING id`,
    [OWNER, "Γεια σας, έχετε διαθέσιμο δωμάτιο για 2 άτομα τον Ιούλιο;", now]);
  const { afterInboundMessage } = await import("../lib/marketing/inbox-service.ts");
  const res = await afterInboundMessage(OWNER, Number(ins.rows[0].id));
  assert.ok(res && res.leadId > 0, "the inbound message became a lead");

  const list = await call(R["marketing/inbox"].GET, reception);
  assert.equal(list.status, 200, list.text);
  hasAll(list, CONTRACTS["inbox.post"].reads, "inbox GET (initial state)");
  element(list.body.leads, ELEMENT_READS.lead, "inbox leads[0]");

  const det = await call(R["marketing/inbox"].GET, reception, { url: `/api/pms/marketing/inbox?lead=${res!.leadId}` });
  okContract(det, "inbox.get", "lead detail");
  hasAll(det, ["detail.lead.id", "detail.lead.status", "detail.messages", "detail.history", "detail.suggestions"], "lead detail");
  const detail = det.body.detail as { messages: unknown[]; history: unknown[]; suggestions: { id: number; status: string; draft: string }[] };
  element(detail.messages, ELEMENT_READS.leadMessage, "detail.messages[0]");
  element(detail.history, ELEMENT_READS.leadHistory, "detail.history[0]");
  element(detail.suggestions, ELEMENT_READS.suggestion, "detail.suggestions[0] (the reply draft)");
  errContract(await call(R["marketing/inbox"].GET, reception, { url: "/api/pms/marketing/inbox?lead=999999" }), "inbox.get", 404, "NOT_FOUND");

  const sug = detail.suggestions[detail.suggestions.length - 1];
  const dis = await call(R["marketing/inbox"].POST, reception, { json: { action: "discard", suggestionId: sug.id } });
  okContract(dis, "inbox.post", "discard");
  const st = await call(R["marketing/inbox"].POST, reception, { json: { action: "status", leadId: res!.leadId, to: "lost", note: "" } });
  okContract(st, "inbox.post", "status");
  errContract(await call(R["marketing/inbox"].POST, readonly, { json: { action: "discard", suggestionId: sug.id } }), "inbox.post", 403, "FORBIDDEN");
  errContract(await call(R["marketing/inbox"].POST, reception, { json: { action: "discard" } }), "inbox.post", 400, "INVALID_INPUT");
});

test("marketing dashboard: GET analytics has every key the dashboard page reads", async () => {
  const a = await call(R["marketing/analytics"].GET, owner);
  okContract(a, "analytics.get", "dashboard");
  // Built in the staff UI language (pms_lang cookie), as the page does: a pending item makes the texts visible.
  const date = new Date(Date.now() + 6 * 86_400_000).toISOString().slice(0, 10);
  const gen = await call(R["marketing/studio"].POST, manager, { json: { action: "generate", formats: ["facebook_feed"], languages: ["el"], market: "GR", topic: "beach", assetId: imageId || null, date, time: "11:00", mode: "fallback" } });
  okContract(gen, "studio.post", "dashboard: draft");
  okContract(await call(R["marketing/studio"].POST, manager, { json: { action: "submit", id: (gen.body.ids as number[])[0] } }), "studio.post", "dashboard: submit");
  const el = await call(R["marketing/analytics"].GET, owner, { cookies: { pms_lang: "el" } });
  const en = await call(R["marketing/analytics"].GET, owner, { cookies: { pms_lang: "en" } });
  okContract(el, "analytics.get", "dashboard el"); okContract(en, "analytics.get", "dashboard en");
  assert.ok(JSON.stringify(el.body.approvals).length > 2, "a pending approval is listed");
  assert.notEqual(JSON.stringify(en.body.approvals), JSON.stringify(el.body.approvals), "the English dashboard is not the Greek one");
  assert.ok(!/[α-ωΑ-Ω]{4,}/.test(JSON.stringify(en.body.approvals).replace(/"(caption|title|preview|text|summary)":"[^"]*"/g, "")), "no Greek labels in the English dashboard");
  errContract(await call(R["marketing/analytics"].GET, null), "analytics.get", 401, "UNAUTHENTICATED");
  const p = await call(R["marketing/analytics"].POST, readonly, { json: { action: "weekly_review" } });
  errContract(p, "analytics.post", 403, "FORBIDDEN");
});

test("social: draft → submit → approve; approval needs marketing.approve (the page now hides the button otherwise)", async () => {
  const at = Date.now() + 3 * 86_400_000;
  const c = await call(R.social.POST, manager, { json: { action: "create", caption: "Καλημέρα από την Πάρο", imageUrl: "", linkUrl: "", channels: ["facebook"], scheduledAt: at } });
  okContract(c, "social.post", "social create");
  element(c.body.posts, ELEMENT_READS.socialPost, "social posts[0]");
  const id = Number((c.body.posts as { id: number }[])[0].id);
  okContract(await call(R.social.POST, manager, { json: { action: "submit", id } }), "social.post", "social submit");
  // the Manager has integrations.write but not marketing.approve
  errContract(await call(R.social.POST, manager, { json: { action: "approve", id } }), "social.post", 403, "FORBIDDEN");
  const ap = await call(R.social.POST, owner, { json: { action: "approve", id } });
  okContract(ap, "social.post", "social approve");
  assert.equal((ap.body.posts as { id: number; status: string }[]).find((x) => x.id === id)?.status, "approved");
  // a request from another site: 403 FORBIDDEN (was a 400 «save failed»)
  const cross = await call(R.social.POST, owner, { json: { action: "submit", id }, headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" } });
  errContract(cross, "social.post", 403, "FORBIDDEN");
});

test("bulk messages (campaigns): state, draft save → id, guest list — every field the campaigns pages read", async () => {
  const g = await call(R.campaigns.GET, manager);
  okContract(g, "campaigns.get");
  const save = await call(R.campaigns.POST, manager, { json: { action: "save", campaign: { name: "Καλοκαίρι", sendEmail: true, sendWhatsapp: false, audience: {}, content: { el: { subject: "Γεια", body: "Καλοκαίρι στην Πάρο {name}" } } } } });
  okContract(save, "campaigns.post", "campaign save");
  assert.ok(Number(save.body.id) > 0, "the page keeps the new draft's id");
  errContract(await call(R.campaigns.POST, readonly, { json: { action: "remove", id: Number(save.body.id) } }), "campaigns.post", 403, "FORBIDDEN");
  errContract(await call(R.campaigns.POST, manager, { json: { action: "remove", id: 999999 } }), "campaigns.post", 400, "NOT_DRAFT") // an unknown id is "not a draft"; both codes have a text;
  const cross = await call(R.campaigns.POST, manager, { json: { action: "remove", id: Number(save.body.id) }, headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" } });
  errContract(cross, "campaigns.post", 403, "FORBIDDEN");
  const list = await call(R["campaigns/guests"].GET, manager, { url: "/api/pms/campaigns/guests?q=" });
  okContract(list, "campaigns-guests.get", "guest list");
});

test("campaign photo: looked up by the signed-in user's owner, not the server's PMS_OWNER_ID", async () => {
  const now = Date.now(), pixel = readFileSync(join(work, "photo.jpg")).toString("base64");
  const ins = async (ownerId: string) => Number((await db.query(`INSERT INTO campaigns(owner_id,name,image_data,created_at,updated_at) VALUES($1,'Φωτό',$2,$3,$3) RETURNING id`, [ownerId, pixel, now])).rows[0].id);
  const theirs = await ins("hotel-other"), ours = await ins(OWNER);
  // the lookup is scoped by the owner it is given (it used to read PMS_OWNER_ID whoever asked)
  const { campaignImage } = await import("../lib/campaigns.ts");
  assert.ok(await campaignImage("hotel-other", theirs));
  assert.equal(await campaignImage(OWNER, theirs), null);
  assert.equal(await campaignImage("hotel-other", ours), null);
  // the PMS preview passes the session's owner
  const img = (as: Staff | null, id: number) => call(R["campaigns/image"].GET, as, { url: `/api/pms/campaigns/image?id=${id}` });
  const mine = await img(owner, ours);
  assert.equal(mine.status, 200); assert.equal(mine.headers.get("content-type"), "image/jpeg");
  assert.equal((await img(owner, theirs)).status, 404, "never another owner's photo");
  assert.equal((await img(null, ours)).status, 401);
  assert.match(readFileSync(join(import.meta.dirname, "../app/api/pms/campaigns/image/route.ts"), "utf8"), /campaignImage\(u\.ownerId,/);
});

test("booking link: a stale availability check answers 409 with STALE_AVAILABILITY in check.problems (the page has its text)", async (t) => {
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const body = { checkIn: day(40), checkOut: day(43), adults: 2, lang: "el", cid: "opp-contract", utm: { source: "instagram", medium: "social", campaign: "opp-contract" } };
  const fresh = await call(R["marketing/links"].POST, manager, { json: body });
  assert.equal(fresh.status, 409, fresh.text);
  hasAll(fresh, ["check.problems", "check.checkedAt", "validUntil"], "links 409");
  assert.ok(!(fresh.body.check as { problems: string[] }).problems.includes("STALE_AVAILABILITY"));
  // The session must outlive the fast clock below.
  await db.query(`UPDATE pms_sessions SET expires_at=$1, last_seen_at=$1 WHERE staff_user_id=$2`, [Date.now() + 400 * 86_400_000, manager.id]);
  // Every clock read moves 20 minutes on: the engine's answer is older than the 15-minute window when it is judged.
  const real = Date.now.bind(Date); let tick = 0;
  t.mock.method(Date, "now", () => real() + (tick++) * 20 * 60_000);
  const stale = await call(R["marketing/links"].POST, manager, { json: body });
  t.mock.restoreAll();
  assert.equal(stale.status, 409, stale.text);
  const check = stale.body.check as { ok: boolean; problems: string[] };
  assert.equal(check.ok, false);
  assert.ok(check.problems.includes("STALE_AVAILABILITY"), JSON.stringify(check));
  const ui = readFileSync(join(import.meta.dirname, "../app/pms/marketing/opportunities/tools.tsx"), "utf8");
  for (const p of check.problems) assert.match(ui, new RegExp(`\\b${p}:`), `the link builder has a text for ${p}`);
  // alone (the other problems take precedence in the message), staleness has its own guest / staff message too
  const { linkMessage } = await import("../lib/marketing/booking-links-core.ts");
  assert.match(linkMessage(["STALE_AVAILABILITY"], "el"), /Ελέγξτε ξανά/);
  assert.match(linkMessage(["STALE_AVAILABILITY"], "en"), /Check again/);
});
