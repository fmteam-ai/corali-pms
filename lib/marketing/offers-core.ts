// Social Manager S3 — marketing offers with guard rails and owner approval. Reuses the existing promo-code engine:
// the code is a row in `coupons` (purpose 'marketing') that is created INACTIVE and becomes active only when the owner
// approves the exact proposal (content hash) — from the Approval Center (source «marketing_offers», permission
// marketing.approve, owner-only by default). There is no automatic discount anywhere: nothing here runs on a timer,
// nothing activates without a person, and the guard rails are re-checked at the moment of approval.
// Guard rails: maximum discount, minimum margin (needs the owner's cost per room night — unknown → refused), an expiry
// within the owner's limit, a use limit, and written terms in Greek and English (L10: clear terms, expiry, final price).
// Alias-free so tests can import it.
import { createHash } from "node:crypto";
import type { MarketingSettings } from "./opportunities-core.ts";

export type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

export type OfferProposal = {
  code: string; discountType: "percentage" | "fixed"; discountValue: number;
  /** Booking window: the code can be used from validFrom up to validTo (= expiry), hotel dates. */
  validFrom: string; validTo: string;
  /** Stay nights the code may cover (YYYY-MM-DD), optional. */
  stayFrom: string | null; stayTo: string | null;
  maxUses: number; combinable: boolean;
  termsEl: string; termsEn: string;
  opportunityId: string | null; cid: string | null;
};
export type GuardProblem =
  | "CODE_INVALID" | "DISCOUNT_INVALID" | "DISCOUNT_TOO_HIGH" | "EXPIRY_INVALID" | "EXPIRED" | "STARTS_AFTER_EXPIRY" | "EXPIRY_TOO_FAR"
  | "STAY_WINDOW_INVALID" | "MAX_USES_INVALID" | "TERMS_MISSING" | "MARGIN_UNKNOWN" | "MARGIN_TOO_LOW";
export type GuardContext = { today: string; referenceAdrCents: number; paymentFeePercent: number };
export type GuardResult = { ok: boolean; problems: GuardProblem[]; discountPercent: number | null; marginPercent: number | null; netPerNightCents: number | null };

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (d: unknown): d is string => typeof d === "string" && DATE_RE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const days = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim().slice(0, max) : "");

/** Untrusted input → proposal (shape only; the guard decides whether it is acceptable). */
export function normalizeProposal(raw: Record<string, unknown>): OfferProposal {
  const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? Math.trunc(x) : NaN; };
  const id = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v.trim()) ? v.trim() : null);
  return {
    code: text(raw.code, 40).toUpperCase().replace(/\s+/g, ""),
    discountType: raw.discountType === "fixed" ? "fixed" : "percentage",
    discountValue: n(raw.discountValue),
    validFrom: text(raw.validFrom, 10), validTo: text(raw.validTo, 10),
    stayFrom: raw.stayFrom ? text(raw.stayFrom, 10) : null, stayTo: raw.stayTo ? text(raw.stayTo, 10) : null,
    maxUses: n(raw.maxUses), combinable: raw.combinable === true,
    termsEl: text(raw.termsEl, 1000), termsEn: text(raw.termsEn, 1000),
    opportunityId: id(raw.opportunityId), cid: id(raw.cid),
  };
}

/** Exactly what the owner approves: a stable JSON (fixed key order). Its SHA-256 is the approval's content hash. */
export function canonicalContent(p: OfferProposal): string {
  return JSON.stringify({ code: p.code, discountType: p.discountType, discountValue: p.discountValue, validFrom: p.validFrom, validTo: p.validTo, stayFrom: p.stayFrom, stayTo: p.stayTo, maxUses: p.maxUses, combinable: p.combinable, termsEl: p.termsEl, termsEn: p.termsEn, opportunityId: p.opportunityId, cid: p.cid });
}
export const proposalHash = (p: OfferProposal) => createHash("sha256").update(canonicalContent(p), "utf8").digest("hex");

/**
 * Guard rails. Margin per night (worst case: a fixed amount taken off a one-night stay) =
 * (price after discount − card fee − direct cost per room night) / price after discount.
 */
export function offerGuard(p: OfferProposal, s: MarketingSettings, ctx: GuardContext): GuardResult {
  const problems: GuardProblem[] = [];
  if (!/^[A-Z0-9][A-Z0-9-]{2,39}$/.test(p.code)) problems.push("CODE_INVALID");
  const adr = Math.max(0, Math.trunc(Number(ctx.referenceAdrCents) || 0));
  let discountPercent: number | null = null;
  if (!Number.isInteger(p.discountValue) || p.discountValue <= 0 || (p.discountType === "percentage" && p.discountValue > 100)) problems.push("DISCOUNT_INVALID");
  else discountPercent = p.discountType === "percentage" ? p.discountValue : adr > 0 ? Math.round((p.discountValue / adr) * 1000) / 10 : null;
  if (discountPercent !== null && discountPercent > s.maxDiscountPercent) problems.push("DISCOUNT_TOO_HIGH");
  if (p.discountType === "fixed" && adr <= 0 && !problems.includes("DISCOUNT_INVALID")) problems.push("MARGIN_UNKNOWN");
  if (!validDate(p.validFrom) || !validDate(p.validTo)) problems.push("EXPIRY_INVALID");
  else {
    if (p.validTo < ctx.today) problems.push("EXPIRED");
    if (p.validFrom > p.validTo) problems.push("STARTS_AFTER_EXPIRY");
    if (days(ctx.today, p.validTo) > s.maxOfferValidityDays) problems.push("EXPIRY_TOO_FAR");
  }
  if ((p.stayFrom && !validDate(p.stayFrom)) || (p.stayTo && !validDate(p.stayTo)) || (p.stayFrom && p.stayTo && p.stayFrom > p.stayTo) || (p.stayTo && p.stayTo < ctx.today)) problems.push("STAY_WINDOW_INVALID");
  if (!Number.isInteger(p.maxUses) || p.maxUses < 1 || p.maxUses > 500) problems.push("MAX_USES_INVALID");
  if (p.termsEl.length < 20 || p.termsEn.length < 20) problems.push("TERMS_MISSING");
  let marginPercent: number | null = null, netPerNightCents: number | null = null;
  if (s.costPerRoomNightCents === null || adr <= 0) { if (!problems.includes("MARGIN_UNKNOWN")) problems.push("MARGIN_UNKNOWN"); }
  else if (discountPercent !== null) {
    const after = p.discountType === "percentage" ? Math.round((adr * (100 - p.discountValue)) / 100) : adr - p.discountValue;
    netPerNightCents = after - Math.round((after * Math.max(0, ctx.paymentFeePercent)) / 100) - s.costPerRoomNightCents;
    marginPercent = after > 0 ? Math.round((netPerNightCents / after) * 1000) / 10 : -100;
    if (marginPercent < s.minMarginPercent) problems.push("MARGIN_TOO_LOW");
  }
  return { ok: problems.length === 0, problems, discountPercent, marginPercent, netPerNightCents };
}

/** Owner-facing reason per guard problem (Greek first). */
export const GUARD_TEXT: Record<GuardProblem, [string, string]> = {
  CODE_INVALID: ["Κωδικός: 3–40 κεφαλαία λατινικά, αριθμοί ή «-».", "Code: 3–40 capital Latin letters, digits or «-»."],
  DISCOUNT_INVALID: ["Μη έγκυρη έκπτωση.", "Invalid discount."],
  DISCOUNT_TOO_HIGH: ["Η έκπτωση ξεπερνά το μέγιστο που έχετε ορίσει.", "The discount exceeds your maximum."],
  EXPIRY_INVALID: ["Ορίστε ημερομηνίες έναρξης και λήξης.", "Set start and expiry dates."],
  EXPIRED: ["Η λήξη είναι στο παρελθόν.", "The expiry is in the past."],
  STARTS_AFTER_EXPIRY: ["Η έναρξη είναι μετά τη λήξη.", "Starts after it expires."],
  EXPIRY_TOO_FAR: ["Η λήξη είναι πιο μακριά από το όριο που έχετε ορίσει.", "The expiry is further away than your limit."],
  STAY_WINDOW_INVALID: ["Μη έγκυρες ημερομηνίες διαμονής.", "Invalid stay dates."],
  MAX_USES_INVALID: ["Ορίστε όριο χρήσεων (1–500).", "Set a use limit (1–500)."],
  TERMS_MISSING: ["Γράψτε σαφείς όρους στα ελληνικά και στα αγγλικά.", "Write clear terms in Greek and English."],
  MARGIN_UNKNOWN: ["Άγνωστο περιθώριο: ορίστε κόστος ανά διανυκτέρευση (και χρειάζεται μέση τιμή).", "Margin unknown: set the cost per room night (an average rate is also needed)."],
  MARGIN_TOO_LOW: ["Το περιθώριο μετά την έκπτωση είναι κάτω από το ελάχιστο που έχετε ορίσει.", "The margin after the discount is below your minimum."],
};

// ───────────────────────────── storage (transaction-scoped; `tx` is one transaction) ─────────────────────────────

/**
 * Store a proposal: the coupon (INACTIVE, purpose 'marketing') + the marketing_offers row, only when the guard passes.
 * Returns the offer id. Throws GUARD_FAILED / CODE_TAKEN.
 */
export async function proposeOffer(tx: Q, ownerId: string, actorId: number | null, p: OfferProposal, s: MarketingSettings, ctx: GuardContext, now = Date.now()): Promise<{ id: number; couponId: number; guard: GuardResult }> {
  const guard = offerGuard(p, s, ctx);
  if (!guard.ok) throw Object.assign(new Error("GUARD_FAILED"), { problems: guard.problems });
  const taken = await tx(`SELECT 1 FROM coupons WHERE owner_id=$1 AND upper(code)=$2 UNION ALL SELECT 1 FROM marketing_offers WHERE owner_id=$1 AND code=$2 LIMIT 1`, [ownerId, p.code]);
  if (taken.rows.length) throw new Error("CODE_TAKEN");
  const coupon = await tx(
    `INSERT INTO coupons(owner_id,code,discount_type,discount_value,valid_from,valid_to,max_uses,usage_count,active,combinable,purpose,stay_from,stay_to,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,0,0,$8,'marketing',$9,$10,$11) RETURNING id`,
    [ownerId, p.code, p.discountType, p.discountValue, p.validFrom, p.validTo, p.maxUses, p.combinable ? 1 : 0, p.stayFrom, p.stayTo, now]);
  const couponId = Number(coupon.rows[0].id);
  const content = canonicalContent(p);
  const r = await tx(
    `INSERT INTO marketing_offers(owner_id,coupon_id,code,proposal_json,content_hash,guard_json,status,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6,'pending',$7,$8) RETURNING id`,
    [ownerId, couponId, p.code, content, proposalHash(p), JSON.stringify(guard), actorId, now]);
  return { id: Number(r.rows[0].id), couponId, guard };
}

/**
 * The owner's decision (executor of the Approval Center source «marketing_offers»). Approve re-checks: still pending,
 * proposal unchanged (hash), coupon still exactly as proposed and inactive, guard rails still pass with today's
 * settings — only then the code becomes active. Reject leaves the code inactive. Throws NOT_PENDING, CONTENT_CHANGED,
 * COUPON_CHANGED, GUARD_FAILED.
 */
export async function decideOffer(tx: Q, ownerId: string, offerId: number, approve: boolean, reason: string, actorId: number, s: MarketingSettings, ctx: GuardContext, now = Date.now()): Promise<void> {
  const row = (await tx(`SELECT id,coupon_id,code,proposal_json,content_hash,status FROM marketing_offers WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [ownerId, offerId])).rows[0];
  if (!row) throw new Error("NOT_FOUND");
  if (String(row.status) !== "pending") throw new Error("NOT_PENDING");
  const p = normalizeProposal(JSON.parse(String(row.proposal_json)) as Record<string, unknown>);
  if (proposalHash(p) !== String(row.content_hash) || canonicalContent(p) !== String(row.proposal_json)) throw new Error("CONTENT_CHANGED");
  if (approve) {
    const c = (await tx(`SELECT code,discount_type,discount_value,valid_from,valid_to,max_uses,active,combinable,purpose,stay_from,stay_to FROM coupons WHERE owner_id=$1 AND id=$2 FOR UPDATE`, [ownerId, Number(row.coupon_id)])).rows[0];
    const same = c && String(c.code).toUpperCase() === p.code && String(c.discount_type) === p.discountType && Number(c.discount_value) === p.discountValue && String(c.valid_from) === p.validFrom && String(c.valid_to) === p.validTo
      && Number(c.max_uses) === p.maxUses && Number(c.active) === 0 && Number(c.combinable) === (p.combinable ? 1 : 0) && String(c.purpose) === "marketing" && (c.stay_from ?? null) === p.stayFrom && (c.stay_to ?? null) === p.stayTo;
    if (!same) throw new Error("COUPON_CHANGED");
    const guard = offerGuard(p, s, ctx);
    if (!guard.ok) throw new Error("GUARD_FAILED");
    await tx(`UPDATE coupons SET active=1 WHERE owner_id=$1 AND id=$2 AND active=0`, [ownerId, Number(row.coupon_id)]);
  }
  await tx(`UPDATE marketing_offers SET status=$3,decided_by=$4,decided_at=$5,decision_reason=$6 WHERE owner_id=$1 AND id=$2 AND status='pending'`, [ownerId, offerId, approve ? "approved" : "rejected", actorId, now, String(reason ?? "").slice(0, 300)]);
}

/** The offer behind a promo code, for booking links (booking-links-core OfferState). */
export async function offerStateFor(q: Q, ownerId: string, code: string) {
  const r = (await q(`SELECT m.code,m.status,c.active,c.valid_to FROM marketing_offers m JOIN coupons c ON c.owner_id=m.owner_id AND c.id=m.coupon_id WHERE m.owner_id=$1 AND m.code=$2 LIMIT 1`, [ownerId, String(code).toUpperCase()])).rows[0];
  return r ? { code: String(r.code), status: String(r.status) as "pending" | "approved" | "rejected" | "withdrawn", couponActive: Number(r.active) === 1, validTo: String(r.valid_to) } : null;
}

export async function listOffers(q: Q, ownerId: string, limit = 50) {
  const r = await q(`SELECT m.id,m.code,m.status,m.proposal_json,m.guard_json,m.created_at,m.decided_at,m.decision_reason,c.active,c.usage_count FROM marketing_offers m LEFT JOIN coupons c ON c.owner_id=m.owner_id AND c.id=m.coupon_id WHERE m.owner_id=$1 ORDER BY m.id DESC LIMIT $2`, [ownerId, limit]);
  return r.rows.map((x) => ({ id: Number(x.id), code: String(x.code), status: String(x.status), proposal: JSON.parse(String(x.proposal_json)) as OfferProposal, guard: JSON.parse(String(x.guard_json || "{}")) as GuardResult, active: Number(x.active) === 1, uses: Number(x.usage_count ?? 0), createdAt: Number(x.created_at), decidedAt: x.decided_at === null ? null : Number(x.decided_at), reason: String(x.decision_reason ?? "") }));
}
