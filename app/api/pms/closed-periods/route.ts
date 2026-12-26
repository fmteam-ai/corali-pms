import { z } from "zod";
import { audited } from "@/lib/audit";
import { forbidden, requireApiUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { can } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { enqueueAvailability } from "@/lib/channel-sync";
import { CLOSED_MESSAGE_MAX, CLOSED_PERIOD_KIND, addDays } from "../../../../scripts/closed-periods-core.mjs";

// Owner 26/12/2026: «Κλείσιμο κρατήσεων για περίοδο» — several periods (first … last closed night), on / off each, an
// optional message to the guest. Each is a booking_restrictions row with stop_sell=1 and kind='closed_period', so every
// channel that honours a stop sell closes it: the booking engine and checkout (lib/public-rate.ts), the chat and price
// widget (same availability), guest date changes, and the OTAs through the Channex restriction push
// (scripts/run-channel-sync.mjs). Reception sees a warning and may still book (app/api/pms/reservations).
const input = z.object({
  id: z.number().int().positive().optional(),
  startsOn: z.iso.date(),
  endsOn: z.iso.date(),
  message: z.string().trim().max(CLOSED_MESSAGE_MAX).default(""),
  active: z.boolean().default(true),
});
const toggle = z.object({ id: z.number().int().positive(), active: z.boolean() });
const remove = z.object({ id: z.number().int().positive() });

const snapshot = async (ownerId: string, body: Record<string, unknown>) => {
  const id = Number(body?.id);
  return Number.isInteger(id) && id > 0 ? (await db().query(`SELECT id,name,starts_on,ends_on,active,stop_sell,kind,guest_message FROM booking_restrictions WHERE owner_id=$1 AND id=$2 AND kind=$3`, [ownerId, id, CLOSED_PERIOD_KIND])).rows[0] ?? null : null;
};

function fail(e: unknown) {
  if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  const m = e instanceof Error ? e.message : "";
  if (m === "INVALID_DATES") return Response.json({ ok: false, error: m }, { status: 400 });
  if (m === "UNTRUSTED_ORIGIN") return Response.json({ ok: false, error: m }, { status: 403 });
  return Response.json({ ok: false, error: "SAVE_FAILED" }, { status: 500 });
}

/** The OTAs get the change on the next channel-sync run (restrictions are pushed for today … +500 days); the
 *  availability of the period is queued too so the change goes out at once. */
async function queueSync(ownerId: string, from: string, to: string) {
  await enqueueAvailability(db(), ownerId, from, addDays(to, 1), "closed_period").catch(() => undefined);
}

async function handlePOST(request: Request) {
  const u = await requireApiUser("pricing.read");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const body = await request.json();
    const now = Date.now();
    if (body && typeof body === "object" && !("startsOn" in body)) {
      const x = toggle.parse(body);
      if (!can(u.role, "pricing.edit", u.permissions)) return forbidden(u, "pricing.edit");
      const r = await db().query(`UPDATE booking_restrictions SET active=$1,updated_at=$2 WHERE owner_id=$3 AND id=$4 AND kind=$5 RETURNING starts_on,ends_on`, [x.active ? 1 : 0, now, u.ownerId, x.id, CLOSED_PERIOD_KIND]);
      if (!r.rowCount) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
      await queueSync(u.ownerId, String(r.rows[0].starts_on), String(r.rows[0].ends_on));
      return Response.json({ ok: true, id: x.id });
    }
    const x = input.parse(body);
    const permission = x.id ? "pricing.edit" : "pricing.create";
    if (!can(u.role, permission, u.permissions)) return forbidden(u, permission);
    if (x.endsOn < x.startsOn) throw Error("INVALID_DATES");
    const name = `Κλείσιμο κρατήσεων ${x.startsOn} – ${x.endsOn}`;
    const before = x.id ? await snapshot(u.ownerId, { id: x.id }) : null;
    if (x.id && !before) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    const r = x.id
      ? await db().query(`UPDATE booking_restrictions SET name=$1,starts_on=$2,ends_on=$3,guest_message=$4,active=$5,stop_sell=1,updated_at=$6 WHERE owner_id=$7 AND id=$8 AND kind=$9 RETURNING id`, [name, x.startsOn, x.endsOn, x.message || null, x.active ? 1 : 0, now, u.ownerId, x.id, CLOSED_PERIOD_KIND])
      : await db().query(`INSERT INTO booking_restrictions(owner_id,name,starts_on,ends_on,minimum_stay,room_codes,rate_plan_keys,priority,active,stop_sell,kind,guest_message,created_at,updated_at) VALUES($1,$2,$3,$4,1,'[]','[]',0,$5,1,$6,$7,$8,$8) RETURNING id`, [u.ownerId, name, x.startsOn, x.endsOn, x.active ? 1 : 0, CLOSED_PERIOD_KIND, x.message || null, now]);
    if (!r.rowCount) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    const from = before && String(before.starts_on) < x.startsOn ? String(before.starts_on) : x.startsOn;
    const to = before && String(before.ends_on) > x.endsOn ? String(before.ends_on) : x.endsOn;
    await queueSync(u.ownerId, from, to);
    return Response.json({ ok: true, id: Number(r.rows[0].id) });
  } catch (e) {
    return fail(e);
  }
}

async function handleDELETE(request: Request) {
  const u = await requireApiUser("pricing.delete");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const { id } = remove.parse(await request.json());
    const r = await db().query(`DELETE FROM booking_restrictions WHERE owner_id=$1 AND id=$2 AND kind=$3 RETURNING starts_on,ends_on`, [u.ownerId, id, CLOSED_PERIOD_KIND]);
    if (!r.rowCount) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    await queueSync(u.ownerId, String(r.rows[0].starts_on), String(r.rows[0].ends_on));
    return Response.json({ ok: true });
  } catch (e) {
    return fail(e);
  }
}

export const POST = audited("closed_period", handlePOST, { snapshot });
export const DELETE = audited("closed_period", handleDELETE, { snapshot });
