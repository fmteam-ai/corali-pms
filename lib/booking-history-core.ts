// Per-booking history: where and when a booking was made, by whom, and every later change with its author.
// Pure and alias-free so tests and client components can import it. Labels are i18n keys (hist.*) resolved by the UI.

export type ActorKind = "staff" | "guest" | "online" | "stripe" | "system" | "channex" | "api" | "unknown";
export type Actor = { kind: ActorKind; name: string | null };

/** Who an actor id stands for: a numeric id is a PMS staff user; the rest are the fixed tags the code writes. */
export function actorOf(actorId: unknown, staffNames: Record<string, string> = {}, displayName?: string | null): Actor {
  const id = String(actorId ?? "").trim();
  if (/^\d+$/.test(id)) return { kind: "staff", name: displayName || staffNames[id] || `#${id}` };
  if (id === "guest" || id.startsWith("guest")) return { kind: "guest", name: null };
  if (id === "online") return { kind: "online", name: null };
  if (id === "stripe-webhook" || id === "stripe") return { kind: "stripe", name: null };
  if (id === "system" || id === "cron") return { kind: "system", name: null };
  if (id === "channex") return { kind: "channex", name: null };
  if (id.startsWith("api")) return { kind: "api", name: id.slice(4) || null };
  return { kind: "unknown", name: id || null };
}

export type SourceKind = "online" | "reception" | "ota" | "unknown";
export type BookingSource = { kind: SourceKind; channel: string; by: Actor | null };

/** Where a booking was made. Engine bookings carry their booking session; OTA bookings their external channel;
 *  a booking created in the PMS has a 'created' history row with the staff user. */
export function bookingSource(b: { channel?: unknown; booking_session_id?: unknown; external_channel?: unknown; created_by?: unknown; created_by_name?: unknown }): BookingSource {
  const channel = String(b.channel ?? "direct");
  if (b.external_channel) return { kind: "ota", channel: String(b.external_channel), by: { kind: "channex", name: null } };
  if (b.booking_session_id !== null && b.booking_session_id !== undefined && String(b.booking_session_id) !== "") return { kind: "online", channel, by: { kind: "online", name: null } };
  const by = b.created_by === null || b.created_by === undefined ? null : actorOf(b.created_by, {}, b.created_by_name ? String(b.created_by_name) : null);
  if (by?.kind === "staff") return { kind: "reception", channel, by };
  if (by?.kind === "online") return { kind: "online", channel, by };
  if (by?.kind === "channex") return { kind: "ota", channel, by };
  return { kind: "unknown", channel, by };
}

export const HISTORY_FIELDS = ["status", "room_id", "check_in", "check_out", "adults", "children", "total_cents", "balance_cents", "guest_name", "guest_email", "guest_phone", "rate_policy"] as const;
export type HistoryField = (typeof HISTORY_FIELDS)[number];
export type FieldChange = { field: HistoryField; from: string; to: string };

function parse(json: unknown): Record<string, unknown> {
  if (json && typeof json === "object") return json as Record<string, unknown>;
  try { const v = JSON.parse(String(json ?? "{}")); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

/** The fields that differ between the stored before/after rows (only fields present on both sides). */
export function changedFields(before: unknown, after: unknown, rooms: Record<string, string> = {}): FieldChange[] {
  const a = parse(before), b = parse(after);
  const show = (f: HistoryField, v: unknown) => {
    if (v === null || v === undefined || v === "") return "—";
    if (f === "room_id") return rooms[String(v)] ?? `#${v}`;
    return String(v);
  };
  const out: FieldChange[] = [];
  for (const f of HISTORY_FIELDS) {
    if (!(f in a) || !(f in b)) continue;
    if (String(a[f] ?? "") === String(b[f] ?? "")) continue;
    out.push({ field: f, from: show(f, a[f]), to: show(f, b[f]) });
  }
  return out;
}

export type HistoryEvent = {
  at: number;
  actor: Actor;
  /** i18n suffix: hist.action.<action>, hist.folio.<type> or hist.log.<entity> */
  kind: "created" | "change" | "folio" | "log" | "checkin";
  action: string;
  changes: FieldChange[];
  amountCents: number | null;
  detail: string;
  ip: string;
};

type AuditRow = { id: number | string; actor_id: string; action: string; before_json: string; after_json: string; created_at: number | string; actor_name?: string | null };
type FolioRow = { id: number | string; entry_type: string; description: string; amount_cents: number | string; actor_id?: string | null; actor_name?: string | null; created_at: number | string };
type LogRow = { id: number | string; entity_name: string; action: string; user_id: number | string | null; display_name?: string | null; ip_address?: string | null; created_at: number | string };

/** Entity names of audit_logs rows that add something the other sources do not show. 'reservation' and
 *  'folio_entry' are left out: the same change is already in reservation_audit / folio_entries. */
export const LOG_ENTITIES = ["folio", "reservation_payment", "transfer_request", "fiscal_document", "checkin_link", "manage_link", "guest_identity"] as const;

export function buildTimeline(input: {
  booking: { created_at: number | string; channel?: unknown; booking_session_id?: unknown; external_channel?: unknown };
  audit: AuditRow[];
  folio: FolioRow[];
  logs: LogRow[];
  checkins: { submitted_at: number | string }[];
  rooms?: Record<string, string>;
}): HistoryEvent[] {
  const rooms = input.rooms ?? {};
  const events: HistoryEvent[] = [];
  const created = input.audit.find((a) => a.action === "created");
  if (!created) {
    const src = bookingSource(input.booking);
    events.push({ at: Number(input.booking.created_at), actor: src.by ?? { kind: "unknown", name: null }, kind: "created", action: "created", changes: [], amountCents: null, detail: "", ip: "" });
  }
  for (const a of input.audit) {
    const actor = actorOf(a.actor_id, {}, a.actor_name);
    if (a.action === "created") { events.push({ at: Number(a.created_at), actor, kind: "created", action: "created", changes: [], amountCents: null, detail: "", ip: "" }); continue; }
    events.push({ at: Number(a.created_at), actor, kind: "change", action: a.action, changes: changedFields(a.before_json, a.after_json, rooms), amountCents: null, detail: "", ip: "" });
  }
  for (const f of input.folio) {
    if (!Number(f.created_at)) continue;
    events.push({ at: Number(f.created_at), actor: actorOf(f.actor_id, {}, f.actor_name), kind: "folio", action: f.entry_type, changes: [], amountCents: Number(f.amount_cents), detail: String(f.description ?? ""), ip: "" });
  }
  for (const l of input.logs) {
    events.push({ at: Number(l.created_at), actor: l.user_id === null || l.user_id === undefined ? { kind: "system", name: null } : actorOf(String(l.user_id), {}, l.display_name), kind: "log", action: l.entity_name, changes: [], amountCents: null, detail: String(l.action ?? ""), ip: String(l.ip_address ?? "") });
  }
  for (const c of input.checkins) {
    if (Number(c.submitted_at)) events.push({ at: Number(c.submitted_at), actor: { kind: "guest", name: null }, kind: "checkin", action: "checkin_online", changes: [], amountCents: null, detail: "", ip: "" });
  }
  // newest first; at the same instant the creation is listed last (it happened first)
  return events.sort((x, y) => (y.at - x.at) || (Number(x.kind === "created") - Number(y.kind === "created")));
}
