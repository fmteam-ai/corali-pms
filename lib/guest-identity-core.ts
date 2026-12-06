// Directive 2027 §7 Γ+ (1) — CRM / Guest Identity v1. One guest can appear under several bookings with different e-mails,
// OTA relay addresses, or no e-mail at all. This module groups bookings into guest identities, safely:
//  • the same real e-mail (case-insensitive) is the same guest — linked automatically;
//  • OTA relay addresses (…@guest.booking.com, …@m.expediapartnercentral.com, …@guest.airbnb.com) are per-booking aliases
//    of the OTA, NOT the guest's address: never used to link, never used for marketing;
//  • the same phone number under different e-mails, or the same name + country under a relay address, is only a
//    SUGGESTION — staff confirm «same guest» or «different guests»; nothing is merged without that decision;
//  • a staff decision «different» always wins over any automatic or suggested link;
//  • marketing consent stays per e-mail address (as given at check-in) — linking never spreads consent to another address.
// Read-only towards bookings; the only table written is guest_identity_decisions. Alias-free so tests can import it.

export type IdentityBooking = {
  id: number; reference: string; guestName: string; email: string; phone: string; country: string; channel: string; status: string;
  checkIn: string; checkOut: string; totalCents: number; createdAt: number;
};
export type Decision = { a: string; b: string; same: boolean };
export type Identity = {
  key: string; keys: string[]; name: string; emails: string[]; relayEmails: string[]; phones: string[]; country: string;
  bookings: number[]; stays: number; nights: number; valueCents: number; directStays: number; otaStays: number; channels: Record<string, number>;
  firstStay: string | null; lastStay: string | null; nextStay: string | null;
};
export type Suggestion = { a: string; b: string; reason: "same_phone" | "same_name_country"; nameA: string; nameB: string; detail: string };

const RELAY = /@(guest\.booking\.com|m\.expediapartnercentral\.com|expediapartnercentral\.com|guest\.airbnb\.com|reply\.airbnb\.com|agoda-messaging\.com|guest\.trip\.com)$/i;
const OWN = new Set(["direct", "phone", "walk_in", "email", "website", "pms"]);
const NOT_COUNTED = new Set(["cancelled", "no_show"]);

export const normalizeEmail = (e: string) => e.trim().toLowerCase();
export const isRelayEmail = (e: string) => RELAY.test(normalizeEmail(e));
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Digits only, international form when it can be told: 00… → …, Greek 10-digit (2…/69…) → 30…; null if under 8 digits. */
export function normalizePhone(p: string): string | null {
  let d = String(p ?? "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  else if (d.startsWith("00")) d = d.slice(2);
  d = d.replace(/\D/g, "");
  if (/^(2\d{9}|69\d{8})$/.test(d)) d = `30${d}`;
  return d.length >= 8 && d.length <= 15 ? d : null;
}
export const normalizeName = (n: string) => n.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z\u0370-\u03ff ]/g, " ").replace(/\s+/g, " ").trim();

/** The automatic key of one booking: its real e-mail, else the booking itself (never a relay address or a phone). */
export function bookingKey(b: IdentityBooking): string {
  const e = normalizeEmail(b.email ?? "");
  return e && EMAIL_RE.test(e) && !isRelayEmail(e) ? `e:${e}` : `b:${b.id}`;
}
const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** Group bookings into identities and list the links staff should decide. */
export function resolveIdentities(bookings: IdentityBooking[], decisions: Decision[], today: string): { identities: Identity[]; suggestions: Suggestion[] } {
  const keys = [...new Set(bookings.map(bookingKey))];
  const parent = new Map(keys.map((k) => [k, k]));
  const find = (k: string): string => { let r = k; while (parent.get(r) !== r) r = parent.get(r)!; parent.set(k, r); return r; };
  const different = new Set(decisions.filter((d) => !d.same).map((d) => pairKey(d.a, d.b)));
  const members = (root: string) => keys.filter((k) => find(k) === root);
  // A «same» decision links two keys unless it would put two keys staff called «different» into one identity.
  for (const d of decisions.filter((x) => x.same)) {
    if (!parent.has(d.a) || !parent.has(d.b)) continue;
    const ra = find(d.a), rb = find(d.b);
    if (ra === rb) continue;
    const ma = members(ra), mb = members(rb);
    if (ma.some((x) => mb.some((y) => different.has(pairKey(x, y))))) continue;
    parent.set(rb, ra);
  }
  const byKey = new Map<string, IdentityBooking[]>();
  for (const b of bookings) { const k = bookingKey(b); byKey.set(k, [...(byKey.get(k) ?? []), b]); }
  const groups = new Map<string, IdentityBooking[]>();
  for (const [k, list] of byKey) { const r = find(k); groups.set(r, [...(groups.get(r) ?? []), ...list]); }
  const identities: Identity[] = [];
  const rootOf = new Map<string, string>();
  for (const [root, list] of groups) {
    list.sort((x, y) => y.createdAt - x.createdAt);
    const counted = list.filter((b) => !NOT_COUNTED.has(b.status));
    const channels: Record<string, number> = {};
    for (const b of counted) { const c = (b.channel || "direct").toLowerCase(); channels[c] = (channels[c] ?? 0) + 1; }
    const nights = counted.reduce((a, b) => a + Math.max(0, Math.round((Date.parse(`${b.checkOut}T00:00:00Z`) - Date.parse(`${b.checkIn}T00:00:00Z`)) / 86_400_000)), 0);
    const past = counted.filter((b) => b.checkIn < today).map((b) => b.checkIn).sort(), future = counted.filter((b) => b.checkIn >= today).map((b) => b.checkIn).sort();
    const emails = [...new Set(list.map((b) => normalizeEmail(b.email ?? "")).filter((e) => e && EMAIL_RE.test(e) && !isRelayEmail(e)))];
    const ks = members(root);
    for (const k of ks) rootOf.set(k, root);
    identities.push({
      key: root, keys: ks.sort(), name: list[0].guestName, emails, relayEmails: [...new Set(list.map((b) => normalizeEmail(b.email ?? "")).filter(isRelayEmail))],
      phones: [...new Set(list.map((b) => normalizePhone(b.phone)).filter((p): p is string => Boolean(p)))], country: list.find((b) => b.country)?.country ?? "",
      bookings: list.map((b) => b.id), stays: counted.length, nights, valueCents: counted.reduce((a, b) => a + b.totalCents, 0),
      directStays: counted.filter((b) => OWN.has((b.channel || "direct").toLowerCase())).length, otaStays: counted.filter((b) => !OWN.has((b.channel || "direct").toLowerCase())).length,
      channels, firstStay: past[0] ?? future[0] ?? null, lastStay: past.at(-1) ?? null, nextStay: future[0] ?? null,
    });
  }
  // Suggestions: identities sharing a phone, or (a relay-only booking) the same name + country as another identity.
  const decided = new Set(decisions.map((d) => pairKey(d.a, d.b)));
  const suggestions: Suggestion[] = [];
  const seen = new Set<string>();
  const add = (x: Identity, y: Identity, reason: Suggestion["reason"], detail: string) => {
    if (x.key === y.key) return;
    const p = pairKey(x.key, y.key);
    if (seen.has(p) || x.keys.some((a) => y.keys.some((b) => decided.has(pairKey(a, b))))) return;
    seen.add(p);
    suggestions.push({ a: x.key < y.key ? x.key : y.key, b: x.key < y.key ? y.key : x.key, reason, nameA: (x.key < y.key ? x : y).name, nameB: (x.key < y.key ? y : x).name, detail });
  };
  const byPhone = new Map<string, Identity[]>();
  for (const i of identities) for (const p of i.phones) byPhone.set(p, [...(byPhone.get(p) ?? []), i]);
  for (const [p, list] of byPhone) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) add(list[i], list[j], "same_phone", `…${p.slice(-4)}`);
  const byName = new Map<string, Identity[]>();
  for (const i of identities) { const n = normalizeName(i.name); if (n.split(" ").length >= 2) { const k = `${n}|${i.country.toUpperCase()}`; byName.set(k, [...(byName.get(k) ?? []), i]); } }
  for (const list of byName.values()) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    // Name + country alone is weak: suggest only when one side has no real e-mail (an OTA guest), never between two real e-mails.
    if (list[i].emails.length && list[j].emails.length) continue;
    add(list[i], list[j], "same_name_country", list[i].country || "—");
  }
  identities.sort((a, b) => b.stays - a.stays || b.valueCents - a.valueCents);
  return { identities, suggestions };
}

// ───────────── database ─────────────
type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
const KEY_RE = /^(e:[^\s|]{3,254}|b:\d{1,18})$/;

export async function loadIdentities(q: Q, ownerId: string, today: string) {
  const [b, d] = await Promise.all([
    q(`SELECT id,reference,guest_name,COALESCE(guest_email,'') AS guest_email,COALESCE(guest_phone,'') AS guest_phone,COALESCE(guest_country,'') AS guest_country,channel,status,check_in,check_out,total_cents,created_at FROM bookings WHERE owner_id=$1 ORDER BY id`, [ownerId]),
    q(`SELECT key_a,key_b,same FROM guest_identity_decisions WHERE owner_id=$1`, [ownerId]),
  ]);
  const bookings: IdentityBooking[] = b.rows.map((r) => ({ id: Number(r.id), reference: String(r.reference), guestName: String(r.guest_name ?? ""), email: String(r.guest_email), phone: String(r.guest_phone), country: String(r.guest_country), channel: String(r.channel ?? "direct"), status: String(r.status), checkIn: String(r.check_in), checkOut: String(r.check_out), totalCents: Number(r.total_cents), createdAt: Number(r.created_at) }));
  const decisions: Decision[] = d.rows.map((r) => ({ a: String(r.key_a), b: String(r.key_b), same: Boolean(r.same) }));
  return { ...resolveIdentities(bookings, decisions, today), decisions: decisions.length, bookings: bookings.length };
}

/** Staff decision on a pair of keys: «same guest» or «different guests». Re-deciding replaces the earlier decision. */
export async function decideIdentity(q: Q, ownerId: string, a: string, b: string, same: boolean, actor: number, now = Date.now()) {
  if (!KEY_RE.test(a) || !KEY_RE.test(b) || a === b) throw Error("INVALID_KEY");
  const [x, y] = a < b ? [a, b] : [b, a];
  // Both keys must exist for this owner (an e-mail on one of its bookings, or one of its booking ids).
  for (const k of [x, y]) {
    const r = k.startsWith("e:")
      ? await q(`SELECT 1 FROM bookings WHERE owner_id=$1 AND lower(guest_email)=$2 LIMIT 1`, [ownerId, k.slice(2)])
      : await q(`SELECT 1 FROM bookings WHERE owner_id=$1 AND id=$2`, [ownerId, Number(k.slice(2))]);
    if (!r.rows.length) throw Error("NOT_FOUND");
  }
  await q(`INSERT INTO guest_identity_decisions(owner_id,key_a,key_b,same,decided_by,decided_at) VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT(owner_id,key_a,key_b) DO UPDATE SET same=$4,decided_by=$5,decided_at=$6`, [ownerId, x, y, same, actor, now]);
}
