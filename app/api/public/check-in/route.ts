import { z } from "zod";
import { arrivalInstructions, arrivalModes, pick, transferQuote } from "@/lib/arrival";
import { loadArrivalSettings } from "@/lib/arrival-db";
import { splitGuestName, splitPhone } from "@/lib/checkin-prefill";
import { db, withTransaction } from "@/lib/db";
import { env } from "@/lib/env";
import { ensureFolio, recalcBooking } from "@/lib/folio-db";
import { pushNotification } from "@/lib/pms-notifications";
import { encryptField } from "@/lib/security/encryption";
import { hashToken, newOpaqueToken } from "@/lib/security/tokens";
import { capturePrefs } from "@/lib/guest-prefs";
import { loadCheckinPrefsConfig } from "@/lib/checkin-prefs-db";
import { normalizePrefs } from "@/lib/guest-prefs-core";
import { checkinPrefsFromSubmission } from "../../../../scripts/checkin-prefs-core.mjs";
import { bookingActive, cancelledBody } from "../../../../scripts/booking-cancellation-core.mjs";
import { bookingLanguage } from "@/lib/booking-i18n";

const schema = z.object({
  token: z.string().min(32).max(200),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  email: z.string().email(),
  phone: z.string().trim().min(5).max(40),
  arrivalTime: z.string().max(20),
  documentType: z.enum(["passport", "identity_card"]),
  documentNumber: z.string().trim().min(4).max(80),
  dateOfBirth: z.iso.date(),
  preferredLanguage: z.enum(["el", "en", "fr", "de", "it", "es"]).default("en"),
  travelDetails: z.string().max(500).default(""),
  specialRequests: z.string().max(1000).default(""),
  luggageAssistance: z.boolean().default(false),
  emailMarketingConsent: z.boolean().default(false),
  whatsappMarketingConsent: z.boolean().default(false),
  arrivalMode: z.enum(arrivalModes).optional().or(z.literal("").transform(() => undefined)),
  arrivalHub: z.string().max(40).optional(),
  transferVehicle: z.string().max(40).optional(),
  // v98: structured preferences (remembered for next stays) and dietary needs / allergies.
  prefs: z.record(z.string(), z.unknown()).optional(),
  dietary: z.string().trim().max(300).default(""),
  allergies: z.string().trim().max(300).default(""),
});

function ageOn(now: number, dob: Date) {
  const d = new Date(now);
  const beforeBirthday = d.getUTCMonth() < dob.getUTCMonth() || (d.getUTCMonth() === dob.getUTCMonth() && d.getUTCDate() < dob.getUTCDate());
  return d.getUTCFullYear() - dob.getUTCFullYear() - (beforeBirthday ? 1 : 0);
}

const euro = (cents: number) => `€${(cents / 100).toFixed(2)}`;

/**
 * Booking details for the guest's own check-in link, so the form opens pre-filled (reference, stay, room, contact).
 * Only for an active, unexpired link; identity-document data is never returned.
 */
export async function GET(request: Request) {
  try {
    const c = env();
    const token = new URL(request.url).searchParams.get("token") ?? "";
    if (token.length < 32 || token.length > 200) return Response.json({ ok: false, error: "INVALID_OR_EXPIRED_TOKEN" }, { status: 401, headers: { "Cache-Control": "no-store" } });
    const lang = bookingLanguage(new URL(request.url).searchParams.get("lang"));
    // owner 02/01/2027: a cancelled / no-show booking has no online check-in — any link of it, even one revoked by the
    // cancellation or expired since, is answered «This booking has been cancelled» (not «invalid link»)
    const stay = (await db().query(`SELECT b.status FROM checkin_access_tokens t JOIN bookings b ON b.id=t.booking_id AND b.owner_id=t.owner_id WHERE t.token_hash=$1 AND t.owner_id=$2 LIMIT 1`, [hashToken(token), c.PMS_OWNER_ID])).rows[0];
    if (stay && !bookingActive(stay.status)) return Response.json(cancelledBody(lang), { status: 410, headers: { "Cache-Control": "no-store" } });
    const r = await db().query(
      `SELECT b.reference,b.check_in,b.check_out,b.adults,b.children,b.guest_name,b.guest_email,b.guest_phone,b.guest_country,b.guest_language,r.room_type,
              cat.name_el,cat.name_en,cat.name_translations_json,
              g.first_name,g.last_name,g.email g_email,g.phone g_phone,g.arrival_time,g.travel_details,g.special_requests,g.luggage_assistance,g.submitted_at
         FROM checkin_access_tokens t
         JOIN bookings b ON b.id=t.booking_id AND b.owner_id=t.owner_id
         LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id
         LEFT JOIN room_categories cat ON cat.id=r.category_id AND cat.owner_id=r.owner_id
         LEFT JOIN guest_checkins g ON g.booking_id=b.id AND g.owner_id=b.owner_id
        WHERE t.token_hash=$1 AND t.owner_id=$2 AND t.status='active' AND t.expires_at>$3 LIMIT 1`,
      [hashToken(token), c.PMS_OWNER_ID, Date.now()],
    );
    const x = r.rows[0];
    if (!x) return Response.json({ ok: false, error: "INVALID_OR_EXPIRED_TOKEN" }, { status: 401, headers: { "Cache-Control": "no-store" } });
    let names: Record<string, string> = {};
    try { names = JSON.parse(x.name_translations_json || "{}"); } catch { names = {}; }
    const name = splitGuestName(String(x.guest_name ?? ""));
    const phone = splitPhone(String(x.g_phone || x.guest_phone || ""), String(x.guest_country ?? ""));
    const nights = Math.round((Date.parse(`${x.check_out}T00:00:00Z`) - Date.parse(`${x.check_in}T00:00:00Z`)) / 86_400_000);
    return Response.json({
      ok: true,
      booking: { reference: x.reference, checkIn: x.check_in, checkOut: x.check_out, nights, adults: Number(x.adults ?? 0), children: Number(x.children ?? 0), room: { type: x.room_type ?? "", names: { ...names, ...(x.name_el ? { el: x.name_el } : {}), ...(x.name_en ? { en: x.name_en } : {}) } }, language: x.guest_language ?? null },
      guest: {
        firstName: x.first_name || name.firstName, lastName: x.last_name || name.lastName, email: x.g_email || x.guest_email || "",
        phoneCountry: phone.country, phoneLocal: phone.local, arrivalTime: x.arrival_time ?? "", travelDetails: x.travel_details ?? "",
        specialRequests: x.special_requests ?? "", luggageAssistance: Number(x.luggage_assistance ?? 0) === 1, submitted: Boolean(x.submitted_at),
      },
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("Check-in prefill failed", e);
    return Response.json({ ok: false, error: "PREFILL_FAILED" }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}

export async function POST(request: Request) {
  let lang = "en";
  try {
    const c = env();
    if (!c.PMS_DOCUMENT_KEY) return Response.json({ ok: false, error: "DOCUMENT_KEY_NOT_CONFIGURED" }, { status: 503 });
    const documentKey = c.PMS_DOCUMENT_KEY, i = schema.parse(await request.json()), now = Date.now(), dob = new Date(`${i.dateOfBirth}T00:00:00Z`);
    lang = i.preferredLanguage;
    if (ageOn(now, dob) < 18) return Response.json({ ok: false, error: "ADULT_REQUIRED" }, { status: 400 });
    // The preference fields as the owner set them up: a disabled or unknown field is ignored, answers are checked
    // against the fields' options (read before the transaction: an old database without the table means today's form).
    const answered = checkinPrefsFromSubmission(await loadCheckinPrefsConfig(db(), c.PMS_OWNER_ID), { prefs: i.prefs ?? {}, dietary: i.dietary, allergies: i.allergies });
    const result = await withTransaction(async (client) => {
      const token = await client.query(
        `SELECT t.*,b.status booking_status,b.reference,b.adults,b.children,b.total_cents,b.balance_cents,b.check_in,b.check_out,b.folio_initialized_at,b.created_at booking_created_at
           FROM checkin_access_tokens t JOIN bookings b ON b.id=t.booking_id AND b.owner_id=t.owner_id
          WHERE t.token_hash=$1 AND t.owner_id=$2 AND t.status='active' AND t.expires_at>$3 FOR UPDATE OF t, b`,
        [hashToken(i.token), c.PMS_OWNER_ID, now],
      );
      if (!token.rowCount) {
        // owner 02/01/2027: a form opened before the cancellation and sent after it is refused with the reason
        const stay = (await client.query(`SELECT b.status FROM checkin_access_tokens t JOIN bookings b ON b.id=t.booking_id AND b.owner_id=t.owner_id WHERE t.token_hash=$1 AND t.owner_id=$2 LIMIT 1`, [hashToken(i.token), c.PMS_OWNER_ID])).rows[0];
        throw new Error(stay && !bookingActive(stay.status) ? "BOOKING_CANCELLED" : "INVALID_TOKEN");
      }
      if (!bookingActive(token.rows[0].booking_status)) throw new Error("BOOKING_CANCELLED");
      const row = token.rows[0];
      const settings = await loadArrivalSettings(client, c.PMS_OWNER_ID);
      const instructions = i.arrivalMode && i.arrivalHub ? arrivalInstructions(settings, i.arrivalMode, i.arrivalHub, i.preferredLanguage) : null;
      if (i.arrivalMode && !instructions) throw new Error("INVALID_ARRIVAL");
      const passengers = Math.max(1, Number(row.adults ?? 1) + Number(row.children ?? 0));
      const quote = i.transferVehicle ? transferQuote(settings, { mode: i.arrivalMode ?? "", vehicle: i.transferVehicle, passengers }) : null;
      if (quote && !quote.ok) throw new Error(quote.error);

      const checkin = await client.query(
        `INSERT INTO guest_checkins(owner_id,booking_id,booking_reference,first_name,last_name,email,phone,arrival_time,document_type,document_number,date_of_birth_encrypted,birth_month,birth_day,adult_at_submission,preferred_language,travel_details,special_requests,luggage_assistance,email_marketing_consent,whatsapp_marketing_consent,marketing_consent_at,marketing_consent_version,status,submitted_at,arrival_mode,arrival_hub)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,1,$14,$15,$16,$17,$18,$19,$20,'v1','submitted',$20,$21,$22) RETURNING id`,
        [c.PMS_OWNER_ID, row.booking_id, row.reference, i.firstName, i.lastName, i.email, i.phone, i.arrivalTime, i.documentType, encryptField(i.documentNumber, documentKey), encryptField(i.dateOfBirth, documentKey), dob.getUTCMonth() + 1, dob.getUTCDate(), i.preferredLanguage, i.travelDetails, i.specialRequests, i.luggageAssistance ? 1 : 0, i.emailMarketingConsent ? 1 : 0, i.whatsappMarketingConsent ? 1 : 0, now, i.arrivalMode ?? null, instructions ? i.arrivalHub : null],
      );
      if (i.emailMarketingConsent || i.whatsappMarketingConsent) {
        await client.query(`UPDATE bookings SET email_marketing_opt_in=CASE WHEN $1 THEN 1 ELSE email_marketing_opt_in END,whatsapp_opt_in=CASE WHEN $2 THEN 1 ELSE whatsapp_opt_in END WHERE owner_id=$3 AND id=$4`, [i.emailMarketingConsent, i.whatsappMarketingConsent, c.PMS_OWNER_ID, row.booking_id]);
      }
      await client.query(`UPDATE checkin_access_tokens SET status='used',used_at=$1 WHERE id=$2`, [now, row.id]);

      let transfer: { vehicle: string; priceCents: number; folio: boolean } | null = null;
      if (quote?.ok && instructions) {
        // Staff-facing records use the Greek names; the guest sees their own language.
        const vehicleName = pick(quote.vehicle.name, "el") || quote.vehicle.key;
        const hubNameEl = arrivalInstructions(settings, i.arrivalMode!, i.arrivalHub!, "el")?.hubName ?? instructions.hubName;
        let folioEntryId: number | null = null;
        if (settings.transfer.autoFolio) {
          // Fixed-price transfer goes straight onto the guest folio.
          await ensureFolio(client, c.PMS_OWNER_ID, { id: Number(row.booking_id), total_cents: Number(row.total_cents), balance_cents: Number(row.balance_cents), check_in: row.check_in, check_out: row.check_out, folio_initialized_at: row.folio_initialized_at, created_at: Number(row.booking_created_at) });
          const entry = await client.query(
            `INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge','extra',$3,$4,'guest','guest',$5) RETURNING id`,
            [c.PMS_OWNER_ID, row.booking_id, `Transfer · ${vehicleName} · ${hubNameEl}`.slice(0, 200), quote.vehicle.priceCents, now],
          );
          folioEntryId = Number(entry.rows[0].id);
          await recalcBooking(client, c.PMS_OWNER_ID, Number(row.booking_id));
        }
        await client.query(
          `INSERT INTO transfer_requests(owner_id,booking_id,guest_checkin_id,arrival_mode,arrival_hub,vehicle_key,vehicle_name,passengers,price_cents,arrival_time,travel_details,folio_entry_id,status,created_at,updated_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'requested',$13,$13)`,
          [c.PMS_OWNER_ID, row.booking_id, checkin.rows[0].id, i.arrivalMode, i.arrivalHub, quote.vehicle.key, vehicleName, passengers, quote.vehicle.priceCents, i.arrivalTime, i.travelDetails, folioEntryId, now],
        );
        transfer = { vehicle: pick(quote.vehicle.name, i.preferredLanguage) || quote.vehicle.key, priceCents: quote.vehicle.priceCents, folio: folioEntryId !== null };
        await pushNotification(client, c.PMS_OWNER_ID, { kind: "system", titleEl: `Αίτημα transfer: ${row.reference} · ${vehicleName} · ${hubNameEl} · ${i.arrivalTime} · ${euro(quote.vehicle.priceCents)}`, titleEn: `Transfer request: ${row.reference} · ${vehicleName} · ${instructions.hubName} · ${i.arrivalTime} · ${euro(quote.vehicle.priceCents)}`, link: `/pms/reservations/${row.booking_id}` });
      }
      await pushNotification(client, c.PMS_OWNER_ID, { kind: "system", titleEl: `Online pre-check-in: ${i.firstName} ${i.lastName} · ${row.reference} · άφιξη ${i.arrivalTime}`, titleEn: `Online pre-check-in: ${i.firstName} ${i.lastName} · ${row.reference} · arrival ${i.arrivalTime}`, link: `/pms/reservations/${row.booking_id}` });
      // Preferences go to the guest's CRM profile (booking e-mail); the arrival time is remembered too.
      const crmEmail = String((await client.query(`SELECT guest_email FROM bookings WHERE owner_id=$1 AND id=$2`, [c.PMS_OWNER_ID, row.booking_id])).rows[0]?.guest_email || i.email);
      const arrival = /^([01]\d|2[0-3]):[0-5]\d$/.test(i.arrivalTime.trim()) ? i.arrivalTime.trim() : "";
      await capturePrefs(client, c.PMS_OWNER_ID, crmEmail, { ...normalizePrefs(answered.prefs), arrivalTime: arrival }, "check-in", { dietary: answered.dietary, allergies: answered.allergies });
      // A "My booking" link for the rest of the stay: extras, upgrades and messages right after check-in.
      const manageToken = newOpaqueToken();
      await client.query(`INSERT INTO booking_manage_tokens(owner_id,booking_id,token_hash,status,expires_at,created_by,created_at) VALUES($1,$2,$3,'active',$4,'check-in',$5)`, [c.PMS_OWNER_ID, row.booking_id, hashToken(manageToken), Date.now() + 2 * 3_600_000, now]);
      return { instructions, transfer, manageToken };
    });
    return Response.json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT", issues: e.issues }, { status: 400 });
    const m = e instanceof Error ? e.message : "";
    if (m === "INVALID_TOKEN") return Response.json({ ok: false, error: "INVALID_OR_EXPIRED_TOKEN" }, { status: 401 });
    if (m === "BOOKING_CANCELLED") return Response.json(cancelledBody(lang), { status: 410 });
    if (["INVALID_ARRIVAL", "TRANSFER_DISABLED", "TRANSFER_NOT_FOR_MODE", "VEHICLE_UNAVAILABLE", "VEHICLE_TOO_SMALL"].includes(m)) return Response.json({ ok: false, error: m }, { status: 400 });
    return Response.json({ ok: false, error: "CHECKIN_FAILED" }, { status: 500 });
  }
}
