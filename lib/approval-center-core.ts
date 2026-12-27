// Commercial 2027 §7 + Directive §4 — Unified Approval Center. Every commercial action that needs a person's
// approval, from every module, in one list (PMS and phone — the same responsive page) — and, for the sources marked
// «decidable», approve / reject right there through ONE safe procedure:
//  • permission: the source's own permission (and the module's own checks, which still run);
//  • exact content: the decision carries the SHA-256 of what the person saw; the item is re-read and re-hashed just
//    before execution — anything changed → CONTENT_CHANGED, nothing runs;
//  • expiry: an item older than the source's limit cannot be approved from here (EXPIRED → open it in its module);
//    a page older than 30 minutes cannot decide (STALE_VIEW → reload);
//  • idempotency: each click carries a key; the same key twice returns the first result and runs nothing again;
//  • concurrency: one decision per item (unique claim row) — a second person, a second tab or the module's own page
//    at the same moment gets ALREADY_DECIDED, and the module's own «WHERE status='pending'» still guards it;
//  • history: every attempt (also refusals and failures) is a row in approval_decisions.
// Alias-free so tests can import it.
import { createHash } from "node:crypto";

export type ApprovalSource = {
  key: string; permission: string; href: string; el: string; en: string;
  /** count + oldest created_at (ms) of what waits; `$1` owner. */
  sql: string;
};

export const APPROVAL_SOURCES: ApprovalSource[] = [
  { key: "assistant_actions", permission: "reservations.write", href: "/pms", el: "Ενέργειες που πρότεινε ο βοηθός AI", en: "Actions proposed by the AI assistant",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM assistant_actions WHERE owner_id=$1 AND status='pending'` },
  { key: "guest_orders", permission: "folios.write", href: "/pms/guest-orders", el: "Αιτήματα επισκεπτών (late check-out, αναβάθμιση, extras)", en: "Guest requests (late check-out, upgrade, extras)",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM guest_orders WHERE owner_id=$1 AND status='pending'` },
  { key: "partner_changes", permission: "integrations.write", href: "/pms/partners", el: "Αλλαγές καταλόγου / τιμών συνεργατών", en: "Partner catalogue / price changes",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM partner_change_requests WHERE owner_id=$1 AND status='pending'` },
  { key: "partner_offers", permission: "integrations.write", href: "/pms/partners", el: "Προσφορές συνεργατών προς επισκέπτες", en: "Partner offers to guests",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM partner_offers WHERE owner_id=$1 AND status='pending'` },
  { key: "social_posts", permission: "integrations.write", href: "/pms/social", el: "Αναρτήσεις social (πρόχειρα προς έγκριση)", en: "Social posts (drafts to approve)",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM social_posts WHERE owner_id=$1 AND status='draft' AND approved_by IS NULL` },
  { key: "campaigns", permission: "integrations.write", href: "/pms/campaigns", el: "Μαζικά μηνύματα (πρόχειρα, χωρίς έγκριση περιεχομένου)", en: "Bulk messages (drafts, content not approved)",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM campaigns WHERE owner_id=$1 AND status='draft' AND approved_hash IS NULL` },
  // S2: photos / videos waiting for a person to confirm rights (creator, licence, people pictured, consent). Not
  // decidable from the center: the confirmation needs its required fields, filled in on the assets page.
  { key: "asset_rights", permission: "marketing.draft", href: "/pms/marketing/assets", el: "Φωτογραφίες / βίντεο χωρίς επιβεβαίωση δικαιωμάτων", en: "Photos / videos without confirmed rights",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM marketing_assets WHERE owner_id=$1 AND status='PENDING_RIGHTS'` },
  // Social Manager S3: promo codes for marketing — inactive until the owner approves the exact proposal (never automatic).
  { key: "marketing_offers", permission: "marketing.approve", href: "/pms/marketing/opportunities", el: "Προσφορές marketing (κωδικοί έκπτωσης προς έγκριση)", en: "Marketing offers (promo codes to approve)",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM marketing_offers WHERE owner_id=$1 AND status='pending'` },
  // Social Manager S4: Meta ad campaigns — created on Meta (PAUSED) only after the owner approves the exact proposal.
  { key: "ad_campaigns", permission: "marketing.approve", href: "/pms/marketing/ads", el: "Διαφημίσεις Meta (προτάσεις προς έγκριση)", en: "Meta ads (proposals to approve)",
    sql: `SELECT count(*)::int n,min(r.created_at)::bigint oldest FROM ad_approval_requests r JOIN ad_campaigns c ON c.owner_id=r.owner_id AND c.id=r.campaign_id WHERE r.owner_id=$1 AND r.status='pending' AND c.status='pending_approval' AND c.approval_request_id=r.id` },
  // Social Manager S6: inbox conversations that wait for a person (open leads the rules sent to staff). Not decidable
  // from the center: the reply is written / checked in the inbox.
  { key: "inbox_leads", permission: "marketing.inbox", href: "/pms/marketing/inbox", el: "Μηνύματα / σχόλια social που περιμένουν απάντηση από άνθρωπο", en: "Social messages / comments waiting for a person's reply",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM marketing_leads WHERE owner_id=$1 AND status IN ('new','assigned') AND needs_human` },
  // Social Manager S5: content items (post / Story / Reel / TikTok package) whose checks passed — the owner approves
  // the exact content, one by one or the whole week / month (each item keeps its own hash).
  { key: "marketing_content", permission: "marketing.approve", href: "/pms/marketing/calendar", el: "Περιεχόμενο social προς έγκριση (Content Studio)", en: "Social content to approve (Content Studio)",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM content_items WHERE owner_id=$1 AND status='pending_approval'` },
  // Social Manager S7: weekly continuous-improvement proposals. Approving one records the owner's decision only — the
  // system never raises a budget or acts by itself; the owner then makes the change in its module (with its own approval).
  { key: "marketing_proposals", permission: "marketing.approve", href: "/pms/marketing", el: "Προτάσεις βελτίωσης marketing (εβδομαδιαία αξιολόγηση)", en: "Marketing improvement proposals (weekly review)",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM marketing_proposals WHERE owner_id=$1 AND status='pending'` },
  { key: "paid_no_room", permission: "reports.financial", href: "/pms/payments?tab=unbooked", el: "Πληρωμές χωρίς δωμάτιο (επιστροφή / επικοινωνία)", en: "Payments without a room (refund / contact)",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM booking_sessions s WHERE owner_id=$1 AND status='paid_no_room' AND NOT EXISTS (SELECT 1 FROM unbooked_payment_resolutions u WHERE u.owner_id=s.owner_id AND u.session_id=s.id AND u.state IN ('refunded','resolved'))` },
];

export type ApprovalRow = { key: string; label: string; href: string; count: number; oldestAt: number | null; ageHours: number | null; error: boolean };

type Q = (sql: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

/**
 * What waits, per source the user may act on. A source whose query fails is shown as «could not be read» (error),
 * never as «nothing waits» — an empty list must mean nothing is waiting.
 */
export async function loadApprovals(q: Q, ownerId: string, may: (permission: string) => boolean, lang: "el" | "en", now = Date.now()): Promise<ApprovalRow[]> {
  const visible = APPROVAL_SOURCES.filter((s) => may(s.permission));
  return Promise.all(visible.map(async (s) => {
    try {
      const r = (await q(s.sql, [ownerId])).rows[0] ?? {};
      const count = Number(r.n ?? 0), oldest = r.oldest === null || r.oldest === undefined ? null : Number(r.oldest);
      return { key: s.key, label: s[lang], href: s.href, count, oldestAt: oldest, ageHours: oldest ? Math.max(0, Math.floor((now - oldest) / 3_600_000)) : null, error: false };
    } catch {
      return { key: s.key, label: s[lang], href: s.href, count: 0, oldestAt: null, ageHours: null, error: true };
    }
  })).then((rows) => rows.sort((a, b) => Number(b.error) - Number(a.error) || b.count - a.count));
}

/** Total waiting, or null when any source could not be read (the headline then says «unknown», never 0). */
export const totalWaiting = (rows: ApprovalRow[]): number | null => (rows.some((r) => r.error) ? null : rows.reduce((s, r) => s + r.count, 0));

// ───────────────────────────── decisions from the center (Directive §4) ─────────────────────────────

export type Decidable = {
  key: string; permission: string; maxAgeDays: number; reasonRequired: boolean;
  /** Pending items: id, title_el, title_en, content (text: exactly what is approved), created_at. `$1` owner, optional `$2` id. */
  itemsSql: string;
};

const pendingItems = (from: string, cols: string, where: string) => (one: boolean) => `SELECT ${cols} FROM ${from} WHERE ${where}${one ? " AND x.id=$2" : ""} ORDER BY x.created_at,x.id LIMIT 200`;

const SQL = {
  assistant_actions: pendingItems("assistant_actions x", `x.id,x.summary_el AS title_el,x.summary_en AS title_en,json_build_object('type',x.type,'payload',x.payload_json)::text AS content,x.created_at`, `x.owner_id=$1 AND x.status='pending'`),
  guest_orders: pendingItems(`guest_orders x JOIN bookings b ON b.owner_id=x.owner_id AND b.id=x.booking_id`,
    `x.id,(x.title_el || ' — ' || b.reference || ' · ' || b.guest_name) AS title_el,(x.title_guest || ' — ' || b.reference || ' · ' || b.guest_name) AS title_en,
     json_build_object('kind',x.kind,'booking',x.booking_id,'title',x.title_el,'qty',x.quantity,'amount_cents',x.amount_cents,'date',x.service_date,'time',x.service_time,'room_type',x.room_type,'note',x.note)::text AS content,x.created_at`,
    `x.owner_id=$1 AND x.status='pending'`),
  partner_changes: pendingItems(`partner_change_requests x JOIN partners p ON p.owner_id=x.owner_id AND p.id=x.partner_id`,
    `x.id,(p.name || ': αλλαγή υπηρεσίας/τιμής') AS title_el,(p.name || ': service/price change') AS title_en,json_build_object('partner',x.partner_id,'item',x.item_id,'payload',x.payload_json)::text AS content,x.created_at`,
    `x.owner_id=$1 AND x.status='pending'`),
  partner_offers: pendingItems(`partner_offers x JOIN partners p ON p.owner_id=x.owner_id AND p.id=x.partner_id`,
    `x.id,(p.name || ': ' || x.title_el) AS title_el,(p.name || ': ' || x.title_en) AS title_en,
     json_build_object('partner',x.partner_id,'title_el',x.title_el,'title_en',x.title_en,'body_el',x.body_el,'body_en',x.body_en,'discount',x.discount_percent::text,'code',x.code,'from',x.starts_on,'to',x.ends_on,'guests_only',x.guests_only,'max_uses',x.max_uses,'time_from',x.time_from,'time_to',x.time_to)::text AS content,x.created_at`,
    `x.owner_id=$1 AND x.status='pending'`),
  marketing_offers: pendingItems("marketing_offers x",
    `x.id,('Προσφορά marketing: ' || x.code) AS title_el,('Marketing offer: ' || x.code) AS title_en,x.proposal_json AS content,x.created_at`,
    `x.owner_id=$1 AND x.status='pending'`),
  // Item = one submission (ad_approval_requests.id): a changed campaign is a new item needing a new decision.
  ad_campaigns: pendingItems("ad_approval_requests x JOIN ad_campaigns c ON c.owner_id=x.owner_id AND c.id=x.campaign_id",
    `x.id,('Διαφήμιση Meta: ' || c.name) AS title_el,('Meta ad: ' || c.name) AS title_en,c.proposal_json AS content,x.created_at`,
    `x.owner_id=$1 AND x.status='pending' AND c.status='pending_approval' AND c.approval_request_id=x.id`),
  marketing_content: pendingItems("content_items x",
    `x.id,('Περιεχόμενο: ' || x.format || ' · ' || x.language || ' · ' || left(x.caption,60)) AS title_el,('Content: ' || x.format || ' · ' || x.language || ' · ' || left(x.caption,60)) AS title_en,x.canonical_content AS content,x.created_at`,
    `x.owner_id=$1 AND x.status='pending_approval'`),
  marketing_proposals: pendingItems("marketing_proposals x",
    `x.id,('Πρόταση βελτίωσης: ' || x.title_el) AS title_el,('Improvement proposal: ' || x.title_en) AS title_en,x.content,x.created_at`,
    `x.owner_id=$1 AND x.status='pending'`),
};

export const DECIDABLE: Record<string, Decidable> = {
  assistant_actions: { key: "assistant_actions", permission: "reservations.write", maxAgeDays: 7, reasonRequired: false, itemsSql: "" },
  guest_orders: { key: "guest_orders", permission: "folios.write", maxAgeDays: 14, reasonRequired: false, itemsSql: "" },
  partner_changes: { key: "partner_changes", permission: "integrations.write", maxAgeDays: 30, reasonRequired: true, itemsSql: "" },
  partner_offers: { key: "partner_offers", permission: "integrations.write", maxAgeDays: 30, reasonRequired: true, itemsSql: "" },
  marketing_offers: { key: "marketing_offers", permission: "marketing.approve", maxAgeDays: 14, reasonRequired: false, itemsSql: "" },
  ad_campaigns: { key: "ad_campaigns", permission: "marketing.approve", maxAgeDays: 7, reasonRequired: false, itemsSql: "" },
  marketing_content: { key: "marketing_content", permission: "marketing.approve", maxAgeDays: 30, reasonRequired: false, itemsSql: "" },
  marketing_proposals: { key: "marketing_proposals", permission: "marketing.approve", maxAgeDays: 21, reasonRequired: false, itemsSql: "" },
};
for (const k of Object.keys(DECIDABLE)) DECIDABLE[k].itemsSql = SQL[k as keyof typeof SQL](false);
const ONE_SQL = Object.fromEntries(Object.keys(SQL).map((k) => [k, SQL[k as keyof typeof SQL](true)]));

export const STALE_VIEW_MS = 30 * 60_000;
export const STALE_EXECUTING_MS = 10 * 60_000;

export const contentHash = (content: string) => createHash("sha256").update(String(content), "utf8").digest("hex");

export type ApprovalItem = { source: string; id: number; title: string; hash: string; createdAt: number; expired: boolean; content: string };

/** Pending items of the decidable sources the user may act on, each with the hash of its exact content. */
export async function loadDecidableItems(q: Q, ownerId: string, may: (permission: string) => boolean, lang: "el" | "en", now = Date.now()): Promise<{ items: ApprovalItem[]; errors: string[] }> {
  const items: ApprovalItem[] = [], errors: string[] = [];
  for (const d of Object.values(DECIDABLE)) {
    if (!may(d.permission)) continue;
    try {
      for (const r of (await q(d.itemsSql, [ownerId])).rows) {
        const createdAt = Number(r.created_at), content = String(r.content);
        items.push({ source: d.key, id: Number(r.id), title: String(r[lang === "el" ? "title_el" : "title_en"] ?? r.title_el), hash: contentHash(content), createdAt, expired: now - createdAt > d.maxAgeDays * 86_400_000, content });
      }
    } catch { errors.push(d.key); }
  }
  return { items: items.sort((a, b) => a.createdAt - b.createdAt), errors };
}

export type DecisionInput = {
  ownerId: string; source: string; itemId: number; approve: boolean; reason: string; hash: string; viewedAt: number; idempotencyKey: string;
  actor: { id: number; may: (permission: string) => boolean };
};
export type DecisionResult = { outcome: "approved" | "rejected" | "refused" | "failed" | "already_decided"; code: string; replay: boolean };
/** Runs the module's own approve / reject. `hash` = the SHA-256 of the exact content the person approved: executors bind
 * their state change to it (e.g. «… AND content_hash = hash»), so content changed after the center's re-check never runs.
 * Throws on failure (NOT_PENDING / NOT_FOUND / ALREADY_HANDLED = decided elsewhere). */
export type Executor = (input: { ownerId: string; itemId: number; approve: boolean; reason: string; actorId: number; hash: string }) => Promise<void>;

const DECIDED_ELSEWHERE = /^(NOT_PENDING|NOT_FOUND|ALREADY_HANDLED)$/;

/** The one decision procedure. Never throws for business outcomes: every attempt ends as a history row + a result. */
export async function decide(q: Q, x: DecisionInput, executors: Record<string, Executor>, now = Date.now()): Promise<DecisionResult> {
  const key = String(x.idempotencyKey ?? "").trim();
  const record = (outcome: string, code: string) => q(
    `INSERT INTO approval_decisions(owner_id,source,item_id,decision,content_hash,actor_id,idempotency_key,outcome,code,reason,created_at,finished_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) ON CONFLICT DO NOTHING RETURNING id`,
    [x.ownerId, x.source, x.itemId, x.approve ? "approve" : "reject", x.hash, x.actor.id, key, outcome, code, String(x.reason ?? "").slice(0, 300), now]);
  const replay = async (): Promise<DecisionResult | null> => {
    const r = (await q(`SELECT outcome,code FROM approval_decisions WHERE owner_id=$1 AND idempotency_key=$2`, [x.ownerId, key])).rows[0];
    return r ? { outcome: (String(r.outcome) === "executing" ? "already_decided" : String(r.outcome)) as DecisionResult["outcome"], code: String(r.code || (String(r.outcome) === "executing" ? "IN_PROGRESS" : "")), replay: true } : null;
  };
  const refuse = async (code: string): Promise<DecisionResult> => { await record("refused", code); return { outcome: "refused", code, replay: false }; };

  if (!/^[A-Za-z0-9_-]{16,80}$/.test(key)) return { outcome: "refused", code: "INVALID_KEY", replay: false };
  const prior = await replay();
  if (prior) return prior;
  const d = DECIDABLE[x.source];
  if (!d || !executors[x.source]) return refuse("UNKNOWN_SOURCE");
  if (!x.actor.may(d.permission)) return refuse("FORBIDDEN");
  if (!(Number.isFinite(x.viewedAt) && now - x.viewedAt <= STALE_VIEW_MS && x.viewedAt <= now + 60_000)) return refuse("STALE_VIEW");
  if (!x.approve && d.reasonRequired && !String(x.reason ?? "").trim()) return refuse("REASON_REQUIRED");
  // Re-check just before execution: still pending, not expired, same exact content.
  const cur = (await q(ONE_SQL[x.source], [x.ownerId, x.itemId])).rows[0];
  if (!cur) { await record("already_decided", "NOT_PENDING"); return { outcome: "already_decided", code: "NOT_PENDING", replay: false }; }
  if (x.approve && now - Number(cur.created_at) > d.maxAgeDays * 86_400_000) return refuse("EXPIRED");
  if (contentHash(String(cur.content)) !== x.hash) return refuse("CONTENT_CHANGED");
  // Claim: one live decision per item (unique partial index) and per key. Losing the claim = someone else decides.
  const claim = await q(
    `INSERT INTO approval_decisions(owner_id,source,item_id,decision,content_hash,actor_id,idempotency_key,outcome,code,reason,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,'executing','',$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
    [x.ownerId, x.source, x.itemId, x.approve ? "approve" : "reject", x.hash, x.actor.id, key, String(x.reason ?? "").slice(0, 300), now]);
  if (!claim.rows.length) return (await replay()) ?? { outcome: "already_decided", code: "IN_PROGRESS_OR_DECIDED", replay: false };
  const id = Number(claim.rows[0].id);
  // Review §8-6: the module's action has already run (or failed) — recording it is retried, and a final failure to
  // record does not turn a done action into an error for the user (the claim is then released from the history).
  const finish = async (outcome: DecisionResult["outcome"], code: string): Promise<DecisionResult> => {
    for (let i = 0; i < 3; i++) {
      try { await q(`UPDATE approval_decisions SET outcome=$3,code=$4,finished_at=$5 WHERE owner_id=$1 AND id=$2`, [x.ownerId, id, outcome, code, Date.now()]); break; }
      catch (e) { if (i === 2) console.error("approval decision not recorded", id, e); else await new Promise((r) => setTimeout(r, 200 * (i + 1))); }
    }
    return { outcome, code, replay: false };
  };
  try {
    await executors[x.source]({ ownerId: x.ownerId, itemId: x.itemId, approve: x.approve, reason: String(x.reason ?? "").slice(0, 300), actorId: x.actor.id, hash: x.hash });
    return finish(x.approve ? "approved" : "rejected", "");
  } catch (e) {
    const m = e instanceof Error ? e.message : "FAILED";
    return DECIDED_ELSEWHERE.test(m) ? finish("already_decided", m) : finish("failed", /^[A-Z_]{3,40}$/.test(m) ? m : "FAILED");
  }
}

/**
 * Review §8-6: release a decision stuck in «executing» (the worker stopped between the claim and the record) once it
 * is older than STALE_EXECUTING_MS. The module is the truth: if the item is still pending there, the action did not
 * run — the claim becomes «failed / RELEASED» and the item can be decided again; if it is no longer pending, the
 * module decided it — recorded as «already_decided / RELEASED_DECIDED_IN_MODULE». Needs the source's permission.
 */
export async function releaseStuck(q: Q, ownerId: string, decisionId: number, actor: { id: number; may: (permission: string) => boolean }, now = Date.now()) {
  const d = (await q(`SELECT source,item_id,outcome,created_at FROM approval_decisions WHERE owner_id=$1 AND id=$2`, [ownerId, decisionId])).rows[0];
  if (!d) return { ok: false, code: "NOT_FOUND" };
  const src = DECIDABLE[String(d.source)];
  if (!src || !actor.may(src.permission)) return { ok: false, code: "FORBIDDEN" };
  if (String(d.outcome) !== "executing") return { ok: false, code: "NOT_STUCK" };
  if (now - Number(d.created_at) <= STALE_EXECUTING_MS) return { ok: false, code: "TOO_EARLY" };
  const pending = (await q(ONE_SQL[String(d.source)], [ownerId, Number(d.item_id)])).rows.length > 0;
  const [outcome, code] = pending ? ["failed", "RELEASED"] : ["already_decided", "RELEASED_DECIDED_IN_MODULE"];
  const r = await q(`UPDATE approval_decisions SET outcome=$3,code=$4,finished_at=$5,reason=left(reason || $6,300) WHERE owner_id=$1 AND id=$2 AND outcome='executing' RETURNING id`, [ownerId, decisionId, outcome, code, now, ` [released by #${actor.id}]`]);
  return r.rows.length ? { ok: true, code } : { ok: false, code: "NOT_STUCK" };
}

/** The decision history (newest first) and decisions stuck in «executing» (a worker stopped mid-way: check the module). */
export async function decisionHistory(q: Q, ownerId: string, limit = 100, now = Date.now()) {
  const r = await q(`SELECT d.*,u.display_name FROM approval_decisions d LEFT JOIN pms_staff_users u ON u.owner_id=d.owner_id AND u.id=d.actor_id WHERE d.owner_id=$1 ORDER BY d.id DESC LIMIT $2`, [ownerId, limit]);
  return r.rows.map((x) => ({ id: Number(x.id), source: String(x.source), itemId: Number(x.item_id), decision: String(x.decision), outcome: String(x.outcome), code: String(x.code ?? ""), reason: String(x.reason ?? ""), actor: String(x.display_name ?? x.actor_id), at: Number(x.created_at), stuck: String(x.outcome) === "executing" && now - Number(x.created_at) > STALE_EXECUTING_MS }));
}
