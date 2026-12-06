// Commercial 2027 §7 — Unified Approval Center (read-only view). Every commercial action that needs a person's
// approval, from every module, in one list: what waits, how many, since when, and where it is approved. The approval
// itself stays in its own module (its permission checks, audit and «exact content» hashes are unchanged) — this page
// never approves anything, it only points there. A source the user may not act on is not shown to them.
// Alias-free so tests can import it.

export type ApprovalSource = {
  key: string; permission: string; href: string; el: string; en: string;
  /** count + oldest created_at (ms) of what waits; `$1` owner. */
  sql: string;
};

export const APPROVAL_SOURCES: ApprovalSource[] = [
  { key: "assistant_actions", permission: "dashboard.read", href: "/pms", el: "Ενέργειες που πρότεινε ο βοηθός AI", en: "Actions proposed by the AI assistant",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM assistant_actions WHERE owner_id=$1 AND status='pending'` },
  { key: "partner_changes", permission: "integrations.write", href: "/pms/partners", el: "Αλλαγές καταλόγου / τιμών συνεργατών", en: "Partner catalogue / price changes",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM partner_change_requests WHERE owner_id=$1 AND status='pending'` },
  { key: "partner_offers", permission: "integrations.write", href: "/pms/partners", el: "Προσφορές συνεργατών προς επισκέπτες", en: "Partner offers to guests",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM partner_offers WHERE owner_id=$1 AND status='pending'` },
  { key: "social_posts", permission: "integrations.write", href: "/pms/social", el: "Αναρτήσεις social (πρόχειρα προς έγκριση)", en: "Social posts (drafts to approve)",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM social_posts WHERE owner_id=$1 AND status='draft' AND approved_by IS NULL` },
  { key: "campaigns", permission: "integrations.write", href: "/pms/campaigns", el: "Μαζικά μηνύματα (πρόχειρα, χωρίς έγκριση περιεχομένου)", en: "Bulk messages (drafts, content not approved)",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM campaigns WHERE owner_id=$1 AND status='draft' AND approved_hash IS NULL` },
  { key: "paid_no_room", permission: "reports.financial", href: "/pms/payments", el: "Πληρωμές χωρίς δωμάτιο (επιστροφή / επικοινωνία)", en: "Payments without a room (refund / contact)",
    sql: `SELECT count(*)::int n,min(created_at)::bigint oldest FROM booking_sessions WHERE owner_id=$1 AND status='paid_no_room'` },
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

export const totalWaiting = (rows: ApprovalRow[]) => rows.reduce((s, r) => s + r.count, 0);
