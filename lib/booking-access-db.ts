// The booking form «Important access information» box as the owner set it up (scripts/booking-access-core.mjs),
// one row per hotel owner. No row / no table yet = today's box (shown, required, built-in texts).
import type { PoolClient } from "pg";
import { bookingLanguages, bookingText } from "@/lib/booking-i18n";
import {
  accessRequired, defaultBookingAccessConfig, normalizeBookingAccessConfig, resolveBookingAccess,
  type BookingAccessConfig, type BuiltinAccessTexts, type ResolvedBookingAccess,
} from "../scripts/booking-access-core.mjs";

type Queryable = Pick<PoolClient, "query">;

/** Today's built-in texts in the 6 booking languages (lib/booking-i18n.ts). */
export function builtinAccessTexts(): BuiltinAccessTexts {
  const out: BuiltinAccessTexts = {};
  for (const l of bookingLanguages) out[l] = { title: bookingText[l].accessTitle, text: bookingText[l].accessDescription, checkbox: bookingText[l].access };
  return out;
}

export async function loadBookingAccessConfig(client: Queryable, ownerId: string): Promise<BookingAccessConfig> {
  // (a database not migrated yet has no table: today's box, never a failed booking)
  const r = await client.query(`SELECT config_json FROM booking_access_settings WHERE owner_id=$1`, [ownerId])
    .catch((e: { code?: string }) => (e?.code === "42P01" ? { rows: [] } : Promise.reject(e)));
  return normalizeBookingAccessConfig(r.rows[0]?.config_json ?? null);
}

/** For the public form and the checkout: any read problem falls back to today's box rather than breaking a booking. */
export async function bookingAccessConfigOrDefault(client: Queryable, ownerId: string): Promise<BookingAccessConfig> {
  return loadBookingAccessConfig(client, ownerId).catch(() => defaultBookingAccessConfig());
}

/** Whether the checkout must receive accessAcknowledged === true (decided on the server, never by the form). */
export async function bookingAccessRequired(client: Queryable, ownerId: string): Promise<boolean> {
  return accessRequired(await bookingAccessConfigOrDefault(client, ownerId));
}

/** The box in the guest's language, as the booking form shows it. */
export function bookingAccessNotice(config: unknown, lang: string): ResolvedBookingAccess {
  return resolveBookingAccess(config, lang, builtinAccessTexts());
}

export async function saveBookingAccessConfig(client: Queryable, ownerId: string, config: BookingAccessConfig, userId: number | string): Promise<void> {
  await client.query(
    `INSERT INTO booking_access_settings(owner_id,config_json,updated_by,updated_at) VALUES($1,$2,$3,$4)
     ON CONFLICT(owner_id) DO UPDATE SET config_json=$2,updated_by=$3,updated_at=$4`,
    [ownerId, JSON.stringify(config), Number(userId) || null, Date.now()],
  );
}
