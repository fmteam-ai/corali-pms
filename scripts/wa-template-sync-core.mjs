// Owner 26/12/2026: WhatsApp template names in PMS → Αυτόματα μηνύματα follow Meta's review by themselves — on
// «↻ Ανανέωση κατάστασης» (GET /api/pms/whatsapp-templates) and once an hour in the message cron — not only inside
// «Υποβολή όλων στη Meta». Also: the list of the account's templates for the cron (the hotel's own WhatsApp notification
// is sent only once Meta approved `hotel_booking_alert`).
import { approvedTemplateSwitch } from "./email-brand-core.mjs";

/**
 * Applies approvedTemplateSwitch to the stored automation templates, in `tx` (the settings row locked, so a save from the
 * page at the same moment is not overwritten). updated_at is left as it is: only template names change (the scheduler
 * skips confirmations of bookings created before settings.updated_at). `complete`: fills events / languages missing from
 * the stored JSON (the PMS's defaults); without it only stored entries can switch. Returns the switches made.
 */
export async function syncApprovedTemplateNames(tx, owner, meta, { complete = null, fillEmpty = false } = {}) {
  if (!Array.isArray(meta) || !meta.some((t) => t && t.status === "APPROVED")) return [];
  return tx(async (c) => {
    const row = (await c.query(`SELECT templates_json FROM message_automation_settings WHERE owner_id=$1 FOR UPDATE`, [owner])).rows[0];
    if (!row) return [];
    let stored = {};
    try { const v = JSON.parse(String(row.templates_json || "{}")); stored = v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { stored = {}; }
    const { templates, changed } = approvedTemplateSwitch(complete ? complete(stored) : stored, meta, { fillEmpty });
    if (changed.length) await c.query(`UPDATE message_automation_settings SET templates_json=$2 WHERE owner_id=$1`, [owner, JSON.stringify(templates)]);
    return changed;
  });
}

/** The WhatsApp Business account's templates (name, language, status), up to 5 pages; throws when Meta cannot be read. */
export async function listMetaTemplates({ access, waba, api = "v22.0", fetchImpl = fetch }) {
  if (!access || !/^\d{5,30}$/.test(String(waba ?? ""))) throw Error("WHATSAPP_NOT_CONFIGURED");
  const out = [];
  let url = `https://graph.facebook.com/${/^v\d+\.\d+$/.test(api) ? api : "v22.0"}/${waba}/message_templates?${new URLSearchParams({ fields: "name,language,status", limit: "200" })}`;
  for (let page = 0; url && page < 5; page++) {
    const r = await fetchImpl(url, { headers: { Authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(20_000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw Error(`META_TEMPLATES_${r.status}`);
    for (const t of Array.isArray(j.data) ? j.data : []) out.push({ name: String(t.name ?? ""), language: String(t.language ?? ""), status: String(t.status ?? "") });
    const next = j.paging?.next;
    url = typeof next === "string" && next.startsWith("https://graph.facebook.com/") ? next : "";
  }
  return out;
}

export const templateApproved = (list, name, lang) => (Array.isArray(list) ? list : []).some((t) => t.name === name && t.language === lang && t.status === "APPROVED");
