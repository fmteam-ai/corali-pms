import { z } from "zod";
import { audited } from "@/lib/audit";
import { oneNightSurchargeSnapshot } from "@/lib/audit-snapshots";
import { forbidden, requireApiUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { can } from "@/lib/security/permissions";
import { assertTrustedOrigin } from "@/lib/security/origin";
import { ONE_NIGHT_MAX_PERCENT, ONE_NIGHT_MIN_PERCENT } from "../../../../scripts/one-night-surcharge-core.mjs";

// Owner 19/12/2026: surcharge on one-night stays — on / off, percentage, arrival period (none = all year) and the room
// categories it covers (none = all). Applied by the booking engine (lib/public-rate.ts) to direct bookings (website, booking
// engine, date changes, links, assistant) — not to OTA channel rates (scripts/channel-core.mjs).
const input = z.object({
  id: z.number().int().positive().optional(),
  percent: z.number().int().min(ONE_NIGHT_MIN_PERCENT).max(ONE_NIGHT_MAX_PERCENT),
  startsOn: z.iso.date().nullable().default(null),
  endsOn: z.iso.date().nullable().default(null),
  roomTypes: z.array(z.string().trim().min(1).max(60)).max(50).default([]),
  active: z.boolean().default(true),
});
const toggle = z.object({ id: z.number().int().positive(), active: z.boolean() });
const remove = z.object({ id: z.number().int().positive() });

function fail(e: unknown) {
  if (e instanceof z.ZodError) return Response.json({ ok: false, error: "INVALID_INPUT" }, { status: 400 });
  const m = e instanceof Error ? e.message : "";
  if (m === "INVALID_DATES" || m === "UNKNOWN_TYPE") return Response.json({ ok: false, error: m }, { status: 400 });
  return Response.json({ ok: false, error: "SAVE_FAILED" }, { status: 500 });
}

async function handlePOST(request: Request) {
  const u = await requireApiUser("pricing.read");
  if (u instanceof Response) return u;
  try {
    assertTrustedOrigin(request);
    const body = await request.json();
    // the on / off switch of an existing rule (the list's checkbox) changes nothing else
    if (body && typeof body === "object" && !("percent" in body)) {
      const x = toggle.parse(body);
      if (!can(u.role, "pricing.edit", u.permissions)) return forbidden(u, "pricing.edit");
      const r = await db().query(`UPDATE one_night_surcharges SET active=$1,updated_at=$2 WHERE owner_id=$3 AND id=$4 RETURNING id`, [x.active ? 1 : 0, Date.now(), u.ownerId, x.id]);
      return r.rowCount ? Response.json({ ok: true, id: x.id }) : Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
    }
    const x = input.parse(body);
    const permission = x.id ? "pricing.edit" : "pricing.create";
    if (!can(u.role, permission, u.permissions)) return forbidden(u, permission);
    if (Boolean(x.startsOn) !== Boolean(x.endsOn) || (x.startsOn && x.endsOn && x.endsOn < x.startsOn)) throw Error("INVALID_DATES");
    const types = [...new Set(x.roomTypes)];
    if (types.length) {
      const known = new Set((await db().query(`SELECT DISTINCT room_type FROM rooms WHERE owner_id=$1 AND room_type = ANY($2::text[])`, [u.ownerId, types])).rows.map((r) => String(r.room_type)));
      if (types.some((t) => !known.has(t))) throw Error("UNKNOWN_TYPE");
    }
    const roomTypes = JSON.stringify(types), active = x.active ? 1 : 0, now = Date.now();
    const r = x.id
      ? await db().query(`UPDATE one_night_surcharges SET percent=$1,starts_on=$2,ends_on=$3,room_types=$4,active=$5,updated_at=$6 WHERE owner_id=$7 AND id=$8 RETURNING id`, [x.percent, x.startsOn, x.endsOn, roomTypes, active, now, u.ownerId, x.id])
      : await db().query(`INSERT INTO one_night_surcharges(percent,starts_on,ends_on,room_types,active,updated_at,owner_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [x.percent, x.startsOn, x.endsOn, roomTypes, active, now, u.ownerId]);
    if (!r.rowCount) return Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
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
    const r = await db().query(`DELETE FROM one_night_surcharges WHERE owner_id=$1 AND id=$2`, [u.ownerId, id]);
    return r.rowCount ? Response.json({ ok: true }) : Response.json({ ok: false, error: "NOT_FOUND" }, { status: 404 });
  } catch (e) {
    return fail(e);
  }
}

export const POST = audited("one_night_surcharge", handlePOST, { snapshot: oneNightSurchargeSnapshot });
export const DELETE = audited("one_night_surcharge", handleDELETE, { snapshot: oneNightSurchargeSnapshot });
