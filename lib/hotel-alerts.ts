import type { PoolClient } from "pg";
import { db } from "@/lib/db";
import { queueHotelAlert, type HotelAlertEvent, type HotelAlertSource } from "../scripts/hotel-alert-core.mjs";

export type { HotelAlertEvent, HotelAlertSource };
type Queryable = Pick<PoolClient, "query">;

export type NotifyHotelInput = {
  ownerId: string;
  event: HotelAlertEvent;
  reservationId?: number | null;
  sessionId?: number | null;
  /** Who did it, in words (staff member's name, «επισκέπτης», «αυτόματη ακύρωση»). */
  actorLabel?: string;
  /** online / reception / ota / guest / system. */
  source?: HotelAlertSource;
  /** Extra facts for the message: `old` (dates/room/total before a change), `reason`, `refundCents`, `amountCents`. */
  details?: Record<string, unknown>;
  /** Names the change (one alert per event + reservation + change); defaults to the reservation's state after it. */
  changeKey?: string | null;
};

/**
 * Owner 26/12/2026: tells the hotel (PMS → Αυτόματα μηνύματα → Ειδοποιήσεις ξενοδοχείου) about a booking event.
 * Pass the transaction's `client` to write the alert together with the change (it is then sent only if the change is
 * committed; a SAVEPOINT keeps a problem here from aborting it); without one it is written on its own. The message
 * itself is sent by the message cron within a minute, so the booking flow never waits for e-mail or WhatsApp.
 * Never throws: a failure is logged and the booking goes on. Returns the alert id, 0 (duplicate / nobody receives it) or null.
 */
export async function notifyHotel(input: NotifyHotelInput, client?: Queryable): Promise<number | null> {
  try {
    return await queueHotelAlert(client ?? db(), input.ownerId, {
      event: input.event, bookingId: input.reservationId ?? null, sessionId: input.sessionId ?? null,
      actorLabel: input.actorLabel ?? "", source: input.source ?? "", details: input.details ?? {}, changeKey: input.changeKey ?? null,
    }, { inTransaction: Boolean(client) });
  } catch (e) {
    console.error("hotel alert failed", input.event, e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * The WhatsApp Business sender's own number (digits), read from Meta (the PMS stores only its id): a hotel
 * notification is never sent to it — WhatsApp does not deliver a message from a number to itself. "" when unknown.
 */
export async function whatsappSenderNumber(ownerId: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  try {
    const { providerCredentials } = await import("@/lib/provider-connections");
    const { DEFAULT_GRAPH_VERSION } = await import("@/lib/meta-connect-core");
    const c = await providerCredentials(ownerId, "whatsapp");
    const id = c?.settings.phoneNumberId, access = c?.secrets.accessToken;
    if (!c?.active || !id || !access || !/^\d{5,30}$/.test(id)) return "";
    const api = /^v\d+\.\d+$/.test(c.settings.apiVersion ?? "") ? c.settings.apiVersion : DEFAULT_GRAPH_VERSION;
    const r = await fetchImpl(`https://graph.facebook.com/${api}/${id}?fields=display_phone_number`, { headers: { Authorization: `Bearer ${access}` }, signal: AbortSignal.timeout(10_000) });
    const j = (await r.json().catch(() => ({}))) as { display_phone_number?: string };
    return r.ok ? String(j.display_phone_number ?? "").replace(/\D/g, "") : "";
  } catch {
    return "";
  }
}
