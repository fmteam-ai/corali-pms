// Review fix K1 — who sees marketing money. `marketing.analytics` (also held by the read-only role) shows the marketing
// pages; amounts — revenue, ROAS, spend, budgets, costs, prices, contribution — are shown only to users who also hold
// `reports.financial` (owner / manager by default, or an explicit override). For everyone else every money field of
// the API answers / page data is replaced by null (the pages then show «—» / «ΑΓΝΩΣΤΟ»), and the weekly report text,
// which quotes amounts, is withheld. Alias-free so tests can import it.

export const MONEY_PERMISSION = "reports.financial" as const;

/** Keys that carry an amount (or a ratio of amounts). Matched anywhere in the key, case-insensitive. */
export const MONEY_KEY = /(cents|micros|revenue|roas|spend|cost|budget|price|adr|revpar|profit|margin|contribution|commission|amount|eurPerUsd|\bvat)/i;

/** Deep copy with every money leaf (number / string / boolean under a money key) set to null; structure is kept. */
export function redactMoney<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object" && !(v instanceof Date)) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        out[k] = MONEY_KEY.test(k) && (x === null || typeof x !== "object") ? null : walk(x);
      }
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

/** The value as is for a user who may see money, else redacted. */
export const moneyFor = <T,>(mayFinancial: boolean, value: T): T => (mayFinancial ? value : redactMoney(value));

export const REPORT_WITHHELD_EL = "Η εβδομαδιαία αναφορά περιέχει ποσά (έσοδα, δαπάνες, ROAS) και εμφανίζεται μόνο σε χρήστες με δικαίωμα οικονομικών αναφορών.";
