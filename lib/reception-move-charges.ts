// Owner 26/12/2026: a reception date change («move» with new dates) re-prices the climate resilience fee like a guest
// date change does (lib/guest-self-service.ts): the fee is per night, so a longer / shorter stay changes it. Only a folio
// that already carries the fee is adjusted (an OTA booking whose fee the OTA collects, or one booked without it, is left
// as it is). The amount comes from the booking engine's mandatory charges for the new dates (lib/public-rate.ts stayCharges).
import type { PoolClient } from "pg";
import { stayCharges } from "@/lib/public-rate";
import { isClimateFee } from "@/lib/climate-fee";

type Queryable = Pick<PoolClient, "query">;
export const RECEPTION_CLIMATE_MOVE_LABEL = "Αλλαγή ημερομηνιών: τέλος ανθεκτικότητας / Date change: climate resilience fee";

/** Adds one correction line (positive or negative) so the stay's climate fee matches the new dates. Returns the change in cents. */
export async function adjustClimateFeeOnMove(client: Queryable, ownerId: string, booking: { id: number; adults: number; children: number }, checkIn: string, checkOut: string, actor: string): Promise<number> {
  const lines = (await client.query(`SELECT description,amount_cents,payer FROM folio_entries WHERE owner_id=$1 AND booking_id=$2 AND entry_type='charge' AND category='tax'`, [ownerId, booking.id])).rows;
  const charges = await stayCharges(ownerId, checkIn, checkOut, 1, Math.max(1, Number(booking.adults) || 1) + Math.max(0, Number(booking.children) || 0), "el");
  const climateCharges = charges.filter((c) => isClimateFee(c as never));
  // The same recognition as postReceptionFolio (isClimateFee on category or name): a fee recognised by its category is
  // filed as tax under its own name, so the names of the hotel's climate charges are matched too.
  const climateNames = new Set(climateCharges.map((c) => String(c.name ?? "").trim()).filter(Boolean));
  const climate = lines.filter((l) => String(l.description) === RECEPTION_CLIMATE_MOVE_LABEL || climateNames.has(String(l.description).trim()) || isClimateFee({ name: String(l.description) }));
  if (!climate.length) return 0;
  const target = climateCharges.reduce((a, c) => a + Number(c.total_cents), 0);
  const current = climate.reduce((a, l) => a + Number(l.amount_cents), 0);
  const diff = target - current;
  if (diff === 0) return 0;
  await client.query(`INSERT INTO folio_entries(owner_id,booking_id,entry_type,category,description,amount_cents,payer,actor_id,created_at) VALUES($1,$2,'charge','tax',$3,$4,$5,$6,$7)`, [ownerId, booking.id, RECEPTION_CLIMATE_MOVE_LABEL, diff, String(climate[0].payer ?? "guest"), actor, Date.now()]);
  return diff;
}
