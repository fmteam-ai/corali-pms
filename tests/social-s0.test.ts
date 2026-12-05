// C0.6 (commercial 2027, Social S0): bulk messages need the owner's approval of the exact content (R1), a message
// whose outcome is unknown is never sent twice (R2), and the review request does not filter by rating (R5).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { campaignApprovalHash } from "../scripts/campaign-core.mjs";
import { runCampaigns } from "../scripts/campaign-worker.mjs";

const o = "hotel-corali";
type Row = Record<string, unknown>;

async function setup() {
  const d = new PGlite();
  await d.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await d.query(sql, params); return { rows: r.rows as Row[], rowCount: r.affectedRows || r.rows.length }; } } as unknown as Parameters<typeof runCampaigns>[0]["pool"];
  const sent: string[] = [];
  const run = (now = Date.now()) => runCampaigns({ pool, owner: o, secret: "s", origin: "https://x", email: async (to: string) => { sent.push(to); return "id"; }, whatsappTemplate: async () => "wa", now });
  const campaign = async (status: string, approve: boolean) => {
    const content = JSON.stringify({ en: { subject: "Hi", body: "Offer" } });
    const r = await d.query(`INSERT INTO campaigns(owner_id,name,send_email,send_whatsapp,audience_json,content_json,status,scheduled_at,created_at,updated_at,created_by) VALUES($1,'C',1,0,'{}',$2,$3,1,1,1,7) RETURNING *`, [o, content, status]);
    const c = r.rows[0] as Row;
    if (approve) await d.query(`UPDATE campaigns SET approved_by=1,approved_at=1,approved_hash=$2 WHERE id=$1`, [c.id, campaignApprovalHash(c)]);
    return Number(c.id);
  };
  const status = async (id: number) => String(((await d.query(`SELECT status FROM campaigns WHERE id=$1`, [id])).rows[0] as Row).status);
  return { d, run, sent, campaign, status };
}

test("R1: the approval fingerprint changes with any change a guest would see (text, image, audience, channel)", () => {
  const base = { send_email: 1, send_whatsapp: 0, audience_json: "{}", content_json: "{\"en\":{\"body\":\"a\"}}", image_data: null, whatsapp_template: "", whatsapp_languages: "", rate_per_minute: 20 };
  const h = campaignApprovalHash(base);
  assert.equal(campaignApprovalHash({ ...base }), h);
  for (const change of [{ content_json: "{\"en\":{\"body\":\"b\"}}" }, { image_data: "AAAA" }, { audience_json: "{\"countries\":[\"DE\"]}" }, { send_whatsapp: 1 }, { rate_per_minute: 100 }]) assert.notEqual(campaignApprovalHash({ ...base, ...change }), h, JSON.stringify(change));
});

test("R1: the worker sends nothing for a campaign without owner approval, or changed after approval", async () => {
  const t = await setup();
  const unapproved = await t.campaign("scheduled", false);
  const out = await t.run();
  assert.equal(out.blocked, 1);
  assert.equal(await t.status(unapproved), "draft");
  const approved = await t.campaign("scheduled", true);
  await t.d.query(`UPDATE campaigns SET content_json='{"en":{"subject":"Hi","body":"CHANGED"}}' WHERE id=$1`, [approved]);
  await t.run();
  assert.equal(await t.status(approved), "draft", "content changed after approval");
  const ok = await t.campaign("scheduled", true);
  await t.run();
  assert.notEqual(await t.status(ok), "draft", "approved and unchanged: it starts");
  assert.equal(t.sent.length, 0);
});

test("R1: only the owner can schedule (admin prepares and tests, cannot send)", () => {
  const lib = readFileSync("lib/campaigns.ts", "utf8");
  assert.match(lib, /if \(approver\.role !== "owner"\) throw Error\("OWNER_APPROVAL_REQUIRED"\)/);
  assert.match(lib, /approved_hash=\$6/);
  assert.match(readFileSync("app/api/pms/campaigns/route.ts", "utf8"), /scheduleCampaign\(u\.ownerId, x\.id, x\.at \?\? Date\.now\(\), \{ id: u\.id, role: u\.role \}\)/);
});

test("R2: a message stuck in 'sending' is marked unconfirmed and never sent again", async () => {
  const t = await setup();
  const id = await t.campaign("sending", true);
  const now = Date.now();
  await t.d.query(`INSERT INTO campaign_recipients(owner_id,campaign_id,channel,address,status,attempts,updated_at) VALUES($1,$2,'email','a@example.com','sending',1,$3),($1,$2,'email','b@example.com','pending',0,$3)`, [o, id, now - 11 * 60_000]);
  const out = await t.run(now);
  assert.equal(out.unconfirmed, 1);
  assert.deepEqual(t.sent, ["b@example.com"], "only the pending one is sent");
  const rows = (await t.d.query(`SELECT address,status FROM campaign_recipients ORDER BY address`)).rows as Row[];
  assert.deepEqual(rows.map((r) => r.status), ["unconfirmed", "sent"]);
  assert.equal(await t.status(id), "sent");
  await t.run(now + 60_000);
  assert.deepEqual(t.sent, ["b@example.com"], "no duplicate on later runs");
});

test("R5: no review gating — public links for every rating; the comment is optional", () => {
  const route = readFileSync("app/api/public/review/route.ts", "utf8");
  assert.doesNotMatch(route, /COMMENT_REQUIRED/);
  assert.match(route, /route: result, links: await links\(c\.PMS_OWNER_ID\)/);
  assert.doesNotMatch(route, /route='public'/);
  const form = readFileSync("app/review/review-form.tsx", "utf8");
  assert.doesNotMatch(form, /if \(d\.route === "public"\) \{ setLinks/);
  assert.doesNotMatch(form, /required minLength=\{3\}/);
});

test("C0.6 R2: campaign messages left 'unconfirmed' show in the Reliability Center (never resent), apart from failures", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { readFileSync } = await import("node:fs");
  const { checkReliability } = await import("../scripts/reliability-core.mjs");
  const db = new PGlite();
  await db.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const pool = { query: async (sql: string, params: unknown[] = []) => { const r = await db.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows || r.rows.length }; } };
  const o = "hotel-corali", now = Date.parse("2026-07-15T10:00:00Z");
  await db.query(`INSERT INTO campaigns(id,owner_id,name,status,created_at,updated_at) VALUES(1,$1,'Spring','sent',$2,$2)`, [o, now]);
  await db.query(`INSERT INTO campaign_recipients(owner_id,campaign_id,channel,address,status,error,updated_at) VALUES($1,1,'email','a@example.invalid','unconfirmed','UNCONFIRMED_NOT_RESENT',$2),($1,1,'email','b@example.invalid','unconfirmed','UNCONFIRMED_NOT_RESENT',$2),($1,1,'email','c@example.invalid','failed','SMTP 550',$2)`, [o, now - 3_600_000]);
  const r = await checkReliability({ pool, owner: o, now });
  const items = (r.areas.find((a: { key: string }) => a.key === "messaging") as { items: { key: string; text: string }[] } | undefined)?.items ?? [];
  const keys = items.map((i) => i.key).sort();
  assert.deepEqual(keys.filter((k) => k.startsWith("campaign:")), ["campaign:Spring:email", "campaign:Spring:email:unconfirmed"]);
  assert.match(items.find((i) => i.key.endsWith(":unconfirmed"))!.text, /2 μηνύματα χωρίς επιβεβαίωση/);
});
