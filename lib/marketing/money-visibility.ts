// Review fix K1 — who sees marketing money. `marketing.analytics` (also held by the read-only role) shows the marketing
// pages; amounts — revenue, ROAS, spend, budgets, costs, prices, contribution — are shown only to users who also hold
// `reports.financial` (owner / manager by default, or an explicit override). For everyone else every money field of
// the API answers / page data is replaced by null (the pages then show «—» / «ΑΓΝΩΣΤΟ»), and the weekly report text,
// which quotes amounts, is withheld. Alias-free so tests can import it.

export const MONEY_PERMISSION = "reports.financial" as const;

/**
 * The money fields, by exact key name (second review N4: an explicit list instead of a pattern, so keys such as
 * «address» or «priceFrom…» flags are never nulled by accident). Every `…Cents` / `…Micros` key of the marketing code
 * must be listed here (tests/rbac-audit.test.ts scans the sources); the plain names are ratios / amounts without a unit
 * suffix. Percentages that are settings or rates (commissionPercent, minMarginPercent, occupancy…) are not money.
 */
export const MONEY_FIELDS: ReadonlySet<string> = new Set([
  // amounts in cents / micros (camelCase API shapes)
  "adsSpendCents", "aiCents", "aiCostCents", "amountSpentCents", "capCents", "commissionCents", "contributionBeforeAiCents", "costCents",
  "costPerRoomNightCents", "couponCents", "cpaCents", "dailyBudgetCents", "dailyCents", "dailyLimitCents", "diffCents", "expectedCostCents",
  "extrasCents", "feeCents", "fromCents", "horizonCents", "lifetimeBudgetCents", "maxCents", "maxMonthlyAdsCents", "minCents", "monthCents",
  "monthSpendCents", "monthlyCents", "netPerNightCents", "pauseMinSpendCents", "priceFromCents", "reconcileDiffCents", "referenceAdrCents",
  "refundedCents", "retainedCents", "retainedFromCancellationsCents", "revenueCents", "revenueExVatCents", "roomCents", "roomRevenueCents",
  "spendCapCents", "spendCents", "spentMicros", "stlyCents", "todayCents", "todaySpendCents", "totalCents", "totalSpendCents", "variableCostCents",
  // raw row / event-detail shapes (snake_case)
  "cost_micros", "daily_budget_cents", "daily_limit_cents", "expected_cost_cents", "lifetime_budget_cents", "reconcile_diff_cents", "room_cents",
  "spend_cents", "total_cents",
  // automatic subtitles (speech-to-text): estimate / run cost and the gateway reservation / feature cap
  "costMicros", "costEurCents", "amountMicros", "monthly_cap_cents",
  // ratios and amounts without a unit suffix
  "revenue", "revenueExVat", "roas", "roasGrossOfVat", "spend", "cost", "budget", "price", "adr", "revpar", "profit", "margin", "marginPercent",
  "contribution", "netContribution", "eurPerUsd", "amount", "cents", "micros",
]);

/** Deep copy with every money leaf (number / string / boolean under a money key) set to null; structure is kept. */
export function redactMoney<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object" && !(v instanceof Date)) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        out[k] = MONEY_FIELDS.has(k) && (x === null || typeof x !== "object") ? null : walk(x);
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
