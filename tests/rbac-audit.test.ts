import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { can, permissionKeys, permissionMatrix, roleDefault } from "../lib/security/permissions.ts";
import { auditActionName, clientAddress, redactForAudit } from "../lib/audit-redact.ts";
import { changedFields } from "../lib/audit-diff.ts";

test("role defaults follow the specification", () => {
  // Social Manager plan §2: approving marketing and activating spend are the owner's alone.
  const ownerOnly = new Set<string>(["marketing.approve", "marketing.spend"]);
  for (const key of permissionKeys) {
    assert.equal(can("owner", key), true, `owner ${key}`);
    assert.equal(can("admin", key), !ownerOnly.has(key), `manager ${key}`);
  }
  // Reception: reservations, front desk, CRM, basic billing, housekeeping view.
  for (const key of ["reservations.create", "reservations.edit", "reservations.delete", "folios.write", "housekeeping.read", "pricing.read"] as const) assert.equal(can("reception", key), true, key);
  for (const key of ["housekeeping.write", "pricing.edit", "rooms.edit", "reports.read", "integrations.read", "users.manage", "audit.read"] as const) assert.equal(can("reception", key), false, key);
  // Housekeeping: cleaning, defect capture and (as maintenance staff) defect resolution.
  assert.deepEqual(permissionKeys.filter((k) => can("housekeeping", k)), ["dashboard.read", "rooms.read", "housekeeping.read", "housekeeping.write", "maintenance.resolve", "staff.app"]);
  // Staff (bar, kitchen, …): only the Corali Staff phone app.
  assert.deepEqual(permissionKeys.filter((k) => can("staff", k)), ["staff.app"]);
  // Reception and maintenance staff resolve defects from the tape chart; read-only users cannot.
  assert.equal(can("reception", "maintenance.resolve"), true);
  assert.equal(can("readonly", "maintenance.resolve"), false);
  // Read-only: views and non-financial reports only.
  for (const key of permissionKeys) {
    const allowed = can("readonly", key);
    if (allowed) assert.match(key, /\.read$|^staff\.app$|^marketing\.analytics$/, key);
  }
  assert.equal(can("readonly", "reports.read"), true);
  assert.equal(can("readonly", "reports.financial"), false);
  assert.equal(can("readonly", "folios.read"), false);
  assert.equal(can("readonly", "integrations.read"), false);
});

test("overrides and legacy write parents apply to delete", () => {
  assert.equal(can("reception", "reservations.delete", { "reservations.write": false }), false);
  assert.equal(can("reception", "reservations.delete", { "reservations.write": false, "reservations.delete": true }), true);
  assert.equal(can("readonly", "reports.financial", { "reports.financial": true }), true);
  assert.equal(can("admin", "users.manage", { "users.manage": false }), false);
  assert.equal(roleDefault("reception", "folios.write"), true);
});

test("the permission matrix only references known permissions", () => {
  const known = new Set<string>(permissionKeys);
  for (const row of permissionMatrix) for (const key of Object.values(row.cells)) assert.ok(known.has(key!), `${row.module} ${key}`);
});

test("audit payloads redact credentials and identity documents", () => {
  const out = redactForAudit({ username: "maria", password: "hunter2hunter2", nested: { secretKey: "sk_live_x", webhookSecret: "whsec", documentNumber: "AB123" }, totpCode: "123456", note: "x".repeat(2100), list: [{ apiKey: "k" }] }) as Record<string, unknown>;
  assert.equal(out.username, "maria");
  assert.equal(out.password, "[redacted]");
  assert.equal(out.totpCode, "[redacted]");
  assert.deepEqual(out.nested, { secretKey: "[redacted]", webhookSecret: "[redacted]", documentNumber: "[redacted]" });
  assert.deepEqual(out.list, [{ apiKey: "[redacted]" }]);
  assert.equal(String(out.note).length, 2001);
  assert.equal(redactForAudit({ password: "" }) instanceof Object, true);
});

test("client address and action names", () => {
  assert.equal(clientAddress("203.0.113.7, 10.0.0.1", "10.0.0.1"), "203.0.113.7");
  assert.equal(clientAddress(null, " 198.51.100.2 "), "198.51.100.2");
  assert.equal(clientAddress(null, null), "");
  assert.equal(auditActionName("PATCH", { action: "move" }), "move");
  assert.equal(auditActionName("POST", { kind: "base_rate" }), "post:base_rate");
  assert.equal(auditActionName("PUT", null), "put");
});

test("changed fields compare before and after images", () => {
  assert.deepEqual(changedFields({ base_rate_cents: 8000, code: "101" }, { base_rate_cents: 9000, code: "101" }), [{ field: "base_rate_cents", before: 8000, after: 9000 }]);
  assert.deepEqual(changedFields(null, { name: "x" }), [{ field: "name", before: null, after: "x" }]);
  assert.deepEqual(changedFields({ a: 1 }, { a: 1 }), []);
});

test("K1 marketing money: the read-only role sees the marketing pages (marketing.analytics) but no revenue / ROAS / spend / budgets", async () => {
  const { MONEY_PERMISSION, redactMoney, moneyFor } = await import("../lib/marketing/money-visibility.ts");
  assert.equal(MONEY_PERMISSION, "reports.financial");
  assert.equal(can("readonly", "marketing.analytics"), true);
  assert.equal(can("readonly", MONEY_PERMISSION), false, "read-only: money hidden");
  assert.equal(can("owner", MONEY_PERMISSION), true); assert.equal(can("admin", MONEY_PERMISSION), true);
  const data = { last7: { revenueCents: 1000, roas: 3.2, bookings: 4, byChannel: [{ channel: "ads", spendCents: 500, clicks: 9 }] }, spend: { todayCents: 1, monthCents: 2 }, limits: { monthlyCents: 3, nearPercent: 90 }, campaigns: [{ name: "x", proposal: { dailyBudgetCents: 500, lifetimeBudgetCents: 900, expectedCostCents: 900, audience: { countries: ["GR"] } } }], ai: { spentMicros: 5, capCents: 6, state: "ok" } };
  const r = redactMoney(data);
  assert.deepEqual(r.last7, { revenueCents: null, roas: null, bookings: 4, byChannel: [{ channel: "ads", spendCents: null, clicks: 9 }] });
  assert.deepEqual(r.spend, { todayCents: null, monthCents: null }, "structure kept, values hidden");
  assert.deepEqual(r.limits, { monthlyCents: null, nearPercent: 90 });
  assert.deepEqual(r.campaigns[0].proposal, { dailyBudgetCents: null, lifetimeBudgetCents: null, expectedCostCents: null, audience: { countries: ["GR"] } });
  assert.deepEqual(r.ai, { spentMicros: null, capCents: null, state: "ok" });
  assert.equal(moneyFor(true, data), data, "unchanged for a user with reports.financial");
  assert.equal(data.last7.revenueCents, 1000, "the original is not mutated");
  // Every surface that serves marketing money to marketing.analytics applies it.
  for (const f of ["app/api/pms/marketing/analytics/route.ts", "app/api/pms/marketing/ads/route.ts", "app/pms/marketing/page.tsx", "app/pms/marketing/ads/page.tsx", "app/pms/marketing/report/page.tsx",
    "app/api/pms/marketing/opportunities/route.ts", "app/api/pms/marketing/settings/route.ts", "app/api/pms/marketing/offers/route.ts", "app/pms/marketing/opportunities/page.tsx"]) {
    assert.match(readFileSync(f, "utf8"), /MONEY_PERMISSION/, f);
  }
});

test("N4 marketing money: an explicit field list (no pattern), complete for every …Cents / …Micros key, non-money keys untouched", async () => {
  const { MONEY_FIELDS, redactMoney } = await import("../lib/marketing/money-visibility.ts");
  const { readdirSync, statSync } = await import("node:fs");
  const files: string[] = [];
  const walk = (d: string) => { for (const n of readdirSync(d)) { const p = `${d}/${n}`; if (statSync(p).isDirectory()) walk(p); else if (/\.(ts|tsx)$/.test(n)) files.push(p); } };
  for (const d of ["lib/marketing", "app/pms/marketing", "app/api/pms/marketing"]) walk(d);
  const keys = new Set(files.flatMap((f) => readFileSync(f, "utf8").match(/\b[a-zA-Z_]+(Cents|Micros|_cents|_micros)\b/g) ?? []));
  // Names that are not data keys (constants / functions / SQL tables).
  for (const k of ["MIN_DAILY_BUDGET_CENTS", "SUGGESTED_MONTHLY_LIMIT_CENTS", "toCents"]) keys.delete(k);
  const missing = [...keys].filter((k) => /^[a-z]/.test(k) && !MONEY_FIELDS.has(k));
  assert.deepEqual(missing, [], "every money key of the marketing code is in MONEY_FIELDS");
  const r = redactMoney({ address: "Beach 1", priceFromAvailable: true, marginNote: "x", adrSource: "pms", spending: "ok", commissionPercent: 15, minMarginPercent: 20, occupancyPercent: 70, revenueCents: 5, adr: 90, limits: { monthlyCents: 3, limitSet: true } });
  assert.deepEqual(r, { address: "Beach 1", priceFromAvailable: true, marginNote: "x", adrSource: "pms", spending: "ok", commissionPercent: 15, minMarginPercent: 20, occupancyPercent: 70, revenueCents: null, adr: null, limits: { monthlyCents: null, limitSet: true } });
  // The ads proposer without reports.financial still learns that a limit is set (not how much).
  assert.match(readFileSync("lib/marketing/ads.ts", "utf8"), /limitSet: limits\.monthlyCents > 0/);
  assert.match(readFileSync("app/pms/marketing/ads/ads-tools.tsx", "utf8"), /if \(!limits\.limitSet\) return/);
  // 403 (permission) is answered before 400 (budget) in the ads route (second review A4).
  const ads = readFileSync("app/api/pms/marketing/ads/route.ts", "utf8");
  assert.ok(ads.indexOf("return forbidden(u, needs[0]") < ads.indexOf('error: "DAILY_ABOVE_LIFETIME"'));
});
