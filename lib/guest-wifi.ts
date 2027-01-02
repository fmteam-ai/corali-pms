// v177: the stay's own Wi-Fi password (TP-Link Omada PPSK, created by the automation cron at check-in).
import { db } from "@/lib/db";
import { documentKey } from "@/lib/env";
import { decryptField } from "@/lib/security/encryption";

/** SSID and password of the booking while its password is active, else null (the hotel's general Wi-Fi is shown). Owner
 *  02/01/2027: never for a cancelled / no-show booking (its password is removed by the Wi-Fi cron). */
export async function guestWifiFor(ownerId: string, bookingId: number): Promise<{ ssid: string; password: string } | null> {
  const r = (await db().query(`SELECT w.ssid,w.psk_encrypted FROM guest_wifi w JOIN bookings b ON b.owner_id=w.owner_id AND b.id=w.booking_id WHERE w.owner_id=$1 AND w.booking_id=$2 AND w.status='active' AND b.status NOT IN ('cancelled','no_show')`, [ownerId, bookingId])).rows[0];
  if (!r?.psk_encrypted || !r.ssid) return null;
  try { return { ssid: String(r.ssid), password: decryptField(String(r.psk_encrypted), documentKey()) }; } catch { return null; }
}
