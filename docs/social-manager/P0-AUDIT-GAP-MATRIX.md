# AI Social Marketing Manager — P0 Audit & Gap Matrix

**Spec:** CORALI AI Social Marketing Manager 2027, v1.0, §12 P0 and §14.
**Type:** read-only audit. No code, database, production or device was changed.

**Audited commit:** `1a455b6`, branch `claude/beach-guide-b0-design`.
- Production v206 is `1686d79`.
- `git diff 1686d79 1a455b6` over every social, campaign, DM, webhook, review and guest-message file is **empty**. The findings below therefore also describe production v206.
- Test environment: pms-test, the same code line. The 599/599 tests of GO-NO-GO-v206 are general tests and **do not certify** this module.

---

## 1. Summary

The PMS already has a small social module:
- social posts with an approval step;
- a safe Facebook/Instagram publisher;
- one inbox for FB / IG / TikTok / WhatsApp / e-mail, with reply drafts that use live availability;
- bulk e-mail/WhatsApp campaigns with consent and unsubscribe.

Most of the spec does not exist yet: brand studio, asset rights, calendar, AI content, gap-driven campaigns, attribution, ads, A/B tests and the marketing dashboard.

| Status | Count | IDs |
|---|---|---|
| EXISTS | 1 | SM-09 (posts only) |
| PARTIAL | 23 | SM-01, 03, 04, 06, 07, 08, 10–19, 22, 25–30 |
| MISSING | 6 | SM-02, 05, 20, 21, 23, 24 |
| UNKNOWN | 1 | Actual cron schedule on the live server (§6) |

The six MISSING items are counted once. SM-24 has only a fragment: a UTM link is generated but never stored.

## 2. Gap matrix SM-01 – SM-30

| ID | Status | Evidence | Missing |
|---|---|---|---|
| SM-01 Brand profile | PARTIAL | Hard-coded hotel facts incl. «50 steps, no lift» `lib/guest-assistant.ts:46-58`; room catalogue from DB; `booking_policy_texts`; `lib/message-brand.ts` (e-mail look); `lib/room-photos.ts` | No brand-profile entity (logo, colours, tone, approved facts); no approved photo/video library |
| SM-02 Content generation | MISSING | Post = free text ≤ 2200 + `imageUrl`/`linkUrl` (`app/api/pms/social/route.ts:13`); only check is «IG needs image» (`:87`) | AI captions/hashtags/CTA/briefs, reels/stories/video, per-platform preview, size/format/rights checks |
| SM-03 Six languages | PARTIAL | Guest languages el/en/fr/de/it/es (`lib/booking-i18n.ts:1`); regex language detection (`lib/social-reply.ts:13-20`); replies in 6 languages (`lib/dm-availability.ts:68-75`) | Posts have one caption, no language field; no market adaptation; PMS staff UI el/en only |
| SM-04 Truthfulness | PARTIAL | Prompt rules «never invent prices/facilities», stairs/no-lift (`guest-assistant.ts:49-55`); booking access checkbox | No validator on post text/images. **Review gating risk** (§5 R5) |
| SM-05 Asset library | MISSING | — | Ownership, licence, consent, expiry, versions, block on unapproved |
| SM-06 Calendar | PARTIAL | `social_posts.scheduled_at`; campaign worker in Europe/Athens (`scripts/campaign-worker.mjs:7`) | Calendar view, channel/language/goal planning, suggestions |
| SM-07 Meta / TikTok | PARTIAL | FB `/photos` or `/feed`, IG `/media` → `/media_publish` (`scripts/run-social-publisher.mjs:33-46`); TikTok = `manual` (`scripts/social-publish-core.mjs:80`) | Images only (no reels/video/stories); Graph version v21.0 in publisher vs v26.0 in connect (`meta-connect-core.ts:3`) |
| SM-08 State machine | PARTIAL | draft / pending_approval / approved / processing / published / partially_published / failed / rejected / uncertain (`lib/social.ts:6-15`); `approved_by/at`; edit resets approval (`route.ts:88`) | No `scheduled`, `cancelled`; no version hash; no per-post account |
| SM-09 Idempotency | **EXISTS (posts)** | `FOR UPDATE SKIP LOCKED` claim, 10′ lease, ≤ 3 attempts, write-ahead «sending», timeout/5xx → UNCERTAIN never auto-retried, expired lease → uncertain, human resolve (`social-publish-core.mjs:14-90,121-131`); tests `tests/social-publish.test.ts` | Rate limiting vs Meta quotas; automatic reconciliation (GET recent page posts) instead of human check |
| SM-10 Kill switch | PARTIAL | Withdraw approved→draft; campaign cancel (`lib/campaigns.ts:108-115`); uncertain/stuck alerts (`social-publish-core.mjs:63-66`, `health-core.mjs:53`, `sentinel-core.mjs:35,68`) | Per-channel/per-campaign pause; cancel for failed/uncertain; bulk cancel |
| SM-11 Occupancy analysis | PARTIAL | `lib/occupancy.ts:6`; pace/pickup/STLY `lib/revenue-analytics.ts:34-88`; `bookings.cancelled_at` | Owner target, lead-time report, feed into marketing |
| SM-12 Gap detection | PARTIAL | Rule demand suggestions `lib/pricing-suggestions.ts:12-43`; AI pricing `lib/pricing-ai.ts:82-121`; sales advisor cron | 7/14/30/60 gaps → campaign proposal (market, language, creative, window, cost) |
| SM-13 Booking deep links | PARTIAL | `bookingDeepLink` with dates, guests, lang, `utm_source/medium=dm` (`dm-availability.ts:79-82`); live availability at draft (`dm-reply-db.ts:15`); engine re-checks at checkout (`booking-fulfillment.ts:37`) | Room type and campaign ID in link; re-check at send time; UTM ignored by the engine |
| SM-14 No AI writes | PARTIAL | DM drafts only rooms with `available>0` (`dm-availability.ts:94`); AI pricing suggest-only, clamp ±35% (`tests/ai-guards`) | Stale-offer exclusion for social. Note R4: rule-based auto-pricing writes prices |
| SM-15 Offer guardrails | PARTIAL | Pricing suggestions need approval (`pricing_suggestion_decisions`); coupons with validity/max uses | Floor margin, max discount, AI offer tied to campaign |
| SM-16 Unified inbox | PARTIAL | `social_messages` for FB/IG/TikTok/WhatsApp/e-mail (`lib/social-state.ts:8-42`); booking match by phone/e-mail; WhatsApp templates; staff send manually (`route.ts:48-76`) | Assignment, priority, SLA, lead entity; **comments** (webhook handles `messaging` only); reception lacks `integrations.read` to open the page |
| SM-17 AI intent/drafts | PARTIAL | Regex language + template draft with live availability; LLM draft with escalation only for booking messages (`guest-message-ai.ts:14-18,88-93`) | AI intent for social DMs; approved knowledge base |
| SM-18 DM-to-booking | PARTIAL | `stay_request_json`, `suggested_reply`; deep link with UTM | Lead ID, click tracking, booking ↔ DM link |
| SM-19 Reviews/comments | PARTIAL | `review_requests`; private feedback page | Topic detection, AI reply drafts, comment ingestion |
| SM-20 UGC/influencers | MISSING | Coupons usable as codes | Everything else |
| SM-21 Meta Ads | MISSING | 0 hits for ads API | Everything |
| SM-22 Spend approval/caps | PARTIAL | Post approval by a second person unless owner (`lib/social.ts:18-20`) | Campaigns have no approval (R1); no budgets/caps |
| SM-23 A/B tests | MISSING | — | Everything |
| SM-24 Attribution | MISSING | UTM generated only in `social-reply.ts:26`, `dm-availability.ts:80`; `bookings.channel` default 'direct' | No utm/campaign columns on `bookings` / `booking_sessions`; checkout carries no attribution; no reconciliation |
| SM-25 Owner dashboard | PARTIAL | Dashboard widgets, action centre, notifications | Marketing dashboard, weekly report |
| SM-26 Module | PARTIAL | Social and campaigns inside PMS, reuse `provider_connections`, notifications | Separate module boundary/namespace |
| SM-27 Read-only adapter | PARTIAL | `publicAvailability` (`lib/public-rate.ts`) used by DM drafts | Formal read-only adapter, minimal-PII view; `social-state.ts:17-38` reads bookings directly |
| SM-28 Durable jobs/webhooks | PARTIAL | Leases + fencing + heartbeat (`scripts/job-control-core.mjs:17-89`); outboxes `channel_sync_outbox`, `alert_outbox`, `api_webhook_deliveries`; Meta and TikTok HMAC (`lib/social.ts:23-38`, TikTok ±300 s window); dedupe on `(owner_id, external_id)`; Meta token expiry (`meta-connect-core.ts:35-39`) | Meta replay window (dedupe by `mid` only; null `mid` not deduped); **campaign re-claim duplicate risk** (R2); no page-token expiry check in publisher |
| SM-29 AI gateway | PARTIAL | Anthropic SDK, `maxRetries:1`, timeouts, zod/JSON-schema output, prompt-injection clause, null fallback; key encrypted in `provider_connections` | Gateway abstraction, spend/token accounting, global limit, provenance log |
| SM-30 RBAC / secrets / GDPR | PARTIAL | Roles in `lib/security/permissions.ts:37-61`; AES-256-GCM secrets; `audited()` with redaction; consent columns; `marketing_unsubscribes` + signed link | Marketing-specific permissions (approval = anyone with `integrations.write`); retention for `social_messages`, `campaign_recipients` |

## 3. Existing tables

`social_posts`, `social_messages`, `campaigns`, `campaign_recipients`, `marketing_unsubscribes`, `coupons`, `special_prices`, `pricing_suggestion_decisions`, `auto_pricing_settings`/`auto_price_days`, `sales_advisor_runs`, `partner_offers`, `review_requests`, `provider_connections` (+ `_audit`), `provider_tokens`, `bookings` (no UTM), `booking_sessions`, `audit_logs`, `pms_notifications`, `job_leases`, `cron_runs`, `cron_heartbeat`, `alerts`/`alert_outbox`, `reconciliation_runs`.

## 4. Reusable infrastructure (SM-26: reuse, do not duplicate)

| Need | Reuse |
|---|---|
| Publish once, uncertain state, human resolve | `scripts/social-publish-core.mjs` (best template for every external send) |
| Leases, fencing, heartbeat, cancellable fetch | `scripts/job-control-core.mjs` |
| Alerts with backoff/escalation | `scripts/alert-core.mjs` |
| Reconciliation | `scripts/ota-reconcile-core.mjs`, `reconcile-core.mjs` |
| Action states succeeded/failed/unconfirmed | `scripts/journey-core.mjs` |
| Monitoring | `reliability-core.mjs`, `sentinel-core.mjs`, `health-core.mjs` |
| Webhook signatures | `lib/social.ts` |
| Secrets | `lib/provider-connections.ts` (`sealProviderSecrets`) |
| Audit | `lib/audit.ts` `audited()` |
| Rate limit | `lib/request-limit.ts` |
| Structured AI output | `zodOutputFormat` in `guest-message-ai.ts`, `pricing-ai.ts` |

Existing tests to keep green: `social`, `social-publish`, `dm-social`, `campaigns`, `meta-connect`, `whatsapp-inbox(-worker)`, `ai-guards`, `ai-suggestions`, `offers`, `revenue-analytics`, `auto-pricing`, `rbac-audit`, `encryption`, `job-control`, `reliability`, `journey`, `retention-birthday`.

## 5. Risks in the current code (spec §3: «the owner approves every publication, offer, external reply and spend»)

These already act **without owner approval** or are inconsistent with the spec. They are recorded here, not changed: P0 is read-only.

| # | Finding | Evidence | Severity (proposal) |
|---|---|---|---|
| R1 | Bulk e-mail/WhatsApp campaigns: owner **or admin** schedules and the worker sends; no separate approval step | `lib/campaigns.ts:98-105`, `campaign-worker.mjs` | P1 |
| R2 | Campaign worker re-claims recipients in `sending` after 10′ (`attempts<3`) → a slow provider can cause **duplicate messages** | `scripts/campaign-worker.mjs:34` | P1 |
| R3 | AI auto-reply to booking guests when `ai_auto_reply=1` (default off): sent by e-mail/push if model + keyword guard say safe | `lib/guest-message-auto.ts:33-40` | P2 (owner switch, but conflicts with §3) |
| R4 | Auto-pricing in «auto» mode writes `rate_rules` hourly (rule-based, not AI) → booking engine and Channex | `scripts/auto-pricing-worker.mjs:1-3,68-70` | P2 (outside marketing; note only) |
| R5 | **Review gating**: 4-5★ → public sites, 1-3★ → private form. Platforms such as Google prohibit this practice. The review step is off by default. | `lib/review.ts:1-2`, `automation-core reviewRoute` | P1 if enabled |
| R6 | Social approval: an admin can approve another's post; the owner can approve their own. Spec §3 wants the owner | `lib/social.ts:18-20` | P2 |
| R7 | Graph API version mismatch v21.0 / v26.0 | `run-social-publisher.mjs:31`, `meta-connect-core.ts:3` | P2 |
| R8 | Meta webhook dedupe only by `mid`; no timestamp/replay window | `app/api/webhooks/meta/route.ts:147` | P2 |
| R9 | No retention for `social_messages`, `campaign_recipients` (GDPR) | `retention-core.mjs:1-3` | P2 |

## 6. UNKNOWN / to verify before P1

1. Actual cron schedule on the live cPanel. Code comments say the publisher runs every 5′ and the automations every 1′.
2. Which Meta permissions the hotel app actually holds and its App Review status. These must be checked on the Meta developer console with the owner.
3. TikTok Content Posting API eligibility for the hotel account.
4. Whether campaigns or `ai_auto_reply` are **on** in production today. This is a read-only check of the settings with the owner.

## 7. Next phase (proposal, needs approval)

P1 Core, per spec §12, in test accounts only:
- brand profile;
- asset library with rights;
- calendar;
- states `scheduled`/`cancelled` plus a version hash;
- owner-only approval;
- per-channel kill switch;
- marketing audit.

Before P1: the owner's decisions in [OWNER-DECISIONS-EL.md](OWNER-DECISIONS-EL.md), and fixes for R1/R2/R5 as a separate small step.

## 8. PASS / FAIL of P0

**PASS:** every SM-01–30 item has a status and file:line evidence, and the audited commit is recorded. No change was made.
**Open:** the 4 UNKNOWN items in §6 need the owner or live-server access.
