// Per-booking history (owner 26/12/2026): where and when a booking was made, by whom, and every later change with its
// author. Pure and alias-free so tests and client components can import it. Labels are i18n keys (hist.*) resolved by
// the UI. Nothing here reads or returns ID-document numbers or card data: changes are limited to HISTORY_FIELDS and
// audit-trail entries to their entity / action names (and a whitelisted channel).

export type ActorKind = "staff" | "guest" | "online" | "stripe" | "system" | "channex" | "api" | "unknown";
export type Actor = { kind: ActorKind; name: string | null };

/** Who an actor id stands for: a numeric id is a PMS staff user; the rest are the fixed tags the code writes
 *  ('guest', 'guest-change', 'online', 'stripe-webhook', 'auto-balance', 'system', 'channex', 'api:<key>'). */
export function actorOf(actorId: unknown, staffNames: Record<string, string> = {}, displayName?: string | null): Actor {
  const id = String(actorId ?? "").trim();
  if (/^\d+$/.test(id)) return { kind: "staff", name: displayName || staffNames[id] || `#${id}` };
  if (id === "guest" || id.startsWith("guest-") || id.startsWith("guest:")) return { kind: "guest", name: null };
  if (id === "online") return { kind: "online", name: null };
  if (id === "stripe-webhook" || id === "stripe" || id === "auto-balance") return { kind: "stripe", name: null };
  if (id === "system" || id === "cron") return { kind: "system", name: null };
  if (id === "channex") return { kind: "channex", name: null };
  if (id.startsWith("api:")) return { kind: "api", name: id.slice(4) || null };
  return { kind: "unknown", name: id || null };
}

export type SourceKind = "online" | "reception" | "ota" | "guest" | "unknown";
/** channel: the reception channel worth showing ('phone', 'walk_in', or a channel typed at reception), else null. */
export type BookingSource = { kind: SourceKind; channel: string | null; ota: string | null; by: Actor | null };

const OTA_NAMES: Record<string, string> = { "booking.com": "Booking.com", booking: "Booking.com", bookingcom: "Booking.com", expedia: "Expedia", airbnb: "Airbnb", agoda: "Agoda", hotels: "Hotels.com", "hotels.com": "Hotels.com" };
/** Display name of an OTA channel code. */
export function otaName(channel: unknown): string {
  const raw = String(channel ?? "").trim();
  const known = OTA_NAMES[raw.toLowerCase()];
  return known ?? (raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : "OTA");
}

type SourceBooking = { channel?: unknown; booking_session_id?: unknown; external_channel?: unknown; payment_provider?: unknown };
type CreatedRow = { actor_id?: unknown; actor_name?: unknown } | null | undefined;
const present = (v: unknown) => v !== null && v !== undefined && String(v) !== "";

/** Where a booking was made. OTA bookings carry their external channel and engine bookings their checkout session;
 *  any other booking is told by the actor of its 'created' history row (reception: the staff user). Bookings older
 *  than these records fall back to the reception channel (phone / walk-in) or the online payment provider. */
export function bookingSource(b: SourceBooking, created?: CreatedRow): BookingSource {
  const channel = String(b.channel ?? "direct");
  const shownChannel = channel && channel !== "direct" ? channel : null;
  if (present(b.external_channel)) return { kind: "ota", channel: null, ota: otaName(b.external_channel), by: { kind: "channex", name: null } };
  if (present(b.booking_session_id)) return { kind: "online", channel: null, ota: null, by: { kind: "online", name: null } };
  if (created && present(created.actor_id)) {
    const by = actorOf(created.actor_id, {}, present(created.actor_name) ? String(created.actor_name) : null);
    if (by.kind === "staff") return { kind: "reception", channel: shownChannel, ota: null, by };
    if (by.kind === "online" || by.kind === "stripe") return { kind: "online", channel: null, ota: null, by };
    if (by.kind === "channex") return { kind: "ota", channel: null, ota: otaName(channel), by };
    if (by.kind === "guest") return { kind: "guest", channel: null, ota: null, by };
    return { kind: "unknown", channel: shownChannel, ota: null, by };
  }
  if (channel === "phone" || channel === "walk_in") return { kind: "reception", channel, ota: null, by: null };
  if (present(b.payment_provider)) return { kind: "online", channel: null, ota: null, by: { kind: "online", name: null } };
  return { kind: "unknown", channel: shownChannel, ota: null, by: null };
}

export const HISTORY_FIELDS = ["status", "room_id", "check_in", "check_out", "adults", "children", "total_cents", "balance_cents", "guest_name", "guest_email", "guest_phone", "guest_country", "rate_policy"] as const;
export type HistoryField = (typeof HISTORY_FIELDS)[number];
/** from / to are raw stored values ('' when empty), except room_id which is the room code; see historyValue. */
export type FieldChange = { field: HistoryField; from: string; to: string };

function parse(json: unknown): Record<string, unknown> {
  if (json && typeof json === "object") return json as Record<string, unknown>;
  try { const v = JSON.parse(String(json ?? "{}")); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

/** The fields that differ between the stored before/after rows (only fields present on both sides, so a compact
 *  snapshot never shows an invented change). */
export function changedFields(before: unknown, after: unknown, rooms: Record<string, string> = {}): FieldChange[] {
  const a = parse(before), b = parse(after);
  const raw = (f: HistoryField, v: unknown) => {
    if (v === null || v === undefined || v === "") return "";
    if (f === "room_id") return rooms[String(v)] ?? `#${v}`;
    return String(v);
  };
  const out: FieldChange[] = [];
  for (const f of HISTORY_FIELDS) {
    if (!(f in a) || !(f in b)) continue;
    const from = raw(f, a[f]), to = raw(f, b[f]);
    if (from === to) continue;
    out.push({ field: f, from, to });
  }
  return out;
}

/** A change value as shown: amounts as money, status translated, empty as «—». */
export function historyValue(field: HistoryField, value: string, fmt: { money: (cents: number) => string; status: (s: string) => string }): string {
  if (value === "") return "—";
  if (field === "total_cents" || field === "balance_cents") return Number.isFinite(Number(value)) ? fmt.money(Number(value)) : value;
  if (field === "status") return fmt.status(value);
  return value;
}

/** Date and time in the hotel's zone (Europe/Athens), whatever the server's zone. */
export function athensDateTime(at: number | string, locale: string): string {
  const n = Number(at);
  if (!Number.isFinite(n) || n <= 0) return "—";
  return new Intl.DateTimeFormat(locale, { timeZone: "Europe/Athens", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(n));
}

export type HistoryEvent = {
  at: number;
  actor: Actor;
  /** created / change: hist.action.<action>; folio: folio.type.<action>; log: hist.log.<action>; fiscal; checkin */
  kind: "created" | "change" | "folio" | "log" | "fiscal" | "checkin";
  action: string;
  changes: FieldChange[];
  amountCents: number | null;
  /** folio description, fiscal series-number, log verb (+ channel) */
  detail: string;
  ip: string;
  /** price_override: the engine's room price (null: none for that stay) and the one staff typed; amounts, folio readers only */
  pricing?: { engineCents: number | null; manualCents: number | null; plan: string | null } | null;
  /** closed_period_override: the closed block and the closed nights booked despite it */
  closed?: { from: string; to: string; dates: string[] } | null;
};

const cents = (v: unknown) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Math.trunc(Number(v)));
const isoDate = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) ? String(v) : "");
/** The payload of the reception's override rows (price_override / closed_period_override), whitelisted fields only. */
export function overrideDetails(action: string, before: unknown, after: unknown): Pick<HistoryEvent, "pricing" | "closed"> {
  const a = parse(before), b = parse(after);
  if (action === "price_override") return { pricing: { engineCents: cents(a.engineRoomCents), manualCents: cents(b.manualRoomCents), plan: a.plan ? String(a.plan) : null } };
  if (action === "closed_period_override") {
    const dates = Array.isArray(b.dates) ? b.dates.map(isoDate).filter(Boolean) : [];
    return { closed: { from: isoDate(b.from), to: isoDate(b.to), dates } };
  }
  return {};
}

/** Owner 02/01/2027: the reason a cancel path recorded with its history row (after_json.cancellation.reason), shown
 *  on the cancellation's line; '' when none. Text only (the hotel's reason label or staff's own words), at most 200. */
export function cancellationReason(after: unknown): string {
  const c = parse(after).cancellation;
  const r = c && typeof c === "object" ? (c as Record<string, unknown>).reason : "";
  return typeof r === "string" ? r.trim().slice(0, 200) : "";
}

type AuditRow = { id: number | string; actor_id: string; action: string; before_json: string; after_json: string; created_at: number | string; actor_name?: string | null };
type FolioRow = { id: number | string; entry_type: string; description: string; amount_cents: number | string; actor_id?: string | null; actor_name?: string | null; created_at: number | string };
type LogRow = { id: number | string; entity_name: string; action: string; user_id: number | string | null; display_name?: string | null; ip_address?: string | null; created_at: number | string; channel?: string | null };
type FiscalRow = { id: number | string; invoice_type: string; series: string; aa: number | string; total_cents: number | string; status: string; created_by: string; actor_name?: string | null; created_at: number | string };

/** Entity names of audit_logs rows that add something the other sources do not show. 'reservation' and
 *  'folio_entry' are left out: the same change is already in reservation_audit / folio_entries. */
export const LOG_ENTITIES = ["folio", "reservation_payment", "transfer_request", "fiscal_document", "checkin_link", "manage_link", "guest_identity"] as const;

const LOG_CHANNELS = new Set(["email", "whatsapp", "sms", "link"]);

export function buildTimeline(input: {
  booking: { created_at: number | string; channel?: unknown; booking_session_id?: unknown; external_channel?: unknown; payment_provider?: unknown };
  audit: AuditRow[];
  folio: FolioRow[];
  logs: LogRow[];
  checkins: { submitted_at: number | string }[];
  fiscal?: FiscalRow[];
  rooms?: Record<string, string>;
}): HistoryEvent[] {
  const rooms = input.rooms ?? {};
  const events: HistoryEvent[] = [];
  const base = { changes: [] as FieldChange[], amountCents: null, detail: "", ip: "" };
  const created = input.audit.filter((a) => a.action === "created").sort((x, y) => Number(x.created_at) - Number(y.created_at) || Number(x.id) - Number(y.id))[0];
  if (!created) {
    const src = bookingSource(input.booking);
    events.push({ ...base, at: Number(input.booking.created_at), actor: src.by ?? { kind: "unknown", name: null }, kind: "created", action: "created" });
  }
  for (const a of input.audit) {
    const actor = actorOf(a.actor_id, {}, a.actor_name);
    if (a.action === "created") {
      if (a === created) events.push({ ...base, at: Number(a.created_at), actor, kind: "created", action: "created" });
      continue;
    }
    events.push({ ...base, at: Number(a.created_at), actor, kind: "change", action: a.action, changes: changedFields(a.before_json, a.after_json, rooms), ...overrideDetails(a.action, a.before_json, a.after_json), detail: cancellationReason(a.after_json) });
  }
  for (const f of input.folio) {
    if (!Number(f.created_at)) continue;
    events.push({ ...base, at: Number(f.created_at), actor: actorOf(f.actor_id, {}, f.actor_name), kind: "folio", action: f.entry_type, amountCents: Number(f.amount_cents), detail: String(f.description ?? "") });
  }
  const fiscal = input.fiscal ?? [];
  for (const d of fiscal) {
    events.push({ ...base, at: Number(d.created_at), actor: actorOf(d.created_by, {}, d.actor_name), kind: "fiscal", action: String(d.status ?? ""), amountCents: Number(d.total_cents), detail: `${d.invoice_type} ${d.series}-${d.aa}` });
  }
  for (const l of input.logs) {
    // the issued document itself is listed (fiscal); its «issue» click adds nothing
    if (l.entity_name === "fiscal_document" && l.action === "issue" && fiscal.length) continue;
    const channel = l.channel && LOG_CHANNELS.has(String(l.channel)) ? String(l.channel) : "";
    events.push({ ...base, at: Number(l.created_at), actor: l.user_id === null || l.user_id === undefined ? { kind: "system", name: null } : actorOf(String(l.user_id), {}, l.display_name), kind: "log", action: l.entity_name, detail: [String(l.action ?? ""), channel].filter(Boolean).join(" · "), ip: String(l.ip_address ?? "") });
  }
  for (const c of input.checkins) {
    if (Number(c.submitted_at)) events.push({ ...base, at: Number(c.submitted_at), actor: { kind: "guest", name: null }, kind: "checkin", action: "checkin_online" });
  }
  // newest first; at the same instant the creation is listed last (it happened first)
  return events.sort((x, y) => (y.at - x.at) || (Number(x.kind === "created") - Number(y.kind === "created")));
}
