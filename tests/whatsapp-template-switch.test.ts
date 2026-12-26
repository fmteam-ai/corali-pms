// Owner 26/12/2026 (finding: `booking_confirmation_room` APPROVED by Meta while the automations still sent
// `booking_confirmation`): the automation template names follow Meta's approvals by themselves — on «↻ Ανανέωση
// κατάστασης» (GET /api/pms/whatsapp-templates) and hourly in the message cron — never to a name Meta has not approved,
// never over a name the hotel typed itself.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { approvedTemplateSwitch, whatsappTemplateSuggestions } from "../scripts/email-brand-core.mjs";
import { listMetaTemplates, syncApprovedTemplateNames, templateApproved } from "../scripts/wa-template-sync-core.mjs";

const stored = () => ({
  confirmation: { el: { subject: "s", body: "b", whatsappTemplate: "booking_confirmation" }, en: { subject: "s", body: "b", whatsappTemplate: "booking_confirmation" }, de: { subject: "s", body: "b", whatsappTemplate: "my_own_template" } },
  modification: { el: { subject: "s", body: "b", whatsappTemplate: "" } },
});

test("approved successor replaces the PMS's older name, per language; pending ones and the hotel's own names stay", () => {
  const meta = [
    { name: "booking_confirmation_room", language: "el", status: "APPROVED" },
    { name: "booking_confirmation_room", language: "en", status: "PENDING" },
    { name: "booking_confirmation_room", language: "de", status: "APPROVED" },
    { name: "booking_modified", language: "el", status: "APPROVED" },
  ];
  const before = stored();
  const { templates, changed } = approvedTemplateSwitch(before, meta);
  assert.equal(templates.confirmation.el.whatsappTemplate, "booking_confirmation_room");
  assert.equal(templates.confirmation.en.whatsappTemplate, "booking_confirmation", "still in review: the approved older one keeps working");
  assert.equal(templates.confirmation.de.whatsappTemplate, "my_own_template", "the hotel's own name is never replaced");
  assert.equal(templates.modification.el.whatsappTemplate, "", "empty stays empty unless asked to fill");
  assert.deepEqual(changed, [{ event: "confirmation", lang: "el", from: "booking_confirmation", to: "booking_confirmation_room" }]);
  assert.equal(before.confirmation.el.whatsappTemplate, "booking_confirmation", "input not changed");
  const filled = approvedTemplateSwitch(stored(), meta, { fillEmpty: true });
  assert.equal(filled.templates.modification.el.whatsappTemplate, "booking_modified");
  // a later «_room»-style successor of a PMS template is switched to the same way
  const suggestions = whatsappTemplateSuggestions({}).map((s) => (s.event === "confirmation" ? { ...s, name: "booking_confirmation_room_v2" } : s));
  const next = approvedTemplateSwitch(filled.templates, [{ name: "booking_confirmation_room_v2", language: "el", status: "APPROVED" }], { suggestions });
  assert.equal(next.templates.confirmation.el.whatsappTemplate, "booking_confirmation_room_v2");
  assert.ok(templateApproved(meta, "booking_modified", "el") && !templateApproved(meta, "booking_confirmation_room", "en"));
});

test("stored in the database without touching updated_at; nothing written when nothing changes", async () => {
  const pg = new PGlite();
  await pg.exec(readFileSync("server/postgres-schema.sql", "utf8"));
  const query = async (sql: string, params: unknown[] = []) => { const r = await pg.query<Record<string, unknown>>(sql, params); return { rows: r.rows, rowCount: r.affectedRows }; };
  const tx = async <T,>(fn: (c: { query: typeof query }) => Promise<T>) => { await pg.exec("BEGIN"); try { const r = await fn({ query }); await pg.exec("COMMIT"); return r; } catch (e) { await pg.exec("ROLLBACK"); throw e; } };
  await query(`INSERT INTO message_automation_settings(owner_id,templates_json,updated_at) VALUES('h',$1,42)`, [JSON.stringify(stored())]);
  const meta = [{ name: "booking_confirmation_room", language: "el", status: "APPROVED" }];
  assert.equal((await syncApprovedTemplateNames(tx, "h", meta)).length, 1);
  const row = (await query(`SELECT templates_json,updated_at FROM message_automation_settings WHERE owner_id='h'`)).rows[0];
  assert.equal(JSON.parse(String(row.templates_json)).confirmation.el.whatsappTemplate, "booking_confirmation_room");
  assert.equal(Number(row.updated_at), 42, "the scheduler's cut-off for confirmations is not moved");
  assert.deepEqual(await syncApprovedTemplateNames(tx, "h", meta), []);
  assert.deepEqual(await syncApprovedTemplateNames(tx, "h", [{ name: "booking_confirmation_room", language: "en", status: "REJECTED" }]), []);
  assert.deepEqual(await syncApprovedTemplateNames(tx, "nobody", meta), []);
  await pg.close();
});

test("Meta's template list is read page by page, the token in the header, never from another host", async () => {
  const urls: string[] = [], auth: string[] = [];
  const pages = [{ data: [{ name: "hotel_booking_alert", language: "el", status: "APPROVED" }], paging: { next: "https://graph.facebook.com/v22.0/next-page" } }, { data: [{ name: "booking_modified", language: "en", status: "PENDING" }], paging: { next: "https://evil.example/steal" } }];
  const fetchImpl = (async (url: string, init?: RequestInit) => { urls.push(url); auth.push(String((init?.headers as Record<string, string>)?.Authorization)); return new Response(JSON.stringify(pages[urls.length - 1] ?? { data: [] })); }) as unknown as typeof fetch;
  const list = await listMetaTemplates({ access: "TOKEN", waba: "123456789", fetchImpl });
  assert.deepEqual(list.map((t) => `${t.name}/${t.language}/${t.status}`), ["hotel_booking_alert/el/APPROVED", "booking_modified/en/PENDING"]);
  assert.equal(urls.length, 2, "the page on another host is not followed");
  assert.ok(!urls[0].includes("TOKEN") && auth[0] === "Bearer TOKEN");
  await assert.rejects(listMetaTemplates({ access: "", waba: "1", fetchImpl }), /WHATSAPP_NOT_CONFIGURED/);
});
