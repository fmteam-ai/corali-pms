# Gap analysis C: pricing, AI assistants, CRM, reviews, social, dashboard/KPIs, leakage, approvals, attribution

- **Repository:** `/home/user/corali-pms`, branch `claude/commercial-c0`, commit `bec592c`. Read-only: no file, database or git state was changed.
- **Builds on:** `docs/commercial-2027/01` (RG-01..RG-10, D-01..D-16), `06-REVISED-PLAN-V2.md` (R0..R7, L1..L7, finance §6), `08-C0-REPORT.md` (C0.1..C0.7), and `docs/social-manager/P0-AUDIT-GAP-MATRIX.md` and `IMPLEMENTATION-PLAN.md` (S0..S8, SM-01..30).
- **Status vocabulary.** VERIFIED requires real-environment evidence written down in the repo. **No item in this scope has that evidence.**
  - `08-C0-REPORT.md` §4 says that nothing was tested on pms-test.
  - `docs/GO-NO-GO-v206.md:43-46` lists Stripe, Channex and WhatsApp as "NOT RUN".
  - So the best status anywhere below is **PARTIAL (tests: …)**.
- **Line references** were re-checked on `bec592c`. Where the audit's reference moved (for example `pricing-suggestions-db.ts` is now 53 lines), the current line is given.
- **AI price basis** (Anthropic list prices, cached 2026-11-03):

  | Model | Input per 1M tokens | Output per 1M tokens |
  |---|---|---|
  | `claude-opus-5-5` (used everywhere today) | $4 | $20 |
  | Sonnet 5.5 | $2 | $10 |
  | Haiku 5.5 | $0.10 | $0.50 |

  Cache reads on Opus 5.5 cost $0.20 per 1M tokens. The € figures below are estimates at about €1 ≈ $1.08.

---

## 0. Summary of the most important findings

| # | Finding | Evidence |
|---|---|---|
| F1 | **There is no AI gateway, no record of usage or cost, no monthly cap and no budget alerts.** 8 modules each create their own `new Anthropic(...)`, and the cron reads the key along a second path. The only "kill switch" turns off **all** AI at once: deactivating the Anthropic provider connection. | `lib/provider-connections.ts:35-39`; `scripts/run-message-automations.mjs:118`; `grep input_tokens\|ai_usage` finds 0 hits |
| F2 | **D-10 is still open.** The public chat runs on Opus. It puts prices sent by the browser (up to 4000 characters) into the system prompt. It is rate-limited only per IP (40 per 10′). There is no global cap. | `lib/guest-assistant.ts:13,86-87`; `app/api/public/assistant/route.ts:10,32` |
| F3 | **No leads table.** Chat conversations are not stored, no follow-up exists, the chat cannot pass a conversation to staff, and no offer entity exists. | schema: no `lead*`/`inquir*` table |
| F4 | **Four ways to write prices, ordered only by which rule is more specific.** Only AI-apply and auto-pricing write to `price_change_log`. Manual edits, bulk edits, approved suggestions and assistant `season_price` do not. **Nothing reads `price_change_log`** (no screen, no rollback). Repeated ±35% steps compound. | `app/api/pms/pricing-ai/route.ts:39-46`; `lib/assistant-actions.ts:103-110`; `app/api/pms/pricing-suggestions/route.ts:24-31` |
| F5 | **D-03 and D-04 are still open in 4 places** (the "current price" SQL and the room-only occupancy count). The ±35% server check from C0.4 is therefore measured against an approximate base. | `lib/pricing-ai.ts:38,43`; `lib/pricing-suggestions-db.ts:15,27`; `app/pms/reports/revenue/page.tsx:57`; `lib/pms-assistant.ts:27` |
| F6 | **No Smart Gap Finder.** Nothing finds 1–2-night orphan gaps or min-stay rules that block bookable gaps. Pace and pickup exist but only for display. | `lib/revenue-analytics.ts:53-86` (no other caller) |
| F7 | **No review import, no `reviews` table, and no ratings on the booking engine.** Only post-stay `review_requests` exists (C0.6 removed gating). | schema `:1199`; `app/book` has 0 hits for `rating` |
| F8 | **There is no attribution chain.** UTM appears only in DM links. The engine, `booking_sessions` and `bookings` store no `utm`, `cid` or `campaign_id`. Campaign emails carry no tracked link or coupon. | `lib/dm-availability.ts:79-82`; `lib/social-reply.ts:26` |
| F9 | **No commission or fee is stored per booking.** Commission and fees are only estimated as a percentage of the `channel_commissions` table (a missing channel counts as 0%). Stripe fees are not stored. No ad-cost or AI-cost table exists. | schema `:1236`; `lib/revenue-analytics.ts:93-119` |
| F10 | **Approvals exist as 8+ separate mechanisms.** There is no shared queue, no shared history view and no budget limits. Auto-pricing "auto" mode (writes to OTAs every hour) needs only `pricing.edit`, which admin also has, not owner. | §8 |
| F11 | **No owner morning brief.** D-06 is still open: the sales advisor runs only at 09:20 sharp. | `scripts/sales-advisor-worker.mjs:139-142` |
| F12 | **Leakage checks are incomplete.** Payments, folio, POS and orders are well covered by `reconcile-core` and `reliability-core`. But campaign `unconfirmed` sends are **not** shown in Reliability (only `failed`), and L3, L5 and L6 are missing. | `scripts/reliability-core.mjs:45`; `scripts/reconcile-core.mjs:8-39` |

---

## 1. Pricing engines and Smart Gap Finder

### 1.1 Engine map (current code)

| # | Engine | Inputs | Output / writes | Who can trigger | Floor / cap | Logged in `price_change_log` | Pushed to OTA |
|---|---|---|---|---|---|---|---|
| E1 | Auto-pricing (`scripts/auto-pricing-core.mjs`, `-worker.mjs`, `lib/auto-pricing.ts`) | base = winning non-auto rule or base rate (`typeNightlyCents`), occupancy incl. unassigned OTA (`worker:45-49`), lead time, weekend, compset median (one for all types: D-05 `worker:51,66`) | "suggest" mode: `auto_price_days` (deleted and rebuilt every run, `worker:70-71`). "auto" mode: one-night `rate_rules source='auto'` (`worker:73-89`) | Cron every hour, or `pricing.edit` on save/run (`app/api/pms/auto-pricing/route.ts:20`) | ±`maxChangePercent` (default 30) from base. Per-type `minEur`/`maxEur` only if set; 0 = none (`core:69-72`) | Yes: writes, removals, mode changes (`worker:12-19,37,84-88`; `lib/auto-pricing.ts:36`) | Yes (rate_rules → `run-channel-sync.mjs:266-272`) |
| E2 | Pricing suggestions (`lib/pricing-suggestions.ts`, `-db.ts`) | room-only occupancy (D-04 `-db.ts:15-19`), lead time, compset index | `special_prices` percentage (−15..+20) (`route.ts:24-28`) plus `pricing_suggestion_decisions` | `pricing.create` | Fixed steps. No absolute floor | **No** | **No** (special_prices are never sent; the site and OTAs drift apart) |
| E3 | Pricing AI (`lib/pricing-ai.ts`, `-core.ts`, `/api/pms/pricing-ai`) | weekly rows from `loadDays` (D-03 `:43` latest rule by id, ignores weekdays and room codes; D-04 `:38`), last year, compset, optional web search | `rate_rules "AI · …"` (`route.ts:45`) | analyse: `pricing.read`, 10/h. apply: `pricing.create` | ±35% of the **current** price, re-checked on the server (`pricing-ai-core.ts:62-72`, C0.4). No absolute floor | Yes (`route.ts:46`) | Yes |
| E4 | PMS assistant `season_price` (`lib/assistant-actions.ts:103-110`) | the model's proposal | `rate_rules` | the action is pending until a user with `pricing.create` approves it (`:122-127`) | €1..€10,000 only (`assistant-actions-core.ts:15`) | **No** | Yes |
| E5 | Manual season, bulk, offers and specials (`/api/pms/season-rates`, `/bulk`, `/pricing`, `/offers`) | staff | `rate_rules`, `special_prices` | `pricing.*` | none | No, but `audited(..., snapshot)` keeps before/after in `audit_logs` (`season-rates/route.ts:70-71`, `pricing/route.ts:23`, `offers/route.ts:84-85`) | rate_rules yes |
| E6 | Booking-engine layer (`lib/public-rate.ts`, `lib/direct-pricing.ts`) | rate → special_prices (priority order, `public-rate.ts:51`) → plan adjustment → direct discount (≤50%) → coupon | the quoted price | — | **No absolute floor** after the discounts stack (`direct-pricing.ts:119-141`) | — | — |

`lib/room-pricing.ts` only multiplies the price by the number of rooms (13 lines). It is not an engine.

**Precedence between rate_rules** (`lib/season-rates.ts:48-58` and `scripts/channel-core.mjs:174-185`):
1. specific rooms, then room type, then all rooms;
2. then the **shorter period**;
3. then the latest `updated_at`.

Consequences:
- An E1 one-night auto rule always beats a multi-day E3, E4 or E5 rule for the same type.
- E1 uses E3/E4/E5 rules as its *base* (`worker:44,63`), so auto moves the price further around the AI price.
- E2 adds a percentage **on top of** everything, on the site only.
- No component knows about the others (RG-02 still open).

### 1.2 Feature blocks

#### P-1 Single pricing pipeline (one "price decision" path)
- **Status:** PARTIAL / DEFECTIVE.
  - Tests: `auto-pricing.test.ts`, `ai-suggestions.test.ts`, `ai-guards.test.ts`, `pricing-safety.test.ts` (5), `season-rates.test.ts`, `min-stay.test.ts`, `direct-pricing.test.ts`.
  - Nothing in a real environment.
- **What exists:** the six writers in §1.1 and their precedence rules.
- **Problems:**
  - D-03: `pricing-ai.ts:43`, `pricing-suggestions-db.ts:27`, `reports/revenue/page.tsx:57`.
  - D-04: `pricing-ai.ts:38`, `pricing-suggestions-db.ts:15`, `pms-assistant.ts:27` vs `auto-pricing-worker.mjs:45-49`.
  - D-05: `auto-pricing-worker.mjs:51,66`.
  - E2 writes are not sent to OTAs.
  - The C0.4 ±35% check depends on the wrong D-03 base.
- **Missing:** one `currentPrice(ownerId, type, date)` that reuses `seasonRuleFor` and `special_prices`; one occupancy function; one proposal table (`price_proposals`) that every engine writes into; one apply path.
- **Fix / reuse:**
  - Add `lib/commercial/rates.ts` that wraps `seasonRuleFor`/`typeNightlyCents` (already tested) and a corrected occupancy query (assigned + unassigned OTA, as in the auto worker).
  - Make E2, E3 and E4 write proposals. Make apply a single function that writes `rate_rules`, logs, and (optionally) pushes.
  - Leave E1 in "suggest" mode, feeding the same proposals.
- **Effort:** L (8–10 d). This is R2 of plan v2.
- **Running cost:** €0.
- **Staff/owner time:** −30 min/week (one review screen instead of 4).
- **Benefit:** a consistent price on site and OTAs. A precondition for any revenue gain (O4/O5).
- **Depends on:** the RG-10 finance layer (KPI-1), the approvals queue (A-1).
- **Priority:** P0 (R2).
- **Acceptance:**
  1. For 20 fixture dates, `currentPrice` equals what `publicAvailability` quotes and what channel-sync pushes, including weekday and room-code rules.
  2. An approved proposal changes the site **and** the OTA push. Read-back mismatch → L7 finding.
  3. The negative cases are in P-2.

#### P-2 Absolute floors/ceilings and protection against repeated changes
- **Status:** PARTIAL.
  - Tests: `pricing-safety.test.ts` covers the ±35% check and the logging; `auto-pricing.test.ts` covers min/max.
- **What exists:**
  - The ±35% check per apply (`pricing-ai-core.ts:62-72`).
  - The auto-pricing ±max% and optional per-type min/max (`auto-pricing-core.mjs:69-72`).
  - The €1..€10,000 assistant range.
- **Problems:**
  - Repeated approvals compound. `loadDays` reads the **latest** rule (`ORDER BY rr.id DESC`, `pricing-ai.ts:43`), so after one AI apply the new price becomes the "current" one. Three approvals can move a price by about 2.5× upward or about −72% downward. C0 already notes this (`08-C0-REPORT.md` C0.4 "Γνωστό όριο").
  - No hotel-wide floor per room type applies to E2–E6. The engine discounts (special, plan, direct ≤50%, coupon) can stack below cost.
  - E1 min/max default to 0 (= none).
- **Missing:**
  - `rate_limits(room_type, floor_cents, ceiling_cents)`, enforced at **every** write and at quote time.
  - A drift guard: the change from a 30-day **anchor** (the first price in `price_change_log` for that night, or the base) must stay ≤ X% unless the owner approves.
  - An L3 check on the final quoted price.
- **Fix / reuse:** put the floor/ceiling in the shared apply function (P-1) and in `priceWithOffers` (clamp, plus flag a coupon below the floor). Reuse the auto-pricing per-type min/max as the single source.
- **Effort:** S (2 d).
- **Running cost:** €0.
- **Staff/owner time:** 15 min once to set floors.
- **Benefit:** stops margin loss from stacked discounts or a wrong AI price.
- **Depends on:** P-1 (or applied alone to E1/E3/E4).
- **Priority:** P0.
- **Acceptance:**
  1. An apply below the floor is rejected with `BELOW_FLOOR` before any write.
  2. Three successive +30% approvals: the third is refused, `DRIFT_NEEDS_OWNER`.
  3. Direct discount + special + coupon below the floor gives a quote at the floor, plus an L3 finding.
  4. A browser-sent `priceCents` that differs from the proposal is rejected (already true for E2 by re-derivation; required for E3).

#### P-3 Price history, review and rollback
- **Status:** PARTIAL.
  - `price_change_log` is append-only (schema `:3473-3487`), written by E1 and E3 only.
  - Tests: `pricing-safety.test.ts`.
- **Problems:**
  - Nothing reads it (grep: only the INSERTs and the tests).
  - E2, E4 and E5 do not write it.
  - E5 snapshots go to `audit_logs`, in a different format.
  - Approved E2 specials are not linked to price_change_log.
- **Missing:** a history screen per night/type; a "revert to previous" action (creates a new rule from `old_cents`, logged as `rollback`); a bulk "undo AI/auto since T".
- **Fix:** add logging to `pricing-suggestions/route.ts:24`, `assistant-actions.ts:106`, `season-rates*`. Add a `/pms/pricing/history` page and `POST /api/pms/pricing/rollback` through the shared apply function (with floor checks).
- **Effort:** M (3–4 d).
- **Running cost:** €0.
- **Staff/owner time:** a few minutes per incident.
- **Benefit:** fast recovery from a bad price; auditability.
- **Depends on:** P-1 (it can be done before P-1, per writer).
- **Priority:** P1 (P0 if auto mode is on in production, which is UNKNOWN until the C0.7 script runs).
- **Acceptance:**
  1. Every writer (6 paths) produces exactly one log row per affected night/period (test per path).
  2. Rollback restores the earlier price on the site and in the next OTA push.
  3. Rollback of a price whose rule was later deleted or replaced is refused with `STALE` (no blind overwrite).
  4. Two simultaneous rollbacks: one wins (advisory lock as in `worker:33`) and the second gets 409.

#### P-4 Auto-pricing "auto" mode governance
- **Status:** PARTIAL. The mode change is logged (`lib/auto-pricing.ts:36`).
- **Problems:**
  - Anyone with `pricing.edit` (admin by default, `lib/security/permissions.ts:45`) can switch to auto, and it writes to OTAs every hour.
  - There is no budget or max-nights-per-day limit.
  - The production value is UNKNOWN; it needs the C0.7 script on a protected copy.
- **Fix:** make the switch to `auto` owner-only, with an approval hash of the settings (same pattern as `lib/campaigns.ts:102-110`). Add a kill switch (`auto → suggest`) usable by admin.
- **Effort:** S (1 d).
- **Running cost:** €0.
- **Priority:** P0.
- **Acceptance:**
  1. Admin save with mode=auto → 403 `OWNER_APPROVAL_REQUIRED`.
  2. Settings changed after approval → the worker falls back to suggest and alerts.
  3. Kill switch → all `source='auto'` rules for future nights are removed and logged (existing path at `worker:35-37`).

#### P-5 Smart Gap Finder (orphan nights, low-occupancy windows, min-stay blocks, unsold rooms, resellable cancellations)
- **Status:** MISSING.
  - Pieces that exist and are tested:
    - tape chart data (`lib/tape-chart.ts`);
    - `requiredMinStay` (`lib/min-stay.ts:30`; `min-stay.test.ts`);
    - `explainAvailability` gives a per-room reason, including `min_stay` and `closed` (`lib/availability-explain.ts:1-30`);
    - low-occupancy rule bands in E2 (`pricing-suggestions.ts:12-19`);
    - `bookings.cancelled_at`.
  - Grep finds no orphan-gap logic anywhere.
- **Missing:** a deterministic job, `findGaps(ownerId, horizon)`, that returns:
  - per room, free runs of 1–2 nights between bookings, and whether min-stay blocks them (`requiredMinStay > runLength`);
  - dates where occupancy is below target × the pace curve;
  - rooms unsold within 7/14 days;
  - cancellations in the last 72 h that freed future nights.
- **Fix / reuse:**
  - Build on `tape-chart` and `min-stay` (pure, testable).
  - Output goes to the brief (KPI-3) and as proposals: "lower min-stay to 1 for room X on dates Y" or "−10% on the run" → approvals queue → `min_stay`/`special_prices` writer.
  - No AI.
- **Effort:** M (4–5 d).
- **Running cost:** €0.
- **Staff/owner time:** 2–5 min/day reading the brief.
- **Likely benefit:** in a 17-room-scale seasonal hotel, recovering even 10–20 orphan room-nights a season ≈ €1.5–3k gross. This is an estimate and needs the C0.7 data to confirm.
- **Depends on:** a correct occupancy definition (P-1), A-1.
- **Priority:** P1.
- **Acceptance:**
  1. A fixture with a 2-night hole and min-stay 3 → exactly one finding `MIN_STAY_BLOCKS_GAP`.
  2. An OTA booking without a room counts as occupied for type-level occupancy.
  3. A gap filled after the finding → the finding auto-resolves on the next run.
  4. No proposal is created for past dates or out_of_order rooms.

#### P-6 Booking pace / pickup feeding decisions
- **Status:** PARTIAL.
  - Pace, STLY and pickup7/30 are only shown (`lib/revenue-analytics.ts:53-86`, used only by `app/pms/reports/revenue/page.tsx:65`).
  - Tests: `revenue-analytics.test.ts`.
- **Problems:**
  - No engine uses pace.
  - The revenue figures inside pace use `roomRevenueSql` (good, C0.5), but OTA `total_cents` may be gross or net (UNKNOWN).
- **Fix:** expose `paceByMonth` and a daily `pickup` in the KPI layer. E1 and P-5 use "occupancy vs STLY at the same lead time" in place of raw occupancy bands.
- **Effort:** S (2 d).
- **Cost:** €0.
- **Priority:** P2 (after P-1).
- **Acceptance:** pace for a month with cancellations equals a hand-counted fixture; a booking cancelled before `asOf` is excluded (existing `onBooksAt` semantics).

---

## 2. AI assistants, AI Sales Assistant, AI gateway

### 2.1 Inventory of AI call sites (all `claude-opus-5-5`)

| Call site | Purpose | Escalation / guard | Rate limit |
|---|---|---|---|
| `lib/guest-assistant.ts:72-100` (`/api/public/assistant`) | public website/booking chat, 6 languages, no tools | falls back to FAQ on error; rule "never invent prices" (`:47`) | 40 per IP per 10′ (`route.ts:32`) |
| `lib/guest-message-ai.ts:46-86` plus `guest-message-auto.ts:32-51` | "My booking" reply draft; auto-send only if `ai_auto_reply=1` and the model says safe and the topic is in SAFE_TOPICS and no blocking keyword | money, changes, cancellations, complaints and special requests go to reception (`guest-message-ai.ts:42,88-93`). Staff are told about every auto-reply (`auto.ts:46`) | **none** on `manage-booking` POST (`app/api/public/manage-booking/route.ts:7`) |
| `lib/pms-assistant.ts:16,103-116` | staff assistant with `proposeActions`; actions need approval and permission | `assistant-actions.ts:122-127` | — |
| `lib/tv-assistant.ts:206-219` | TV guest assistant | confirmation step; partners filtered by `show_on_tv` (C0.3) | — |
| `lib/pricing-ai.ts:82-121` | E3 plus optional web search | clamp ±35% | 10/h |
| `scripts/sales-advisor-worker.mjs` via `department-sales-core.mjs:10` | department offers | discount ≤40%, only items that exist, 6/h | daily at 09:20 (D-06) |
| `lib/translate.ts:8-15`, `lib/staff-voice.ts:35-41` | translation, staff voice | — | — |
| **Not LLM:** DM drafts `lib/dm-reply-db.ts`, `dm-availability.ts` | regex parsing plus live `publicAvailability`; staff send | — | — |

#### AI-1 One AI gateway: cost per call, monthly hard cap, alerts, kill switch
- **Status:** MISSING. SM-29 is PARTIAL only for zod output, timeouts and `maxRetries:1`.
- **What exists:**
  - The single key lookup `anthropicApiKey` (`lib/provider-connections.ts:35-39`), which is the natural choke point. The cron reads the key separately (`scripts/run-message-automations.mjs:118`).
  - Deactivating the provider connection = a global off switch.
  - `places_api_usage` (schema `:2189`) is a working precedent for a daily usage counter.
- **Missing:**
  - an `ai_runs` table (feature, model, input/output/cache tokens from `response.usage`, € cost, ok/fallback/error, latency);
  - a monthly cap (€50, raisable to €100 with approval, plan v2 §1.3);
  - alerts at 50/80/100% through `alert-core.mjs`;
  - a per-feature kill switch;
  - the model chosen in settings, not hard-coded (3 constants: `guest-assistant.ts:13`, `pms-assistant.ts:16`, `department-sales-core.mjs:10`).
- **Fix:**
  - Add `lib/ai/call.ts` (`aiCall({feature, ownerId, params})`): checks cap and feature switch → builds the client → records usage in `finally` → on cap or failure returns `null` so each caller's existing FAQ/null fallback runs (they all handle null already).
  - Add an `.mjs` twin for cron scripts, or have the cron call the same core.
  - Replace the 9 `new Anthropic` sites.
  - Plan v2 says "one function, not a gateway system". This fits.
- **Effort:** M (4–5 d including tests).
- **Running cost:** €0 (it lowers cost).
- **Staff/owner time:** a monthly glance at a cost line in the brief.
- **Benefit:** bounded spend; the data for "AI cost" in KPIs; Opus can be moved to a cheaper tier per feature where quality holds (owner decision).
- **Depends on:** none.
- **Priority:** **P0** (prerequisite for R1 brief AI, R4 review AI, R6 sales assistant).
- **Acceptance:**
  1. Every AI feature records exactly one `ai_runs` row per API request, with tokens > 0 (a test per call site using a mocked SDK).
  2. Cap reached → the next call returns the fallback without any HTTP request; the public chat answers from FAQ; the alert fires once at 100%.
  3. Feature switch off → that feature only falls back, others keep working.
  4. API 5xx or timeout → row with `status=error`, cost of the partial output if reported, the user sees the fallback.
  5. Concurrent calls near the cap: overshoot is bounded to at most one call per worker (reservation counter with `UPDATE … RETURNING`).

#### AI-2 AI Sales Assistant (web chat for prospects): real availability, approved prices, room/alternative-date suggestions, deep links
- **Status:** DEFECTIVE (D-10) for site prices. Otherwise PARTIAL.
  - Tests: `assistant-faq.test.ts` (FAQ fallback only); `dm-social.test.ts` for DM parsing and links in 6 languages.
- **What exists:**
  - The chat knows the catalogue, extras and policy (`guest-assistant.ts:25-64`) and replies in 6 languages (`:14,43`).
  - Live availability and prices exist **only in the DM path**: `draftDmReply` → `publicAvailability` (`lib/dm-reply-db.ts:9-19`), deep link with dates, party, language and `utm_*` (`dm-availability.ts:79-82`), top-3 cheapest (`:93`).
- **Problems:**
  - D-10: browser `context` (≤4000 characters) goes into the system prompt (`guest-assistant.ts:86-87`, `route.ts:10`).
  - The chat cannot call availability; no alternative dates; the link has no room type or campaign id; UTM is ignored by the engine (`app/book` has 0 `utm` hits).
  - Opus for public traffic with no global cap.
  - No CAPTCHA or bot guard beyond the per-IP limit.
- **Missing:**
  - Server-side tools: `check_availability(dates, party)` → `publicAvailability`; `alternatives(±3 days, other types)`; `booking_link(...)` with `cid`.
  - The browser `context` should be only a *hint of dates*, validated by zod and re-priced on the server.
- **Fix / reuse:**
  - Reuse `publicAvailability` and `bookingDeepLink` (both tested).
  - Write a manual tool loop with typed tools; the model never states a price that did not come from a tool result.
  - Prices shown to the guest are rendered from tool output (template), not free text.
- **Effort:** M (5–7 d).
- **Running cost:** about €5–25/month at 500–2,000 chat turns/month on Opus 5.5 at low effort with prompt caching (≈€0.01/turn); about half on Sonnet 5.5. Everything is capped by AI-1.
- **Staff/owner time:** less answering of availability questions.
- **Benefit:** converts site visitors who today leave to OTAs (O2). The size is UNKNOWN until funnel data exists.
- **Depends on:** AI-1, ATT-1 (cid), LEAD-1.
- **Priority:** P1 (D-10 part: **P0**, S 1 d, stop putting `context` in system).
- **Acceptance:**
  1. A request with forged `context` "Suite €10" → the reply never contains €10; the prices equal `publicAvailability`.
  2. Sold-out dates → offers alternatives within ±3 days that are actually available, or says none.
  3. AI down or cap reached → FAQ fallback plus the booking-form link.
  4. Every quoted price carries the timestamp. The engine re-prices at checkout (already true, `booking-fulfillment.ts`).
  5. 6 languages: a reply in the user's language for each of el/en/fr/de/it/es fixtures.

#### LEAD-1 Lead capture, staff notification, offers prepared for approval, follow-up
- **Status:** MISSING.
  - No `leads` table; chat conversations are not stored.
  - DM `stay_request_json`/`suggested_reply` in `social_messages` is a partial precursor (`lib/social-state.ts`).
  - `booking_recovery_runs` exists in the schema with no code (`:66`).
- **Missing:**
  - A `leads` table (source web/email/whatsapp/fb/ig/tiktok, language, dates, party, contact + consent basis, status new/quoted/booked/lost, `offer_id`, `booking_id`, timestamps, SLA).
  - An `offers` entity (frozen price snapshot, expiry, link with `cid`, approval hash).
  - A staff push when a lead asks for something the AI may not decide.
- **Fix / reuse:**
  - Store the chat in a lead only when the guest gives contact details and consent (GDPR).
  - Store DM and WhatsApp leads from the `social_messages` rows that exist today.
  - Notify with `pushNotification`.
  - Offers go through the approvals queue (A-1).
  - Follow-up only with consent.
- **Effort:** M (5–6 d).
- **Running cost:** €0 (plus WhatsApp conversation fees if used, already incurred today).
- **Staff/owner time:** −; replaces ad-hoc tracking.
- **Benefit:** L5 "unanswered leads" becomes measurable; lead → booking conversion.
- **Depends on:** ATT-1, A-1.
- **Priority:** P1.
- **Acceptance:**
  1. A DM with dates → one lead (dedup per sender + dates within 24 h).
  2. Lead unanswered > X h → L5 finding and push.
  3. Offer approved, then the price changes before send → the offer is invalidated (hash mismatch) and must be re-approved.
  4. Offer expired → the link shows the current price, not the offer price.
  5. A booking with `lead_id` closes the lead as `booked`, exactly once.

#### AI-3 Escalation rules (discounts, cancellations, refunds, complaints → human)
- **Status:**
  - PARTIAL, good for "My booking": topic classification plus a keyword guard; only safe topics can be auto-sent (`guest-message-ai.ts:16-17,42,88-93`; `guest-message-rules.ts`). Tests: `ai-guards.test.ts` ("auto-reply guard…").
  - The public chat has no escalation path ("suggest messaging the hotel", `guest-assistant.ts:50`).
  - TV actions need guest confirmation; PMS actions need staff approval.
  - The real `ai_auto_reply` value in production is **UNKNOWN** (C0 R3).
- **Missing:** escalation from the public chat into a lead with a staff push; a shared rule list (one `escalationTopics` used by chat, DM and "My booking"); a rate limit on manage-booking POST (each message can trigger an Opus call).
- **Effort:** S (2 d).
- **Cost:** €0.
- **Priority:** P1 (rate limit: P0, a 1-line `allowAttempt`).
- **Acceptance:**
  1. "I want a refund" / "discount?" / complaint in any of 6 languages → never auto-sent; a staff push is created.
  2. 50 messages per minute to manage-booking → 429 after the limit, no AI calls beyond it.
  3. AI unavailable → no reply is sent; reception is notified (the existing `mayAutoSend(null)` → false path).

#### AI-4 Channels (web, email, WhatsApp, social inbox) under one assistant
- **Status:** PARTIAL.
  - Web chat = LLM. Social and WhatsApp DMs = rules plus a staff send (`dm-reply-db.ts:1`). Email inbox = `mail-inbox-worker.mjs`. Meta webhook handles `messaging` only, no comments.
  - Tests: `dm-social`, `whatsapp-inbox(-worker)`, `meta-connect`.
- **Fix:** the same tools (AI-2) produce DM *drafts*; staff approve (S6 of the social plan). There is no autonomous agent.
- **Effort:** M (4 d) after AI-2.
- **Cost:** included in AI-1 cap.
- **Priority:** P2 (R6).
- **Acceptance:** a DM draft and the web chat quote identical prices for the same request; no DM is sent without a staff click; duplicate webhook delivery (same `mid`) → one draft.

---

## 3. CRM and retention

#### CRM-1 Guest identity and repeat-guest identification (RG-08 / D-14)
- **Status:** DEFECTIVE.
  - Profiles are keyed by `lower(guest_email)` (`lib/guest-crm.ts:10-25`).
  - LTV = `sum(total_cents)` including future confirmed stays and folio extras (`:18`).
  - The campaign audience uses a different key (check-in email/phone, `scripts/campaign-core.mjs:85-96`).
- **Problems:** OTA relay emails split one person into several profiles; LTV is overstated.
- **Missing:**
  - a `guests` table (or `guest_identities`: email, phone E.164, name + birth date from check-in) with a manual merge;
  - LTV split into realised (checked_out, `roomRevenueSql` + accommodation folio) vs on the books.
- **Fix:** derive identities from bookings plus `guest_checkins`. Add a deterministic match (normalised phone, or name + DOB) with a "suggested merge" that staff confirm. No AI.
- **Effort:** M (5 d).
- **Cost:** €0.
- **Staff/owner time:** ~10 min/week confirming merges in season.
- **Benefit:** a correct repeat-guest rate; returning-guest offers reach the right people.
- **Priority:** P1 (R7, but needed by campaigns and attribution).
- **Acceptance:**
  1. The same phone across a Booking relay email and a direct email → one suggested merge, applied only after confirmation.
  2. LTV excludes future and cancelled stays and city tax.
  3. A merge is reversible (audit row).

#### CRM-2 Stay history, returning-guest / early-booking offers, birthday, referral, direct links
- **Status:** PARTIAL.
  - Stay history per email profile.
  - Campaigns with `minStays`, country and language filters; consent = latest answer (C0.2); OTA relay addresses excluded (`campaign-core.mjs:88`); owner approval hash (`lib/campaigns.ts:99-110`).
  - Birthday: latest consent and unsubscribes (C0.2, `birthday-core.mjs`).
  - Tests: `campaigns.test.ts`, `marketing-consent.test.ts` (5), `retention-birthday`.
- **Problems:**
  - Campaign content carries no coupon (the "CORALI10" preset is plain text) and no tracked link.
  - No early-booking offer entity.
  - Referral and loyalty are MISSING.
  - OTA-acquired guests who completed online check-in with a real email are reachable only if they gave consent at check-in. This is intended. It must stay consent-based, with OTA contract terms UNKNOWN (`05/07` legal list).
- **Fix / reuse:**
  - Campaign → generate a single-use or limited coupon (reuse `couponCodeFrom`, `direct-pricing.ts:160`) plus a link `?cid=<campaign>`.
  - "Returning guest" and "early booking" become `special_prices` with a `promotion` flag tied to `cid`.
  - Referral: postpone (P2).
- **Effort:** M (4 d) for coupon + cid; referral L (later).
- **Cost:** €0 (email). WhatsApp templates cost per conversation.
- **Priority:** P1 (coupon/cid), P2 (referral).
- **Acceptance:**
  1. A campaign email contains a link with `cid` and a coupon valid only in the campaign window.
  2. The coupon is rejected after `max_uses` or expiry (existing `couponProblem`).
  3. An unsubscribed or latest-"no" guest is excluded (existing test plus a new campaign-coupon test).
  4. Duplicate send impossible (C0.6 `unconfirmed` state).

#### CRM-3 Campaign → booking attribution
- See ATT-1. **Status:** MISSING.

---

## 4. Reviews and reputation

#### REV-1 Post-checkout review request
- **Status:** PARTIAL.
  - Gating was removed (C0.6): every guest sees the public links; a low rating alerts management (`app/api/public/review/route.ts:39-52`; `lib/review.ts:1-3`). The request needs `email_marketing_opt_in` and checks unsubscribes (`scripts/run-message-automations.mjs:76`). OTA bookings are excluded from guest messaging (`automation-core.mjs:105-108`).
  - Tests: `social-s0.test.ts`.
- **Problems:**
  - A stale code comment still describes gating (`run-message-automations.mjs:50`).
  - `reviewRoute` still classifies 1–3 as `private` (`automation-core.mjs:97-103`). That is fine for the alert, but the naming invites regressions.
  - The off-by-default flag and the production value are UNKNOWN.
- **Fix:** rename `route` to `alert`; fix the comment.
- **Effort:** S (0.5 d).
- **Priority:** P2.
- **Acceptance:** 1★ and 5★ get the same public links (existing test); a 2★ creates exactly one notification.

#### REV-2 Import of Google, Booking, Tripadvisor and Agoda reviews; dedup; translation; themes; reply suggestions with approval; alerts; ratings on the engine
- **Status:** MISSING. There is no `reviews` table, no importer and no reply flow. Grep for Google Business, Tripadvisor or mybusiness finds only UI links.
- **Missing (plan v2 §5):**
  - A `reviews(platform, platform_review_id UNIQUE, rating_native, scale, lang, text, posted_at, reply_status, theme_tags, translated_text)` table.
  - Importers: Google Business Profile API (needs Google approval of API access); CSV import for Booking, Tripadvisor and Agoda (Channex support UNKNOWN).
  - One AI call per new review (translation + themes + reply draft) through AI-1.
  - A reply published only after approval.
  - A "≥3 of the same theme in 60 days" rule.
- **Dedup:** the key is `(platform, platform_review_id)`. CSV rows without an id use a hash of (platform, date, author initials, first 80 characters). Averages stay on each platform's own scale; the combined score is weighted by count, with its definition shown.
- **Effort:** L (8–10 d) for Google API + CSV + AI + approval + engine badge.
- **Running cost:** AI below €2/month (about 30–80 reviews/month, Haiku/Sonnet-class or Opus at low effort ≈ €0.01–0.03 per review). €0 for APIs.
- **Staff/owner time:** 10–20 min/week approving replies.
- **Benefit:** faster replies, themes fed into operations, a conversion signal on the engine (only where platform terms allow).
- **Depends on:** AI-1, A-1, the legal check on displaying ratings.
- **Priority:** P1 (R4).
- **Acceptance:**
  1. Importing the same CSV twice → 0 new rows.
  2. A Google review edited by the author → updated in place, a new reply draft, and the old approval invalidated.
  3. AI failure → the review is stored untranslated, flagged `analysis_pending`, retried at most once per day.
  4. No reply is ever posted without an approval row whose hash matches the text.
  5. Cap reached → the import continues without AI.

---

## 5. Social Media Manager vs S0–S8

| Phase | State at `bec592c` | Evidence |
|---|---|---|
| S0.1 owner approval of campaigns | **Done in code, as a different design:** scheduling by the owner = approval plus a SHA-256 hash; the worker refuses a mismatch. The planned `pending_approval/approved` states were not added. | `lib/campaigns.ts:99-110`, `scripts/campaign-core.mjs:108`; `tests/social-s0.test.ts` |
| S0.2 operational vs marketing; consent | Done (C0.2) | `marketing-consent.test.ts` |
| S0.3 no duplicate sends | Partial: stale `sending` → `unconfirmed`, never re-sent (`campaign-worker.mjs:39-40`). **No provider reconciliation** (WhatsApp `statuses` by `wamid` still ignored). `unconfirmed` is shown only in the campaign view (`lib/campaigns.ts:125`), **not** in Reliability (`reliability-core.mjs:45` reads `failed` only). | |
| S0.4 no review gating | Done | above |
| S0.5 `ai_auto_reply` value | UNKNOWN (needs C0.7 on a copy) | `08-C0-REPORT.md` |
| S1 Approval Center, AI gateway, marketing audit, kill switch per channel, Graph version, Meta replay window | **Not started.** R6: `canApprove` still lets admin approve someone else's post (`lib/social.ts:18-20`). R7: Graph v21.0 vs v26.0 (`run-social-publisher.mjs:31` vs `meta-connect-core.ts:3`). R8: dedupe only by `mid` (`app/api/webhooks/meta/route.ts:50`). R9: no retention for `social_messages` and `campaign_recipients`. | |
| S2–S8 (assets, revenue intelligence, Ads, content studio, inbox automation, analytics, acceptance) | Not started. TikTok publishing is still manual (`social-publish-core.mjs:80`). No comment ingestion. | |

- **Verified:** none. The S0 code has unit and PGlite tests only. There was no Meta, WhatsApp or SMTP test in a real environment (GO-NO-GO-v206 §providers: NOT RUN).
- **Fix:**
  - Fold S1 into the shared A-1 (approvals) and AI-1 (gateway). Do not build a social-only centre.
  - Add `unconfirmed` to the Reliability query (S, 0.5 d, P0).
  - Fix R6/R7/R8 (S, 1–2 d, P1).
- **Acceptance:**
  1. A campaign recipient left in `sending` for 11′ → `unconfirmed`, shown in Reliability, never re-sent.
  2. Admin approval of another admin's post → refused once owner-only is set.
  3. A replayed Meta event with the same `mid` → no second row. The same event with no `mid` → deduped by (sender, timestamp, text hash).

---

## 6. Commercial dashboard, reports and KPIs

| KPI | Status | Where / problem |
|---|---|---|
| Room revenue, ADR, RevPAR | PARTIAL (fixed in C0.5 for reports) | `lib/room-revenue-sql.ts:9-11`, `app/pms/reports/page.tsx:32-73`. Tests `room-revenue.test.ts`, `reports-sql.test.ts`. **Open:** LTV (`guest-crm.ts:18`), `channel-sync` may overwrite `total_cents`, OTA gross vs net UNKNOWN. |
| Net RevPAR | MISSING | `channelYield` gives net revenue per channel (`revenue-analytics.ts:106-119`, test `revenue-analytics`) but no Net RevPAR. |
| Direct share | PARTIAL | "direct" mixes web and staff-entered bookings (`booking-fulfillment.ts:41-43` vs `reservations/route.ts:13`, audit RG-04). |
| OTA commission per channel | PARTIAL / DEFECTIVE | Percentage registry `channel_commissions` (schema `:1236-1244`). Not stored per booking. A missing channel counts as 0% (`revenue-analytics.ts:111`). Actual commission from OTA payloads is not captured (`run-channel-sync.mjs` has 0 `commission` hits). |
| Payment fees | DEFECTIVE / MISSING | A percentage estimate only (`paymentFeePercent`). Stripe's real `balance_transaction.fee` is never fetched. The card surcharge to the guest (`checkout/route.ts:29`) is a different thing. |
| Discounts | PARTIAL | Coupon use per booking-engine session. Special-price uplift is not measured. |
| Ad cost, AI cost | MISSING | No tables (AI cost: AI-1). |
| Ancillary revenue | PARTIAL | POS/department sales (`/pms/departments/sales`, tests `department-sales-db`); partner commission report without tests. |
| Daily/weekly owner brief | MISSING | No cron email or push summary. The sales advisor sends a notification only about department suggestions (`sales-advisor-worker.mjs:130-134`), and only at 09:20 (D-06 `:139-142`). The dashboard "finance" widget shows open balances (`app/pms/_dashboard/widgets.tsx:274-279`). |

#### KPI-1 One finance/KPI layer (`lib/commercial/finance.ts`, plan v2 §6.1)
- **Status:** MISSING. Each page writes its own SQL: `reports/page.tsx`, `reports/revenue/page.tsx`, `payments-report.ts`, `department-sales`.
- **Fix:**
  - Per booking: `netRevenue` (room via `roomRevenueSql` + services − refunds + retained cancellation fees, without VAT and city tax), `variableCost` (commission from a per-booking snapshot → registry fallback; real Stripe fee when known; service cost), `contribution`.
  - Store a `booking_economics` snapshot row (commission %, its source = registry/actual, fee) when the booking is created or synced, so later registry edits do not rewrite history.
- **Effort:** M (6–7 d).
- **Cost:** €0 (Stripe fee fetch: API calls only).
- **Priority:** P0 (R1).
- **Acceptance:**
  1. A cancelled booking with a €50 fee → net revenue €50, counted once.
  2. A POS charge to the room is not counted twice (room revenue excludes it; ancillary includes it once).
  3. A channel missing from the registry shows "commission unknown", **not** 0%.
  4. Editing the registry does not change last month's report (snapshot).
  5. All reports (month, channel, CSV, revenue strategy) reconcile to the layer ±€0.

#### KPI-2 OTA commission registry and Stripe fee capture
- **Status:** PARTIAL (percentage registry only).
- **Fix:**
  - Contract terms per channel with validity dates.
  - Capture the per-booking commission if Channex provides it (UNKNOWN; verify on staging).
  - Fetch the Stripe fee from `balance_transaction` in the webhook or reconcile run (`reconcile-core.mjs` already reads Stripe).
- **Effort:** S–M (3 d).
- **Cost:** €0.
- **Priority:** P1.
- **Acceptance:** a test-mode payment stores the fee exactly as Stripe reports it; a refund adjusts it; a missing fee → "estimated" flag.

#### KPI-3 Owner morning brief (Commercial Manager v1, plan v2 §3)
- **Status:** MISSING. The sales advisor (runs → suggestions → apply) is the reusable pattern (`scripts/sales-advisor-worker.mjs`, tables `sales_advisor_runs`/`sales_suggestions` schema `:2585-2620`). Tests: `department-sales*`.
- **Fix:**
  - Make the advisor general: the deterministic sections (pace 7/30/90 vs STLY, P-5 gaps, L1–L7 findings, unanswered leads, new reviews, results of earlier actions), plus **one** AI call per day for "≤3 actions with cost, benefit and uncertainty".
  - Delivery: PWA push plus e-mail, and `/pms/commercial`.
  - Fix D-06 with a "due if not run today after 09:00" rule.
- **Effort:** M (6–7 d).
- **Running cost:** ≈€1.5–3/month (one Opus call per day).
- **Staff/owner time:** 5 min/day.
- **Benefit:** the owner sees lost money and the top actions daily.
- **Depends on:** KPI-1, L-1, AI-1, P-5.
- **Priority:** P0 (R1).
- **Acceptance:**
  1. The cron misses 09:20 → it still runs once that day (test of the due rule).
  2. AI fails or the cap is reached → the brief is sent without the AI section, with "AI unavailable".
  3. The brief is never sent twice in a day (idempotency key = date).
  4. Every number in the brief equals the KPI-1 layer for the same date.

---

## 7. Revenue leakage detection (L1–L7)

| Rule | Status | Existing evidence | Gap |
|---|---|---|---|
| L1 unpaid balances | PARTIAL | Auto-collection before arrival (`scripts/balance-collection-core.mjs`); stuck balance links in Reliability (`reliability-core.mjs:171`); dashboard balances (`widgets.tsx:274`) | No finding for "balance > 0 at departure ≤2 d or already departed" with an amount and a resolve button |
| L2 uncharged services | PARTIAL (good) | `reconcile-core.mjs:20-34`: POS room charge without folio, void not reversed, app order without folio, cancelled order not reversed; duplicate folio charge `:17-19`. Tests: `reconcile-v189.test.ts` | Late checkout without a charge; `guest_orders` (vs `department_orders`); partner orders |
| L3 wrong discounts | MISSING | — | Night below the floor (P-2); coupon over the allowed amount; discount on an OTA booking |
| L4 payment problems | PARTIAL (good) | `paid_no_room` (`reliability-core.mjs:169`, C0.1); provider vs folio orphans (`reconcile-core.mjs:9-16`); stale sessions `:170`. Tests: `booking-payment-lifecycle.test.ts` (11), `reliability.test.ts` | Double payment from the same guest across sessions; authorisation near expiry |
| L5 unanswered leads | MISSING | Depends on LEAD-1 | |
| L6 commission discrepancies; unpaid partner commissions | MISSING | `partner_orders.commission_cents` reported by the partner (schema `:2086-2087`); no settlement table | OTA actual vs contract; partner settlement status |
| L7 sync mismatch | PARTIAL (availability) | Channex read-back and OTA mismatches (`reliability-core.mjs:121-136`) | **Rates** not read back |
| Failed sends | PARTIAL | Campaign `failed` (`reliability-core.mjs:45`); delivery failures and uncertain (`:157-162`) | Campaign **`unconfirmed`** missing (§5) |

#### L-1 Leakage findings engine
- **Fix:**
  - One `commercial_findings(rule, key UNIQUE, amount_cents, booking_id, status open/seen/fixed, first_seen, last_seen)` table.
  - The rules are plain SQL in a `leakage-core.mjs` beside `reconcile-core.mjs`, run by the existing cron, auto-resolved when the condition clears.
  - Reuse the reconcile and reliability queries; do not duplicate them (import them).
- **Effort:** M (5 d) for L1, L3, L4-extra, L6-partner and the `unconfirmed` fix. L5 after LEAD-1. L7 rates after R2.
- **Cost:** €0.
- **Staff/owner time:** 5–10 min/day in season.
- **Benefit:** direct recovery of unpaid or uncharged amounts. Typical small-hotel leakage is 0.5–2% of revenue (industry estimate, UNVERIFIED for Corali).
- **Priority:** P0 (R1).
- **Acceptance:**
  1. Each rule has a fixture that fires once and a fixture that does not.
  2. The same condition on the next run → `last_seen` is updated, no new row.
  3. The condition fixed → auto `fixed`.
  4. Staff mark "seen" → it does not re-alert until the amount changes.
  5. Rule SQL error → that rule is marked UNKNOWN in the brief; the others still run.

---

## 8. Approval mechanisms (current inventory)

| # | What is approved | Where | Who | Invalidated when content changes | History | Kill switch | Budget |
|---|---|---|---|---|---|---|---|
| 1 | Social posts | `app/api/pms/social/route.ts:78-88`, `lib/social.ts:9-20` | `integrations.write`; a second person unless owner | Yes: edit → draft (`postTransition`) | `approved_by/at` | Withdraw | — |
| 2 | Bulk campaigns | `lib/campaigns.ts:99-121` | **Owner only**, with a content hash | Yes: hash checked by the worker | `approved_by/at/hash` | Cancel | — |
| 3 | Partner catalogue changes | `lib/partners.ts:150-174`, `partner_change_requests` | `integrations.write` | Newer request supersedes | `decided_by/at/reason` | — | — |
| 4 | Partner offers | `lib/partners.ts:133` (`decideOffer`) | `integrations.write` | — | `decided_by/at` | — | — |
| 5 | Pricing suggestions (E2) | `app/api/pms/pricing-suggestions/route.ts:17-31` | `pricing.create` | Yes: re-derived on the server; gone → `SUGGESTION_EXPIRED` | `pricing_suggestion_decisions` | — | — |
| 6 | Pricing AI apply (E3) | `app/api/pms/pricing-ai/route.ts:30-48` | `pricing.create` | Re-checked ±35% against the current price, but **not** against the model's original proposal (the proposal is never stored) | `price_change_log` | — | — |
| 7 | Auto-pricing mode | `app/api/pms/auto-pricing/route.ts:20-25` | `pricing.edit` (admin) | — | `price_change_log` (mode) | Set off/suggest | — |
| 8 | PMS assistant actions (incl. `season_price`, `folio_charge`, `guest_message`) | `lib/assistant-actions.ts:122-127` | the action's own permission; runs once | — (payload frozen at proposal) | `assistant_actions.decided_by/at` | — | — |
| 9 | Sales-advisor department offers | `lib/department-sales.ts:265-277` | `reports.financial` | Staff may edit before apply | `sales_suggestions.handled_by/at` | — | discount ≤40% |
| 10 | TV assistant actions | `lib/tv-assistant.ts:110,209,274` | guest confirmation | — | `tv_assistant_actions` | — | — |
| 11 | Guest orders (upgrade / late checkout) | `lib/guest-orders.ts:94-146` | staff | D-15: no re-check on confirm | — | — | — |
| 12 | WhatsApp templates, TV privacy/devices, staff app, housekeeping inspections | various routes | — | — | — | — | — |

- **Audit:** every route above is wrapped in `audited(...)` (`lib/audit.ts`, `audit_logs` schema `:910`). Price-relevant routes add `snapshot` before/after. Tests: `rbac-audit`.

#### A-1 Shared approvals queue (Approval Center)
- **Status:** MISSING. There are 12 separate patterns, no shared queue or view, no budgets, and no per-domain kill switch.
- **Fix (not a new agent):**
  - One `approvals(id, domain, subject_type, subject_id, payload_json, payload_hash, value_cents/risk, requested_by, required_role, status pending/approved/rejected/expired/invalidated, decided_by/at, reason, expires_at)` table.
  - A `lib/approvals.ts` API: `request()`, `decide()`, and `assertStillValid(subject)`, which recomputes the hash and invalidates on mismatch.
  - Existing domains call `request()` instead of their own status. Keep their tables as subjects; migrate one domain at a time, starting with pricing (5, 6, 7, 8-season_price) and campaigns (2).
  - One `/pms/approvals` page that lists all pending items with value and expiry.
  - Kill switches: a `commercial_switches(domain, enabled, changed_by)` row read by each worker (campaigns, auto-pricing, social publisher, AI features).
  - Budgets: `budgets(domain, period, cap_cents)` checked at `request()` for ads and AI.
- **Effort:** L (8–10 d) for the core + pricing + campaigns + page; other domains M later.
- **Cost:** €0.
- **Staff/owner time:** −; one inbox in place of many.
- **Benefit:** owner control (spec §3), fewer misses.
- **Depends on:** none.
- **Priority:** P0 for pricing and campaigns; P1 for the rest.
- **Acceptance:**
  1. A price proposal approved, then the current price changes (another rule) before apply → `invalidated`, nothing written.
  2. A campaign edited after approval → not sent (existing behaviour now goes through the shared API).
  3. Double click on approve → one effect (status CAS `WHERE status='pending'`).
  4. Kill switch off → workers skip and log, pending items stay pending.
  5. A request over budget → `rejected: BUDGET` without owner override; the owner can raise the cap (logged).
  6. Expired approvals are never executed.

---

## 9. Attribution and finance definitions

#### ATT-1 Attribution chain (cid / offer_id / lead_id → booking)
- **Status:** MISSING.
  - UTM exists only in DM and social links (`dm-availability.ts:79-82`, `social-reply.ts:26`).
  - The engine ignores it (0 `utm` hits in `app/book`, `app/api/public/checkout`).
  - `booking_sessions` and `bookings` have no attribution columns.
  - `pos_sales.announcement_id` is never written (RG-07).
- **Missing:** carry `cid` (and utm_*) from the landing → `booking_sessions.attribution_json` → `bookings` on fulfilment. Also the `lead_id`/`offer_id` foreign keys. A web/staff split of "direct" (`channel='direct_web'` vs `direct_staff`, derived from `booking_sessions.fulfilled_booking_id`).
- **Effort:** M (3–4 d).
- **Cost:** €0.
- **Priority:** P0 (everything that measures depends on it; R3 in the plan).
- **Acceptance:**
  1. `/book?cid=c12&utm_source=ig` → the paid booking has `cid=c12`.
  2. An invalid or oversized `cid` is dropped, and the booking still succeeds.
  3. A staff-entered direct booking is never labelled `direct_web`.
  4. A cancelled session leaves no attribution on any booking.

#### ATT-2 Attributed vs incremental, OTA savings, net contribution
- **Status:** MISSING. No code computes incremental bookings, holdouts or OTA savings. Plan v2 §6.2–6.3 has the correct definitions.
- **Double-counting risks found in code:**
  1. POS charged to the room counted in both `pos_sales` and `total_cents` (D-01; reports fixed via `roomRevenueSql`, LTV not fixed).
  2. Commission computed on extras and city tax when `total_cents` is used (`channelYield` input is now room revenue on the strategy page, but the guest CRM and other consumers are not).
  3. A booking reached through DM + campaign + coupon could be claimed by several actions unless "one action per booking, last click 30 d" is enforced.
  4. "OTA savings" summed per direct booking would count organic direct guests. The plan says aggregate-only, as an estimate.
  5. Discounts subtracted again on top of a net price.
- **Fix:** implement plan v2 §6 in the KPI-1 layer:
  - attributed contribution = Σ contribution of bookings with the action id;
  - incremental only with a holdout (a random 50% split of the campaign audience is already feasible in `audienceQuery`);
  - otherwise show "not measured" plus the attributed contribution as an upper bound.
- **Effort:** M (4 d) after KPI-1 and ATT-1.
- **Cost:** €0.
- **Priority:** P1.
- **Acceptance:**
  1. A booking with both a `cid` and a `lead_id` → attributed to exactly one action (the latest within 30 d).
  2. A campaign with holdout: incremental = test − control (scaled). Without holdout → "not measured".
  3. Ad cost and AI cost are charged to the action, not the booking.
  4. Totals across actions ≤ total contribution.

---

## 10. Proposed single architecture (on top of existing modules, no new agents)

```
lib/commercial/rates.ts     ← seasonRuleFor/typeNightlyCents + one occupancy query (fixes D-03/D-04); floors (P-2)
lib/commercial/finance.ts   ← roomRevenueSql + booking_economics snapshot (commission, Stripe fee) → net revenue / contribution (KPI-1)
lib/approvals.ts + approvals table   ← one queue, payload hash, invalidation, kill switches, budgets (A-1);
                                       existing tables stay as subjects
lib/ai/call.ts (+ .mjs twin)  ← wraps anthropicApiKey: cap, per-feature switch, ai_runs usage/cost, fallback = existing FAQ/null paths (AI-1)
scripts/leakage-core.mjs    ← L1–L7 SQL rules beside reconcile-core/reliability-core → commercial_findings (L-1)
scripts/sales-advisor-worker.mjs → generalised "commercial brief": deterministic sections + 1 AI call/day (KPI-3)
Proposals from every engine (auto-pricing suggest, rule suggestions, pricing AI, assistant, gap finder) → approvals → ONE apply
  function → rate_rules/special_prices/min_stay + price_change_log + channel push
One sales assistant = the existing web chat + typed tools (publicAvailability, bookingDeepLink + cid); DM uses the same tools as drafts
Attribution: cid/lead_id/offer_id carried booking_sessions → bookings; every action and cost keyed by that id
AI only for: daily brief text, chat replies, review translation/themes/reply drafts, optional pricing commentary.
Prices, availability, money, gaps and leakage stay deterministic.
```

---

## 11. Owner decisions needed

1. **AI budget:** confirm the €50/month hard cap (€100 with approval) and the 50/80/100% alerts. Should public chat and "My booking" stay on Opus 5.5, or move to Sonnet 5.5 / Haiku 5.5 where tests show the same quality? This is the owner's decision.
2. **Absolute floors and ceilings** per room type, and the maximum drift (for example 35% over 30 days) before owner-only approval.
3. **Auto-pricing "auto" mode:** owner-only, or kept off until R2? Read-only check of the current production value (C0.7 on a copy).
4. **`ai_auto_reply`:** keep or turn off (after reading the production value).
5. **Lead capture in the public chat:** which consent text, and the retention period for leads and chat logs.
6. **Reviews:** apply for Google Business Profile API access; agree to CSV exports from Booking, Tripadvisor and Agoda; permission (and the platform terms) to show ratings on the booking engine.
7. **OTA commission:** real contract percentages per channel. Can Channex provide per-booking commission? Verify on staging.
8. **Approval roles:** should admin still approve posts, partner changes and pricing suggestions, or only the owner? Spending limits per domain.
9. **Campaign holdout:** accept holding back a random 50% of the audience to measure real incremental effect.
10. **Pms-test run:** allow installing `claude/commercial-c0` on pms-test with Stripe, Meta and WhatsApp in test mode. **Nothing above can become VERIFIED without it.**
