// Daily birthday worker (PMS instance only). Sends a personal single-use 10% code to adult guests whose birthday is
// today and who consented to marketing by email and/or WhatsApp. Also applies the identity-data retention rule.
import process from "node:process";
import { createHash } from "node:crypto";
import pg from "pg";
import nodemailer from "nodemailer";
import { databaseSsl } from "./database-config.mjs";
import { normalizeBrand, renderBrandedEmail, withFallbacks } from "./email-brand-core.mjs";
import { purgeExpiredIdentityData } from "./retention-core.mjs";
import { BIRTHDAY_MINIMUM_AGE, birthdayCode, birthdayTerms, birthdayLanguage, birthdayMessage, birthdayRecipientsQuery, birthdayUnsubscribeId, birthdayUnsubscribeLine } from "./birthday-core.mjs";
import { unsubscribeToken } from "./campaign-core.mjs";

if (!process.env.DATABASE_URL) throw Error("DATABASE_URL is required");
const owner = process.env.PMS_OWNER_ID ?? "hotel-corali";
const athens = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Athens", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const [year, month, day] = athens.split("-").map(Number);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: databaseSsl() });

async function email(to, message) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USERNAME || !process.env.SMTP_PASSWORD || !process.env.SMTP_FROM) return "not_configured";
  const transport = nodemailer.createTransport({ host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT ?? 587), secure: Number(process.env.SMTP_PORT) === 465, auth: { user: process.env.SMTP_USERNAME, pass: process.env.SMTP_PASSWORD } });
  // The hotel's designed e-mail (logo, contact details) as in every other guest message.
  const b = (await pool.query(`SELECT settings_json FROM message_brand WHERE owner_id=$1`, [owner]).catch(() => ({ rows: [] }))).rows[0];
  let raw = null; try { raw = b ? JSON.parse(String(b.settings_json)) : null; } catch { raw = null; }
  const brand = withFallbacks(normalizeBrand(raw), { email: process.env.SMTP_FROM });
  const html = renderBrandedEmail({ subject: message.subject, text: message.body, lang: /[\u0370-\u03ff]/.test(message.body) ? "el" : "en", brand, logoUrl: process.env.BOOKING_ORIGIN ? `${process.env.BOOKING_ORIGIN.replace(/\/$/, "")}/hotel-corali-logo.png` : "" });
  await transport.sendMail({ from: process.env.SMTP_FROM, to, subject: message.subject, text: message.body, html });
  return "sent";
}
async function whatsapp(phone, language, code) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN, id = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const template = process.env[language === "el" ? "WHATSAPP_BIRTHDAY_TEMPLATE_EL" : "WHATSAPP_BIRTHDAY_TEMPLATE_EN"];
  if (!token || !id || !template || !phone) return "not_configured";
  const r = await fetch(`https://graph.facebook.com/v22.0/${id}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    // The approved template must contain one body variable for the personal code.
    body: JSON.stringify({ messaging_product: "whatsapp", to: phone.replace(/\D/g, ""), type: "template", template: { name: template, language: { code: language === "el" ? "el" : "en" }, components: [{ type: "body", parameters: [{ type: "text", text: code }] }] } }),
  });
  if (!r.ok) throw Error(`WhatsApp ${r.status}`);
  return "sent";
}

try {
  await purgeExpiredIdentityData((text, values) => pool.query(text, values), owner);
  // C0 (D-13): latest consent per guest, unsubscribes respected, OTA relay addresses excluded (birthday-core).
  const q = birthdayRecipientsQuery(owner, month, day);
  const r = await pool.query(q.sql, q.params);
  const terms = birthdayTerms((await pool.query(`SELECT * FROM birthday_settings WHERE owner_id=$1`, [owner])).rows[0]);
  let sent = 0;
  for (const g of r.rows) {
    const key = createHash("sha256").update(String(g.email).toLowerCase()).digest("hex");
    const claim = await pool.query(
      `INSERT INTO birthday_message_runs(owner_id,guest_checkin_id,recipient_key,birthday_year,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id`,
      [owner, g.id, key, year, Date.now()],
    );
    if (!claim.rowCount) continue; // already handled this year
    const until = new Date(Date.UTC(year, month - 1, day + terms.validDays)).toISOString().slice(0, 10);
    let code = "";
    let couponId = null;
    for (let attempt = 0; attempt < 5 && !couponId; attempt++) {
      code = birthdayCode();
      const c = await pool.query(
        `INSERT INTO coupons(owner_id,code,discount_type,discount_value,applies_to,valid_from,valid_to,max_uses,usage_count,active,created_at,combinable,purpose,restricted_email,minimum_age,stay_from,stay_to,blackout_json)
         VALUES($1,$2,'percentage',$3,'room_only',$4,$5,1,0,1,$6,0,'birthday',lower($7),$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING id`,
        [owner, code, terms.percent, athens, until, Date.now(), g.email, BIRTHDAY_MINIMUM_AGE, terms.stayFrom, terms.stayTo, JSON.stringify(terms.blackout)],
      );
      couponId = c.rows[0]?.id ?? null;
    }
    const language = birthdayLanguage(g.preferred_language);
    const message = birthdayMessage(language, { name: g.first_name || "", code, percent: terms.percent, until: until.split("-").reverse().join("/"), stayFrom: terms.stayFrom, stayTo: terms.stayTo, blackout: terms.blackout });
    // Every marketing e-mail carries a working unsubscribe link (signed, no address in the URL).
    const origin = (process.env.BOOKING_ORIGIN ?? "").replace(/\/$/, ""), secret = process.env.PMS_DOCUMENT_KEY;
    let noLink = false;
    if (Number(g.email_ok) && (!origin || !secret)) { noLink = true; g.email_ok = 0; }
    if (Number(g.email_ok)) {
      const uid = birthdayUnsubscribeId(claim.rows[0].id), url = `${origin}/unsubscribe?r=${uid}&t=${unsubscribeToken(secret, uid)}&lang=${language}`;
      message.body = `${message.body}\n\n—\n${birthdayUnsubscribeLine(language, url)}`;
    }
    let es = noLink ? "skipped_no_unsubscribe_link" : "skipped", ws = "skipped";
    try { if (Number(g.email_ok)) es = await email(g.email, message); } catch { es = "failed"; }
    try { if (Number(g.whatsapp_ok)) ws = await whatsapp(g.phone, language, code); } catch { ws = "failed"; }
    await pool.query(`UPDATE birthday_message_runs SET coupon_id=$1,email_status=$2,whatsapp_status=$3 WHERE id=$4`, [couponId, es, ws, claim.rows[0].id]);
    if (es === "sent" || ws === "sent") sent++;
  }
  console.log(`Birthday automation complete: ${r.rowCount} eligible guest(s), ${sent} message(s) sent.`);
} finally {
  await pool.end();
}
