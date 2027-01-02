// Owner 02/01/2027 «θελω να εχω το τυπο του δωματιου και να οριζω ποσα ειναι διαθεσιμα απο καθε τυπο»:
// sales are managed PER ROOM TYPE (the `rooms.room_type` string the booking engine and the channel mappings group by).
//   • one base price per night for the type (room_type_settings.base_rate_cents): every room of the type sells at it;
//     a room's own base price is only the fallback when the type has none (then today's rule: a 0 € room takes the
//     type's highest room price). Season / period rates (rate_rules) still override per night, as before.
//   • how many rooms of the type are sold ONLINE (booking engine, guest date change, widget / chat quotes, OTAs):
//     a default limit (room_type_settings.online_limit) and optional periods with another number (room_type_limits).
//     Per night: online left = min(free rooms, limit − rooms of the type already sold or held that night). Reception
//     may sell beyond it (it only gets a warning). No row / no table = today's behaviour exactly.
// Alias-free and pure except the loaders, which take a `query(sql, params)` function: the app (lib/public-rate.ts,
// checkout), the PMS pages and the packaged channel-sync cron share this one definition.

/** Two-key advisory lock class for «one room type's online limit» (separate key space from the per-room locks). */
export const TYPE_LIMIT_LOCK_CLASS = 72071;

const intOrNull = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Math.max(0, Math.trunc(Number(v))));
const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const addDay = (d, n = 1) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** An empty inventory: no type settings (today's behaviour). */
export function emptyTypeInventory() {
  return { types: {}, periods: [] };
}

/** Rows of room_type_settings / room_type_limits → { types: { [type]: { baseCents, limit } }, periods: [...] }. */
export function typeInventoryFrom(settingRows = [], periodRows = []) {
  const types = {};
  for (const r of settingRows) {
    const base = intOrNull(r.base_rate_cents);
    types[String(r.room_type)] = { baseCents: base && base > 0 ? base : null, limit: intOrNull(r.online_limit) };
  }
  const periods = periodRows
    .filter((p) => isDate(String(p.starts_on)) && isDate(String(p.ends_on)) && intOrNull(p.online_limit) !== null)
    .map((p) => ({ id: Number(p.id) || 0, roomType: String(p.room_type), startsOn: String(p.starts_on), endsOn: String(p.ends_on), limit: intOrNull(p.online_limit) }))
    .sort((a, b) => a.id - b.id);
  return { types, periods };
}

/** The type's own price per night (cents) or null when none is set. */
export function typePriceOf(inv, type) {
  return inv?.types?.[type]?.baseCents ?? null;
}

/**
 * THE base price rule (booking engine, PMS overview, OTA rates): the type price when set, else the room's own price,
 * else (a room at 0 €) the highest room price of its type.
 */
export function baseForRoom(typePriceCents, roomCents, typeMaxCents) {
  if (Number(typePriceCents) > 0) return Math.trunc(Number(typePriceCents));
  if (Number(roomCents) > 0) return Math.trunc(Number(roomCents));
  return Math.max(0, Math.trunc(Number(typeMaxCents) || 0));
}

/** Online limit of a type on one night (YYYY-MM-DD): the latest period covering it, else the default; null = no limit. */
export function limitOn(inv, type, date) {
  const periods = (inv?.periods ?? []).filter((p) => p.roomType === type && p.startsOn <= date && p.endsOn >= date);
  if (periods.length) return periods.at(-1).limit;
  return inv?.types?.[type]?.limit ?? null;
}

/** Whether any limit (default or a period) can apply to this type. */
export function typeHasLimit(inv, type) {
  return (inv?.types?.[type]?.limit ?? null) !== null || (inv?.periods ?? []).some((p) => p.roomType === type);
}

/** Rooms of a type sellable online on one night: min(free, limit − sold), never negative. */
export function onlineLeft(free, limit, sold) {
  const f = Math.max(0, Math.trunc(Number(free) || 0));
  if (limit === null || limit === undefined) return f;
  return Math.max(0, Math.min(f, Math.trunc(Number(limit)) - Math.max(0, Math.trunc(Number(sold) || 0))));
}

/**
 * Online availability of a type for a stay: min over its nights of min(freeForStay, limit − sold that night).
 * `sold` is a Map "type|date" → rooms sold/held. Without a limit it is `freeForStay` (today's count).
 */
export function stayOnlineLeft(inv, type, dates, freeForStay, sold) {
  let left = Math.max(0, Math.trunc(Number(freeForStay) || 0));
  for (const d of dates) left = Math.min(left, onlineLeft(freeForStay, limitOn(inv, type, d), sold?.get(`${type}|${d}`) ?? 0));
  return left;
}

/** Nights [checkIn, checkOut) as YYYY-MM-DD strings. */
export function stayNights(checkIn, checkOut) {
  const out = [];
  if (!isDate(checkIn) || !isDate(checkOut)) return out;
  for (let d = checkIn; d < checkOut && out.length < 800; d = addDay(d)) out.push(d);
  return out;
}

const missingTable = (e) => e?.code === "42P01" || /relation "room_type_(settings|limits)" does not exist/i.test(String(e?.message ?? ""));

/**
 * Settings and limit periods overlapping [from, to] (nights, inclusive). A database not migrated yet (no table) = no
 * settings, today's behaviour. Never call inside a transaction that must survive (the failed read would abort it).
 */
export async function loadTypeInventory(query, ownerId, from = null, to = null) {
  try {
    const settings = await query(`SELECT room_type,base_rate_cents,online_limit FROM room_type_settings WHERE owner_id=$1`, [ownerId]);
    const periods = from && to
      ? await query(`SELECT id,room_type,starts_on,ends_on,online_limit FROM room_type_limits WHERE owner_id=$1 AND starts_on<=$3 AND ends_on>=$2 ORDER BY id`, [ownerId, from, to])
      : await query(`SELECT id,room_type,starts_on,ends_on,online_limit FROM room_type_limits WHERE owner_id=$1 ORDER BY starts_on,id`, [ownerId]);
    return typeInventoryFrom(settings.rows, periods.rows);
  } catch (e) {
    if (missingTable(e)) return emptyTypeInventory();
    throw e;
  }
}

/**
 * Rooms of each type sold or held per night in [from, to] (inclusive), across every channel: bookings not cancelled /
 * checked out / no-show overlapping the night (with a room of the type, or an OTA booking imported without a room for
 * that type) + unexpired online payments (payment_pending booking sessions) holding a room of the type.
 * Returns Map "type|date" → n.
 */
export async function soldByTypeNight(query, ownerId, types, from, to, { now = Date.now(), exceptBookingId = 0, exceptSessionId = 0 } = {}) {
  const out = new Map();
  if (!types.length || !from || !to || to < from) return out;
  const r = await query(`SELECT d.day::date::text AS date, t.room_type,
      ((SELECT count(*) FROM bookings b LEFT JOIN rooms r ON r.id=b.room_id AND r.owner_id=b.owner_id
         WHERE b.owner_id=$1 AND b.id<>$5 AND b.status NOT IN ('cancelled','checked_out','no_show')
           AND b.check_in<=d.day::date::text AND b.check_out>d.day::date::text
           AND (r.room_type=t.room_type OR (b.room_id IS NULL AND b.external_room_type=t.room_type)))
     + (SELECT count(*) FROM booking_sessions s CROSS JOIN LATERAL jsonb_array_elements_text(s.room_allocations::jsonb) AS a(room_id)
          JOIN rooms r ON r.owner_id=s.owner_id AND r.id::text=a.room_id
         WHERE s.owner_id=$1 AND s.id<>$6 AND s.status='payment_pending' AND s.recovery_due_at>$4
           AND s.check_in<=d.day::date::text AND s.check_out>d.day::date::text AND r.room_type=t.room_type))::int AS sold
    FROM generate_series($2::date,$3::date,interval '1 day') AS d(day) CROSS JOIN unnest($7::text[]) AS t(room_type)`,
  [ownerId, from, to, now, Number(exceptBookingId) || 0, Number(exceptSessionId) || 0, types]);
  for (const row of r.rows) out.set(`${row.room_type}|${row.date}`, Number(row.sold) || 0);
  return out;
}

/**
 * Online availability per type for a stay, given the rooms free for the whole stay per type (Map type → n).
 * Returns Map type → { left, limited } where `limited` says a limit lowered the count. One sold-count query at most.
 */
export async function onlineCountsForStay(query, ownerId, inv, freeByType, checkIn, checkOut, { now = Date.now(), exceptBookingId = 0 } = {}) {
  const out = new Map();
  const nights = stayNights(checkIn, checkOut);
  const limited = [...freeByType.keys()].filter((t) => typeHasLimit(inv, t));
  const sold = limited.length && nights.length ? await soldByTypeNight(query, ownerId, limited, nights[0], nights.at(-1), { now, exceptBookingId }) : new Map();
  for (const [type, free] of freeByType) {
    const left = limited.includes(type) ? stayOnlineLeft(inv, type, nights, free, sold) : free;
    out.set(type, { left, limited: left < free });
  }
  return out;
}

/**
 * Checkout (inside the transaction that inserts the hold, BEFORE the per-room locks): serialise the online sales of
 * this room type, then refuse when the stay would go beyond the type's online limit on any night. `inv` is read before
 * the transaction (loadTypeInventory). No limit = nothing locked, nothing checked (today's behaviour).
 */
export async function assertTypeOnlineLimit(client, ownerId, inv, roomType, checkIn, checkOut, rooms, { now = Date.now(), exceptBookingId = 0 } = {}) {
  if (!typeHasLimit(inv, roomType)) return;
  await client.query(`SELECT pg_advisory_xact_lock($1, hashtext($2))`, [TYPE_LIMIT_LOCK_CLASS, `${ownerId}|${roomType}`]);
  const nights = stayNights(checkIn, checkOut);
  if (!nights.length) return;
  const sold = await soldByTypeNight((sql, p) => client.query(sql, p), ownerId, [roomType], nights[0], nights.at(-1), { now, exceptBookingId });
  for (const d of nights) {
    const limit = limitOn(inv, roomType, d);
    if (limit !== null && limit - (sold.get(`${roomType}|${d}`) ?? 0) < rooms) throw new Error("ROOM_UNAVAILABLE");
  }
}

/**
 * Channel sync: AVAILABILITY_SQL rows ({ date, room_type, free }) with each type's online limit applied
 * (free → min(free, limit − sold)). Rows of types without a limit are returned unchanged.
 */
export async function limitAvailabilityRows(query, ownerId, rows, now = Date.now()) {
  if (!rows.length) return rows;
  const dates = rows.map((r) => String(r.date)).sort();
  const inv = await loadTypeInventory(query, ownerId, dates[0], dates.at(-1));
  const types = [...new Set(rows.map((r) => String(r.room_type)))].filter((t) => typeHasLimit(inv, t));
  if (!types.length) return rows;
  const sold = await soldByTypeNight(query, ownerId, types, dates[0], dates.at(-1), { now });
  return rows.map((r) => {
    if (!types.includes(String(r.room_type))) return r;
    const limit = limitOn(inv, String(r.room_type), String(r.date));
    if (limit === null) return r;
    return { ...r, free: onlineLeft(r.free, limit, sold.get(`${r.room_type}|${r.date}`) ?? 0) };
  });
}

/**
 * Validate what the PMS page saves for one type. Price in cents (0 / empty = no type price, the rooms' own prices are
 * used), limits 0…rooms of the type (empty = all rooms, no limit). A limit ABOVE the number of rooms is REFUSED (the
 * page offers 0…rooms only); a limit equal to the number of rooms is stored as «no limit» (it changes nothing).
 */
export function validateTypeSettings(input, roomCount) {
  const errors = [];
  const blank = (v) => v === null || v === undefined || v === "";
  const price = blank(input?.baseRateCents) ? null : Number(input.baseRateCents);
  if (price !== null && (!Number.isInteger(price) || price < 0 || price > 100_000_00)) errors.push("PRICE");
  const limit = blank(input?.onlineLimit) ? null : Number(input.onlineLimit);
  if (limit !== null && (!Number.isInteger(limit) || limit < 0 || limit > roomCount)) errors.push("LIMIT");
  const periods = [];
  const list = Array.isArray(input?.periods) ? input.periods : [];
  if (list.length > 20) errors.push("PERIODS");
  for (const p of list.slice(0, 20)) {
    const n = Number(p?.onlineLimit);
    if (!isDate(p?.startsOn) || !isDate(p?.endsOn) || p.endsOn < p.startsOn) { errors.push("PERIOD_DATES"); continue; }
    if (blank(p?.onlineLimit) || !Number.isInteger(n) || n < 0 || n > roomCount) { errors.push("PERIOD_LIMIT"); continue; }
    periods.push({ startsOn: p.startsOn, endsOn: p.endsOn, onlineLimit: n });
  }
  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  return { ok: true, value: { baseRateCents: price && price > 0 ? price : null, onlineLimit: limit === roomCount ? null : limit, periods } };
}
