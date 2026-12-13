// Social Manager S4 — Meta Marketing API client behind ONE interface, with a fake (in-memory) implementation that is
// used by the tests and BY DEFAULT. Real Graph calls happen only when the owner has configured an ad account and a
// token (lib/marketing/ads.ts decides), and only through `graphAdsClient` with an injected fetch.
//
// Hard rules enforced HERE, whatever the caller asks:
//  • every campaign, ad set and ad is created with status PAUSED (the input has no status field at all);
//  • no custom / lookalike audiences, no Pixel, no Conversions API: targeting is built only from countries, ages and
//    languages (legal approval pending — plan §1.6, decision 10); there is no method that could send them;
//  • special_ad_categories is always sent (empty), the campaign carries a spend_cap;
//  • «sandbox» is the app's own safety mode, NOT a Meta sandbox: the Graph client then still reaches the real ad
//    account, so in sandbox mode it refuses to set anything ACTIVE (REJECTED SANDBOX_NO_ACTIVATION). Allowed writes in
//    sandbox: creating PAUSED objects, updating them while paused, and PAUSED. Real spend needs mode «live».
// Errors are classified so the caller can follow «one send = one time» (plan §1.4):
//  • TIMEOUT_AFTER_SEND — a write got no reliable answer (timeout, network, 5xx): Meta MAY have applied it → uncertain;
//  • TIMEOUT — a read timed out (nothing changed);
//  • RATE_LIMIT — Meta refused because of call limits (nothing applied; retry later);
//  • TOKEN_EXPIRED — the token is invalid / expired (nothing applied; the owner reconnects);
//  • REJECTED — Meta answered with an error (nothing applied).
// Alias-free so tests can import it. No parameter properties / enums (node --experimental-strip-types).
import { META_GRAPH_VERSION } from "../../scripts/meta-graph-version.mjs";

export type MetaErrorCode = "TIMEOUT_AFTER_SEND" | "TIMEOUT" | "RATE_LIMIT" | "TOKEN_EXPIRED" | "REJECTED" | "UNAVAILABLE";

export class MetaAdsError extends Error {
  code: MetaErrorCode;
  /** true when Meta may have applied the write (TIMEOUT_AFTER_SEND). */
  uncertain: boolean;
  constructor(code: MetaErrorCode, message?: string) {
    super(message ? `${code}: ${message}` : code);
    this.code = code;
    this.uncertain = code === "TIMEOUT_AFTER_SEND";
  }
}
export const isMetaAdsError = (e: unknown): e is MetaAdsError => e instanceof MetaAdsError || (typeof e === "object" && e !== null && typeof (e as { code?: unknown }).code === "string" && "uncertain" in e);

export type ObjectKind = "campaign" | "adset" | "creative" | "ad";
export type MetaStatus = "PAUSED" | "ACTIVE";
/** Without a Pixel, only objectives measured by clicks on our own booking link (cid) are allowed. */
export const ALLOWED_OBJECTIVES = ["OUTCOME_TRAFFIC", "OUTCOME_AWARENESS", "OUTCOME_ENGAGEMENT"] as const;
export type Objective = (typeof ALLOWED_OBJECTIVES)[number];

/** Targeting the app is allowed to send. Deliberately nothing else (no custom_audiences, no pixel, no interests from data). */
export type SafeTargeting = { countries: string[]; ageMin: number; ageMax: number; locales: number[] };

export type CampaignInput = { name: string; objective: Objective; spendCapCents: number };
export type AdSetInput = {
  name: string; campaignId: string; dailyBudgetCents: number | null; lifetimeBudgetCents: number | null;
  startTime: string; endTime: string; targeting: SafeTargeting; optimizationGoal: "LINK_CLICKS" | "REACH" | "POST_ENGAGEMENT";
};
export type CreativeInput = { name: string; pageId: string; link: string; message: string; headline: string; imageHash: string | null; cta: "BOOK_TRAVEL" | "LEARN_MORE" };
export type AdInput = { name: string; adSetId: string; creativeId: string };
export type AdSetPatch = { name?: string; startTime?: string; dailyBudgetCents?: number | null; lifetimeBudgetCents?: number | null; endTime?: string; targeting?: SafeTargeting };

export type AccountInfo = {
  id: string; currency: string;
  /** Meta account_status: 1 = active; anything else (disabled, unsettled, in review…) = not usable. */
  status: number;
  /** Account-level spending limit (level 3, set by the owner in Ads Manager), cents; 0 = none set. */
  spendCapCents: number;
  amountSpentCents: number;
  sandbox: boolean;
};
export type InsightDay = { day: string; spendCents: number; impressions: number; clicks: number };
export type Insights = { days: InsightDay[]; totalSpendCents: number; impressions: number; clicks: number };

export interface MetaAdsClient {
  readonly mode: "fake" | "sandbox" | "live";
  getAccount(): Promise<AccountInfo>;
  /** Object whose name carries `key` (idempotency after an uncertain write), or null. */
  findByKey(kind: ObjectKind, key: string): Promise<string | null>;
  uploadImage(bytesBase64: string): Promise<string>;
  createCampaign(x: CampaignInput): Promise<string>;
  createAdSet(x: AdSetInput): Promise<string>;
  createCreative(x: CreativeInput): Promise<string>;
  createAd(x: AdInput): Promise<string>;
  updateCampaign(id: string, x: { spendCapCents: number; name?: string }): Promise<void>;
  updateAdSet(id: string, x: AdSetPatch): Promise<void>;
  updateAd(id: string, x: { creativeId: string }): Promise<void>;
  setStatus(kind: "campaign" | "adset" | "ad", id: string, status: MetaStatus): Promise<void>;
  getInsights(campaignId: string, since: string, until: string): Promise<Insights>;
}

/** Fields that must never reach Meta while legal approval is pending (checked on every outgoing body). */
export const FORBIDDEN_TARGETING_KEYS = ["custom_audiences", "excluded_custom_audiences", "lookalike", "lookalike_spec", "pixel_id", "promoted_object", "custom_conversion_id", "conversion_specs"];

export function assertNoTrackingFields(body: Record<string, unknown>): void {
  const text = JSON.stringify(body);
  for (const k of FORBIDDEN_TARGETING_KEYS) if (text.includes(`"${k}"`)) throw new MetaAdsError("REJECTED", `FORBIDDEN_FIELD_${k.toUpperCase()}`);
}

// ───────────────────────────── fake implementation (tests + default) ─────────────────────────────

type FakeObject = { id: string; kind: ObjectKind; name: string; status: MetaStatus | null; data: Record<string, unknown> };
type FailureMode = { code: MetaErrorCode; applied: boolean };
export type FakeCall = { op: string; id?: string; body?: Record<string, unknown> };

export type FakeMetaAdsClient = MetaAdsClient & {
  objects: Map<string, FakeObject>;
  calls: FakeCall[];
  account: AccountInfo;
  insights: Map<string, InsightDay[]>;
  /** Override the lifetime total Meta reports for a campaign (reconciliation tests). */
  reportedTotal: Map<string, number>;
  /** The next call of `op` fails: `applied` = the write happened at Meta before the error (timeout after send). */
  failNext(op: string, code: MetaErrorCode, opts?: { applied?: boolean; times?: number }): void;
  /** Every call fails (account not responding / token expired) until cleared. */
  failAll(code: MetaErrorCode | null): void;
};

export function createFakeMetaAdsClient(opts: { sandbox?: boolean; accountStatus?: number; spendCapCents?: number } = {}): FakeMetaAdsClient {
  // Random start so ids never collide across fake instances (real Meta ids are globally unique).
  let seq = 1_000_000 + Math.floor(Math.random() * 1_000_000_000);
  const objects = new Map<string, FakeObject>();
  const calls: FakeCall[] = [];
  const queued = new Map<string, FailureMode[]>();
  const insights = new Map<string, InsightDay[]>();
  const reportedTotal = new Map<string, number>();
  let always: MetaErrorCode | null = null;
  const account: AccountInfo = { id: "act_fake", currency: "EUR", status: opts.accountStatus ?? 1, spendCapCents: opts.spendCapCents ?? 0, amountSpentCents: 0, sandbox: opts.sandbox ?? true };

  /** Runs `apply` honouring injected failures; a failure with applied=true applies, then throws. */
  async function run<T>(op: string, apply: () => T, body?: Record<string, unknown>, id?: string): Promise<T> {
    calls.push({ op, id, body });
    if (always) throw new MetaAdsError(always, "fake: injected");
    const q = queued.get(op);
    const f = q && q.length ? q.shift()! : null;
    if (f) {
      if (f.applied) apply();
      throw new MetaAdsError(f.code, "fake: injected");
    }
    return apply();
  }
  const create = (kind: ObjectKind, name: string, data: Record<string, unknown>, status: MetaStatus | null) => {
    const id = `${kind}_${++seq}`;
    objects.set(id, { id, kind, name, status, data });
    return id;
  };
  const must = (id: string) => { const o = objects.get(id); if (!o) throw new MetaAdsError("REJECTED", "fake: unknown object"); return o; };

  const client: FakeMetaAdsClient = {
    mode: "fake", objects, calls, account, insights, reportedTotal,
    failNext(op, code, o = {}) { const list = queued.get(op) ?? []; for (let i = 0; i < (o.times ?? 1); i++) list.push({ code, applied: o.applied === true }); queued.set(op, list); },
    failAll(code) { always = code; },
    getAccount: () => run("getAccount", () => ({ ...account })),
    findByKey: (kind, key) => run("findByKey", () => [...objects.values()].find((o) => o.kind === kind && o.name.includes(key))?.id ?? null, { kind, key }),
    uploadImage: (b) => run("uploadImage", () => `hash_${b.length}_${++seq}`),
    createCampaign: (x) => { const body = { name: x.name, objective: x.objective, spend_cap: x.spendCapCents, status: "PAUSED", special_ad_categories: [] }; assertNoTrackingFields(body); return run("createCampaign", () => create("campaign", x.name, body, "PAUSED"), body); },
    createAdSet: (x) => { const body = adSetBody(x); assertNoTrackingFields(body); return run("createAdSet", () => create("adset", x.name, body, "PAUSED"), body); },
    createCreative: (x) => { const body = creativeBody(x); return run("createCreative", () => create("creative", x.name, body, null), body); },
    createAd: (x) => { const body = { name: x.name, adset_id: x.adSetId, creative: { creative_id: x.creativeId }, status: "PAUSED" }; return run("createAd", () => create("ad", x.name, body, "PAUSED"), body); },
    updateCampaign: (id, x) => { const body = campaignPatchBody(x); return run("updateCampaign", () => { const o = must(id); Object.assign(o.data, body); if (x.name) o.name = x.name; }, body, id); },
    updateAdSet: (id, x) => { const body = adSetPatchBody(x); assertNoTrackingFields(body); return run("updateAdSet", () => { const o = must(id); Object.assign(o.data, body); if (x.name) o.name = x.name; }, body, id); },
    updateAd: (id, x) => run("updateAd", () => { must(id).data.creative = { creative_id: x.creativeId }; }, { creative_id: x.creativeId }, id),
    setStatus: (kind, id, status) => run(`setStatus:${status}`, () => { must(id).status = status; }, { kind, status }, id),
    getInsights: (campaignId, since, until) => run("getInsights", () => {
      const days = (insights.get(campaignId) ?? []).filter((d) => d.day >= since && d.day <= until);
      const sum = days.reduce((s, d) => s + d.spendCents, 0);
      return { days, totalSpendCents: reportedTotal.get(campaignId) ?? sum, impressions: days.reduce((s, d) => s + d.impressions, 0), clicks: days.reduce((s, d) => s + d.clicks, 0) };
    }, { since, until }, campaignId),
  };
  return client;
}

// ───────────────────────────── request bodies (shared by fake and Graph) ─────────────────────────────

function targetingBody(t: SafeTargeting): Record<string, unknown> {
  // Only these keys. Advantage+ audience expansion is turned off so Meta does not widen the audience on its own.
  const out: Record<string, unknown> = { geo_locations: { countries: t.countries }, age_min: t.ageMin, age_max: t.ageMax, targeting_automation: { advantage_audience: 0 } };
  if (t.locales.length) out.locales = t.locales;
  return out;
}
function adSetBody(x: AdSetInput): Record<string, unknown> {
  const b: Record<string, unknown> = {
    name: x.name, campaign_id: x.campaignId, status: "PAUSED", billing_event: "IMPRESSIONS", optimization_goal: x.optimizationGoal,
    bid_strategy: "LOWEST_COST_WITHOUT_CAP", start_time: x.startTime, end_time: x.endTime, targeting: targetingBody(x.targeting),
  };
  if (x.dailyBudgetCents) b.daily_budget = x.dailyBudgetCents;
  if (x.lifetimeBudgetCents && !x.dailyBudgetCents) b.lifetime_budget = x.lifetimeBudgetCents;
  return b;
}
function campaignPatchBody(x: { spendCapCents: number; name?: string }): Record<string, unknown> {
  const b: Record<string, unknown> = { spend_cap: x.spendCapCents };
  if (x.name) b.name = x.name;
  return b;
}
function adSetPatchBody(x: AdSetPatch): Record<string, unknown> {
  const b: Record<string, unknown> = {};
  if (x.name) b.name = x.name;
  if (x.startTime) b.start_time = x.startTime;
  if (x.dailyBudgetCents) b.daily_budget = x.dailyBudgetCents;
  if (x.lifetimeBudgetCents && !x.dailyBudgetCents) b.lifetime_budget = x.lifetimeBudgetCents;
  if (x.endTime) b.end_time = x.endTime;
  if (x.targeting) b.targeting = targetingBody(x.targeting);
  return b;
}
function creativeBody(x: CreativeInput): Record<string, unknown> {
  const link: Record<string, unknown> = { link: x.link, message: x.message, name: x.headline, call_to_action: { type: x.cta, value: { link: x.link } } };
  if (x.imageHash) link.image_hash = x.imageHash;
  return { name: x.name, object_story_spec: { page_id: x.pageId, link_data: link } };
}

// ───────────────────────────── real Graph implementation (fetch injected; never used by tests over the network) ─────────────────────────────

export type GraphAdsOptions = {
  accountId: string; token: string; sandbox: boolean;
  fetchImpl: typeof fetch; version?: string; timeoutMs?: number;
};

const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80000, 80003, 80004, 80014]);
const toCents = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) : 0; };

export function graphAdsClient(o: GraphAdsOptions): MetaAdsClient {
  const version = /^v\d{1,2}\.0$/.test(o.version ?? "") ? String(o.version) : META_GRAPH_VERSION;
  const base = `https://graph.facebook.com/${version}`;
  const act = o.accountId.startsWith("act_") ? o.accountId : `act_${o.accountId}`;
  const timeoutMs = o.timeoutMs ?? 30_000;

  async function call(method: "GET" | "POST", path: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (method === "POST") assertNoTrackingFields(params);
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) form.set(k, typeof v === "string" ? v : JSON.stringify(v));
    const url = method === "GET" ? `${base}/${path}${form.size ? `?${form}` : ""}` : `${base}/${path}`;
    let res: Response;
    try {
      res = await o.fetchImpl(url, { method, headers: { Authorization: `Bearer ${o.token}` }, body: method === "POST" ? form : undefined, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new MetaAdsError(method === "POST" ? "TIMEOUT_AFTER_SEND" : "TIMEOUT");
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const err = (body?.error ?? null) as { code?: number; error_subcode?: number; message?: string } | null;
    if (res.status === 429 || (err && RATE_LIMIT_CODES.has(Number(err.code)))) throw new MetaAdsError("RATE_LIMIT", String(err?.message ?? "").slice(0, 200));
    if (err && (Number(err.code) === 190 || Number(err.code) === 102)) throw new MetaAdsError("TOKEN_EXPIRED", String(err.message ?? "").slice(0, 200));
    if (res.status >= 500 || body === null) throw new MetaAdsError(method === "POST" ? "TIMEOUT_AFTER_SEND" : "UNAVAILABLE", `HTTP ${res.status}`);
    if (!res.ok || err) throw new MetaAdsError("REJECTED", String(err?.message ?? `HTTP ${res.status}`).slice(0, 200));
    return body;
  }
  const idOf = (b: Record<string, unknown>) => { const id = String(b.id ?? ""); if (!/^\d{3,30}$/.test(id)) throw new MetaAdsError("TIMEOUT_AFTER_SEND", "no id in answer"); return id; };
  const edge: Record<ObjectKind, string> = { campaign: "campaigns", adset: "adsets", creative: "adcreatives", ad: "ads" };

  return {
    mode: o.sandbox ? "sandbox" : "live",
    async getAccount() {
      const b = await call("GET", act, { fields: "id,currency,account_status,spend_cap,amount_spent" });
      return { id: String(b.id), currency: String(b.currency ?? ""), status: Number(b.account_status ?? 0), spendCapCents: Math.trunc(Number(b.spend_cap ?? 0)), amountSpentCents: Math.trunc(Number(b.amount_spent ?? 0)), sandbox: o.sandbox };
    },
    async findByKey(kind, key) {
      const b = await call("GET", `${act}/${edge[kind]}`, { fields: "id,name", filtering: [{ field: "name", operator: "CONTAIN", value: key }], limit: 5 });
      const data = Array.isArray(b.data) ? (b.data as { id?: unknown; name?: unknown }[]) : [];
      const hit = data.find((d) => String(d.name ?? "").includes(key));
      return hit ? String(hit.id) : null;
    },
    async uploadImage(bytes) {
      const b = await call("POST", `${act}/adimages`, { bytes });
      const images = (b.images ?? {}) as Record<string, { hash?: string }>;
      const hash = Object.values(images)[0]?.hash;
      if (!hash) throw new MetaAdsError("TIMEOUT_AFTER_SEND", "no image hash");
      return hash;
    },
    async createCampaign(x) { return idOf(await call("POST", `${act}/campaigns`, { name: x.name, objective: x.objective, spend_cap: x.spendCapCents, status: "PAUSED", special_ad_categories: [], buying_type: "AUCTION" })); },
    async createAdSet(x) { return idOf(await call("POST", `${act}/adsets`, adSetBody(x))); },
    async createCreative(x) { return idOf(await call("POST", `${act}/adcreatives`, creativeBody(x))); },
    async createAd(x) { return idOf(await call("POST", `${act}/ads`, { name: x.name, adset_id: x.adSetId, creative: { creative_id: x.creativeId }, status: "PAUSED" })); },
    async updateCampaign(id, x) { await call("POST", id, campaignPatchBody(x)); },
    async updateAdSet(id, x) { await call("POST", id, adSetPatchBody(x)); },
    async updateAd(id, x) { await call("POST", id, { creative: { creative_id: x.creativeId } }); },
    async setStatus(_kind, id, status) {
      if (status !== "PAUSED" && o.sandbox) throw new MetaAdsError("REJECTED", "SANDBOX_NO_ACTIVATION");
      await call("POST", id, { status });
    },
    async getInsights(campaignId, since, until) {
      const range = { since, until };
      const daily = await call("GET", `${campaignId}/insights`, { fields: "spend,impressions,clicks", time_range: range, time_increment: 1, limit: 100 });
      const total = await call("GET", `${campaignId}/insights`, { fields: "spend,impressions,clicks", date_preset: "maximum" });
      const rows = Array.isArray(daily.data) ? (daily.data as Record<string, unknown>[]) : [];
      const t = (Array.isArray(total.data) ? (total.data as Record<string, unknown>[]) : [])[0] ?? {};
      const days = rows.map((r) => ({ day: String(r.date_start ?? ""), spendCents: toCents(r.spend), impressions: Math.trunc(Number(r.impressions ?? 0)), clicks: Math.trunc(Number(r.clicks ?? 0)) })).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.day));
      return { days, totalSpendCents: toCents(t.spend), impressions: Math.trunc(Number(t.impressions ?? 0)), clicks: Math.trunc(Number(t.clicks ?? 0)) };
    },
  };
}
