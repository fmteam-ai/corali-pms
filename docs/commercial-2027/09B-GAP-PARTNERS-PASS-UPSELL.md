# Gap analysis B · Partners, Guest Privilege Pass, partner offers, commissions, Guests/TV channels, upselling

**Repository:** `/home/user/corali-pms`, branch `claude/commercial-c0`, commit `bec592c`. Read-only review; nothing was changed, installed or called externally.
**Builds on:** `docs/commercial-2027/01-COMMERCIAL-SYSTEM-AUDIT.md` (RG-07, RG-09; D-11, D-12, D-15) and `08-C0-REPORT.md` (C0.3).
**Status scale:** VERIFIED (real-environment evidence in the repo) / PARTIAL / DEFECTIVE / MISSING / UNKNOWN.
**Real-environment evidence found:** none for any feature in this scope. `docs/qa/*` only list `tests/partners.test.ts` among unit tests run (e.g. `docs/qa/qa-logs-v207/F11.log:2`); 08-C0-REPORT §4 says nothing is VERIFIED until pms-test. **So no feature below is VERIFIED.** The production state (feature off, no businesses, as the owner says) is **UNKNOWN from the repo**; the C0.7 read-only tool reads it (`scripts/commercial-analysis-core.mjs:30`) but has not been run.

---

## 1. How the partner system works today (plain language, for the owner)

1. **One switch.** In PMS → Συνεργαζόμενες Επιχειρήσεις there is one on/off switch. While it is off (the default), guests see no businesses, the guest card is hidden, and businesses cannot sign in. You can prepare everything first and switch on later.
2. **You add each business** with name, category (restaurant, bar, café, fast food, car rental, boats, activities, beauty, shop, other), description in Greek and English, phone, email, address, hours, website and menu links, logo, whether it delivers to the hotel or the guest picks up, how it is paid (cash, card machine, payment link), **one commission percentage (0–50%)**, an "active" tick and a display order.
3. **You create a login** (email + a password the PMS shows once) for each person at the business. They open `booking.hotelcorali.gr/partner` on their phone. They stay signed in for 60 days.
4. **In their app the business can:** see and handle guest orders (accept, decline, ready, completed, cancel, send a payment link, mark paid); check the **guest card**; propose offers; and edit its menu/price list.
   - **New or changed services and prices wait for your approval** (C0.3). Removing an item is immediate.
   - **Offers wait for your approval.** You can also withdraw an approved offer at any time; it disappears at once.
5. **Guests** see the businesses in "My booking" (the hotel guest app). Businesses with a hotel-guest offer come first. Guests can order from the menu. **The guest always pays the business directly**; the hotel never handles that money.
6. **The guest card** (in "My booking", during the stay) shows the guest's first name, departure date, a QR code and a 6-digit number that changes every minute. At the business, staff scan the QR or type the 6 digits. The app answers "✓ Hotel Corali guest: Maria, staying until 14/08" and lists the business's hotel-guest offers. Staff then record the use, optionally with the bill amount.
7. **Commission.** The hotel's commission is calculated **only** from:
   - orders the business itself marks "completed";
   - uses it records with a bill amount.

   The PMS shows a monthly commission table. **It does not invoice, collect or track payment of the commission**: that happens outside the system today.
8. **TV.** The TV assistant mentions partners only if a separate "show on TV" setting is on. There is no screen to change that setting. There is no partners tab on the TV.

**In one sentence:** the tools exist and are mostly sound. Before you switch on, fix the points in §4, decide the money rules (§5), and run one test season on pms-test with a friendly business. The main points: the hotel cannot correct or void what a business reports, the commission report has date errors, and guests can order before they arrive.

---

## 2. What exists, where, and how (technical map)

| Area | Code |
|---|---|
| Pure rules (validation, pricing, order steps, offer windows, uses) | `lib/partners-core.ts:24-120` |
| DB layer (PMS, partner app, guests) | `lib/partners.ts:39-434` |
| PMS API (`integrations.read` / `integrations.write`, audited, trusted origin) | `app/api/pms/partners/route.ts:1-61` (actions at `:10-21`, `audited` at `:61`) |
| PMS UI | `app/pms/partners/page.tsx`, `app/pms/partners/partners.tsx` (switch `:60`, form `:74-95`, approvals `:119-150`, commission `:177-186`) |
| Partner app (PWA, Greek-only) | `app/partner/page.tsx`, `app/partner/partner-app.tsx` (tabs orders / pass / offers / menu `:89`), `app/partner/partner.css` |
| Partner API (cookie session) | `app/api/public/partner/route.ts:1-67` |
| Guest API ("My booking") | `app/api/public/partners/route.ts:1-42`; UI `app/manage-booking/guest-partners.tsx` (pass `:58,164-190`) |
| Guest pass crypto | `lib/guest-pass-core.ts:1-37` |
| Schema | `server/postgres-schema.sql`: `partners` 1994, `partner_items` 2021, `partner_offers` 2036 (+`guests_only` 2112, `max_uses` 2128, `time_from/to` 2130-2131), `partner_users` 2056, `partner_sessions` 2068, `partner_orders` 2075, `partner_push_subscriptions` 2102, `partner_redemptions` 2115, `partner_settings` 2134 (+`show_on_tv` 2140), `partner_change_requests` 3456 |
| Tests (unit / PGlite only) | `tests/partners.test.ts` (13 tests: priceOrder ×5, canUse, offerOpen, offerInput, sortPartners, nextStatuses, guest pass ×2); `tests/partner-changes.test.ts` (5 tests: approval flow, isolation of item ids, TV gating) |
| Upselling | `lib/guest-orders-core.ts`, `lib/guest-orders.ts`, `app/api/public/guest-orders/route.ts`, `lib/upsell.ts`, `lib/upsell-db.ts`, `lib/guest-portal.ts` (department services and announcements), `tests/guest-orders.test.ts` (3), `tests/guest-portal.test.ts` (6) |
| TV | `lib/tv.ts:135-156` (extras list, QR codes), `lib/tv-assistant.ts:135,140`, `lib/tv-nearby-core.ts:207-212` |

---

## 3. Feature-by-feature gap matrix

Effort scale: **S** ≤ 2 days, **M** 3–7 days, **L** > 7 days. Running costs: none of the fixes needs new infrastructure; they reuse the existing PostgreSQL, web push (VAPID) and Next.js app. "€0" means no new recurring spend.

### F1 · Feature switch and PMS partner registry
- **Status:** PARTIAL.
- **What exists:**
  - `partner_settings.enabled`, default 0 (`schema:2134-2138`). Read by `partnersEnabled`, written by `setPartnersEnabled` (`lib/partners.ts:209-214`).
  - The switch is enforced at: partner login (`app/api/public/partner/route.ts:43`), every partner session (`ENABLED_SQL`, `lib/partners.ts:223,231,243`), the guest list, orders and pass (`app/api/public/partners/route.ts:24`, `lib/partners.ts:398`), and TV (`lib/partners.ts:219-222`).
  - Form fields (`lib/partners-core.ts:24-34`): name, category (10), descriptionEl/En, phone, email, address, website, menuUrl, hours, delivery, pickup, acceptsCash/Pos/Link, `commissionPercent` 0–50 (step 0.5 in the UI, `partners.tsx:91`), active, sortOrder 0–999. Logo is a separate action (`lib/partners.ts:72-79`).
  - Ordering in the guest list: hotel-guest offers first, then best discount, then sortOrder, then name (`partners-core.ts:108-110`; test `sortPartners`).
- **Verified evidence:** none. Unit test `sortPartners: hotel-guest offers first…` only.
- **Problems:**
  - No VAT number (ΑΦΜ), legal name, contract, contract dates, IBAN or billing email (prior audit RG-09).
  - `removePartner` soft-deletes (`lib/partners.ts:65-69`), which makes the partner's commission disappear from the report (see F14).
  - `show_on_tv` has no UI (only `schema:2140`; grep finds no writer).
- **Missing:** contract/legal fields; a commission model beyond a single % (F13); a per-partner "pilot" flag.
- **Fix / extend / reuse:** extend `partnerInput` and the `partners` table with legal/billing fields; keep the switch as is.
- **Effort:** S (1–2 d). **Running cost:** €0. **Owner/staff time:** about 30 min per business to set up.
- **Benefit:** clean basis for invoicing commissions.
- **Dependencies:** owner decision on the commission model (§5).
- **Priority:** P1.
- **Acceptance criteria:**
  1. With the switch off: partner login returns 403 `DISABLED`; an existing partner cookie returns 401; guest `GET /api/public/partners` returns `enabled:false`, `pass:null`; a guest order returns `NOT_FOUND`.
  2. Switching on restores all of these without re-creating logins.
  3. A partner saved without a VAT number cannot be activated (once the fields are added).

### F2 · Partner login, sessions, account security
- **Status:** PARTIAL.
- **What exists:**
  - Password hash (`hashPassword`/`verifyPassword`). The PMS generates a 12-character password shown once (`lib/partners.ts:102-111`) and can reset it (`:113-119`), which also kills sessions.
  - Disabling a user deletes its sessions (`:121-124`).
  - Opaque token, stored hashed, 60-day expiry (`:230-237`). Cookie: httpOnly, secure, sameSite=lax (`route.ts:46`).
  - Login rate limits: 10 per 15′ per IP and 8 per 15′ per email, then a 30′ block (`route.ts:42`, `lib/request-limit.ts:15-35`, DB-backed).
  - `assertTrustedOrigin` on POST (`route.ts:38`).
- **Verified evidence:** none (no test of `partnerLogin` or `partnerSession`).
- **Problems:**
  - Sessions last 60 days with no idle timeout and no rotation (`lib/partners.ts:233`).
  - A partner cannot change its own password; the PMS-generated password travels through hotel staff.
  - No 2FA and no list of active sessions or devices.
  - The cookie path is `/` on the booking domain.
- **Missing:** self-service password change; shorter idle expiry (e.g. 14 days sliding); "sign out all devices".
- **Fix:** extend `partner_sessions` with `last_seen_at`; add a `password` action.
- **Effort:** S (1.5 d). **Running cost:** €0. **Owner/staff time:** none.
- **Benefit:** lower risk of a former employee of a business keeping access.
- **Dependencies:** none.
- **Priority:** P1.
- **Acceptance criteria:**
  1. A session unused for longer than the idle limit returns 401.
  2. After a password change, other sessions return 401.
  3. Brute force: the 9th wrong password for one email within 15′ returns 429.
  4. A disabled user's live cookie returns 401 on the next request.

### F3 · Partner web app (what a partner can see and do; mobile)
- **Status:** PARTIAL.
- **What exists:**
  - Tabs for orders, guest card, offers and menu (`partner-app.tsx:89-95`).
  - 30-second polling plus web push (`:38-45`, `lib/partners.ts:338-357`).
  - QR scan via `BarcodeDetector` with a camera, falling back to typing 6 digits (`partner-app.tsx:149-167,176-179`).
  - Mobile layout: max-width 720 px and 15 px inputs (`partner.css:1-5`). PWA manifest `public/partner.webmanifest`.
- **Verified evidence:** none (08-C0-REPORT §4: mobile not checked).
- **Problems:**
  - Greek only (all strings hard-coded, e.g. `partner-app.tsx:13-16`).
  - `BarcodeDetector` is not available in iOS Safari, so iPhone staff must type the code. Treat this as UNKNOWN until tested on real devices.
  - The guest-card rate limit is shared per business: 40 checks per 10′, then a 10′ block (`lib/partners.ts:317-320`). Each use costs 2 checks (check + `recordRedemption` re-check, `:324`), so a bar is locked out after about 20 guests in 10 minutes, e.g. at happy hour.
- **Missing:** English UI; a monthly statement view for the partner (orders, uses, commission due).
- **Fix:**
  - Count only failed checks toward the limit, or raise it to about 200 per 10′ per business plus a per-user limit.
  - Add i18n using the existing `partners-texts.ts` pattern.
  - Add a partner "Statement" tab that reuses `commissionReport`.
- **Effort:** M (3–4 d). **Running cost:** €0. **Owner/staff time:** none.
- **Benefit:** usable at busy venues; fewer settlement disputes.
- **Dependencies:** F14.
- **Priority:** P1 (the rate-limit change is P0 before launch).
- **Acceptance criteria:**
  1. 60 valid checks by one business within 10′ all succeed.
  2. 30 consecutive wrong codes block that business user (not the others) for 10′.
  3. The flow works on an iPhone (typed code) and on Android (scan): manual test on pms-test, recorded in `docs/qa`.

### F4 · Partner isolation and guest-data minimisation
- **Status:** PARTIAL, with a DEFECTIVE data-minimisation point.
- **What exists (isolation is correct):** every partner query is scoped by `s.partnerId` from the server session:
  - `partnerHome` (`lib/partners.ts:253-262`), `listOffers` (`:126-129`), `listItemChanges` (`:157-164`), `listPartnerOrders` (`:203-206`);
  - `updatePartnerOrder` (`:289,294`), `withdrawOffer` (`:275`), `removeItem(s.ownerId, s.partnerId, …)` (`route.ts:60`);
  - `requestItemChange` checks that the item belongs to the partner (`:149`; test `…another business's item cannot be targeted`).

  A partner cannot read another partner's orders, offers, items or redemptions, or any hotel booking list.
- **Verified evidence:** none beyond the PGlite test above.
- **Problems:**
  - `ORDER_SQL` (`lib/partners.ts:201`) returns to the partner the guest's **full name**, the **booking reference** and the **room number** (`orderView :196-200`; shown at `partner-app.tsx:109`). The room is sent even for pick-up orders. The reference is never displayed but is in the JSON. Together with the guest's email, it is the "My booking" login (`lib/guest-self-service.ts:37-44`).
  - The push notification to the business carries the full guest name (`lib/partners.ts:414`).
  - The guest-card check returns first name and departure date only (good, `:314`), but the QR text contains the internal booking ID in clear (`guest-pass-core.ts:18`).
  - The `CODE_TAKEN` error reveals that another business uses a code (`:266`). This is minor: approved codes are shown to guests anyway.
- **Missing:** a privacy notice to guests that the business receives their name (and room, for delivery); a retention rule for `partner_orders`/`partner_redemptions`. Whether the current privacy notice covers this is UNKNOWN (legal).
- **Fix:**
  - Change the partner projection to: first name + last initial; room number only when `fulfilment='delivery'` and only while the order is open; drop `reference`.
  - Use a random per-pass reference instead of the booking ID in the QR, or accept the cleartext ID (low risk).
- **Effort:** S (1 d). **Running cost:** €0. **Owner/staff time:** none.
- **Benefit:** GDPR data minimisation; lower impact if a partner account is compromised.
- **Dependencies:** legal review of the privacy text (07-LEGAL-TAX-ISSUES).
- **Priority:** P0 before switching on.
- **Acceptance criteria:**
  1. The partner `GET /api/public/partner` JSON contains no `reference` and no guest surname.
  2. `room` is null for pick-up orders and for completed or declined orders.
  3. Business A's session cannot fetch, update or redeem against business B's order, offer or item ids (expect 400 `NOT_FOUND`).
  4. No partner endpoint returns email, phone or check-in date.

### F5 · Catalogue changes need hotel approval (C0.3)
- **Status:** PARTIAL.
- **What exists:**
  - `requestItemChange` writes a pending `partner_change_requests` row; a newer edit supersedes the pending one; a PMS notification is sent (`lib/partners.ts:147-155`).
  - `decideItemChange` applies the change exactly as requested or rejects it with a reason (`:167-178`).
  - Staff edits in the PMS go live at once (`:81-84`). Partner removal is immediate (`route.ts:60`).
- **Verified evidence:** none. Tests: `tests/partner-changes.test.ts` (5).
- **Problems:**
  - Hiding an item by unticking "Διαθέσιμο" goes through `item_save` and therefore waits for approval. Only "delete" is immediate, which is inconsistent with the C0.3 intent that hiding protects guests (`partner-app.tsx:265` vs `route.ts:59-60`).
  - A rejected item cannot be re-requested with a diff view; this is minor.
- **Fix:** treat `item_save` with `active=false` and otherwise unchanged fields as an immediate hide.
- **Effort:** S (0.5 d). **Running cost:** €0. **Owner/staff time:** about 2–5 min per change in season.
- **Benefit:** fewer approvals for trivial changes.
- **Dependencies:** none.
- **Priority:** P2.
- **Acceptance criteria:**
  1. A price change stays pending and guests still see the old price.
  2. Unticking "available" hides the item from guests immediately.
  3. A request targeting another business's item id returns `NOT_FOUND`.

### F6 · Offer and coupon model
- **Status:** PARTIAL.
- **What exists (`partners-core.ts:40-53`, schema `2036-2054,2112,2128-2131`):**
  - titles and bodies in Greek and English;
  - `discountPercent` 1–90 or null (a null value is an information-only offer);
  - optional `code` (3–30 characters, A-Z, 0-9 and dash; requires a %);
  - `startsOn`/`endsOn` dates; optional daily `timeFrom`/`timeTo`, which may cross midnight (`offerOpen :116-120`);
  - `guestsOnly` (default true);
  - `maxUses` per booking (1–50 or unlimited).

  Codes apply to app orders (`priceOrder :71-91`). `guestsOnly` offers apply at the business through the guest card (`checkGuestPass :312`).
- **Verified evidence:** none. Tests: `priceOrder applies…`, `wrong, expired, pending or out-of-hours codes fail`, `enforces uses per booking`, `canUse`, `offerOpen`, `offerInput`.
- **Problems:**
  - Only percentage discounts exist. Not supported: fixed amount off, final price, free extra, package/bundle, minimum spend, weekday rules, per-person uses, a total cap across all guests, and minimum stay.
  - A discount % on an info-only offer at the business is recorded but never applied to any amount: the business types the bill amount, so whether the discount was actually given is unverifiable.
  - Non-`guestsOnly` offers cannot be redeemed with the guest card (`:312` filters `guests_only=1`); they work only as app codes.
- **Missing:** offer types `fixed_off`, `final_price`, `free_item` (linked to a catalogue item), `min_spend`, `weekday mask`, `cap_total`.
- **Fix:** extend `offerInput` and `priceOrder` with a discriminated `kind`; reuse `offerOpen`/`canUse`.
- **Effort:** M (4–5 d). **Running cost:** €0. **Owner/staff time:** about 5 min per offer review.
- **Benefit:** offers partners actually use ("free sunbed", "welcome drink"), which raises guest-perceived value.
- **Dependencies:** owner decision on which types to allow.
- **Priority:** P2.
- **Acceptance criteria:**
  1. Each type prices correctly in unit tests.
  2. An expired, out-of-hours, pending, withdrawn or rejected offer is never applied (`CODE`).
  3. Minimum spend below the threshold fails.
  4. A free item applies only if that item is in the cart.
  5. A fixed amount never makes the total negative.

### F7 · Offer approval and immediate hiding
- **Status:** PARTIAL.
- **What exists:**
  - `proposeOffer` inserts a pending offer and notifies the PMS (`lib/partners.ts:265-272`).
  - `decideOffer` approves, or rejects with a reason; it can also reject an already approved offer (`:132-137`; UI `partners.tsx:148-149`).
  - Partner `withdrawOffer` takes effect at once (`:274-276`).
  - Guests see only `status='approved'` offers within their dates (`:378`).
- **Verified evidence:** none. 01-AUDIT cites "partners ×5" for the pure rules only; there is no DB test of `decideOffer`.
- **Problems:**
  - The hotel cannot edit an offer; it can only approve or reject.
  - `decideOffer` allows re-approving an already approved row, which silently overwrites `decided_by`.
  - The code-uniqueness check runs outside the transaction, so a race is possible; this is minor.
  - No audit of who withdrew.
- **Fix:** add a DB test; restrict approval to pending offers only.
- **Effort:** S (0.5 d). **Running cost:** €0. **Owner/staff time:** included in F6.
- **Benefit:** integrity of approvals.
- **Dependencies:** none.
- **Priority:** P2.
- **Acceptance criteria:**
  1. A pending offer is invisible to guests (`guestPartners`) and to the card check.
  2. After approval it is visible.
  3. After hotel rejection or partner withdrawal it disappears from both on the next request.
  4. Approving a rejected offer returns `NOT_FOUND`.

### F8 · Guest Privilege Pass: code generation and expiry
- **Status:** PARTIAL.
- **What exists:**
  - HMAC-SHA256 keyed with `guest-pass:${documentKey()}` over `bookingId:minute` (`guest-pass-core.ts:5-7`).
  - The 6 digits are `uint32 % 10^6` (`:10-13`). The QR is `CORALI-GP:<id>:<minute>:<72-bit sig>` (`:16-19`).
  - Both QR and code are accepted for the current and the previous minute, so the effective validity is 60–120 s (`:24-37`). Constant-time comparison (`:21`).
  - Shown in "My booking" with a countdown and auto-reload (`guest-partners.tsx:164-190`); the server issues it via `guestPass` (`lib/partners.ts:429-432`).
- **Verified evidence:** none. Tests: `guest pass: QR verifies for this and the previous minute only`, `6-digit code matches its booking, expires after two minutes` (`tests/partners.test.ts:100-119`).
- **Problems:**
  - Replay is possible within the window: a screenshot forwarded on WhatsApp works for up to 2 minutes. There is no device binding and no one-time nonce. This is acceptable for low-value discounts.
  - The pass secret is the shared `documentKey`; it is domain-separated, which is acceptable.
- **Missing:** nothing essential.
- **Reuse:** keep it as **the** guest card. Do not create a second card. Do **not** reuse the digital door-key credential QR (`app/card/[token]/page.tsx:20`, `card.credential`) for partners: that is a door credential.
- **Effort:** none required. **Running cost:** €0.
- **Priority:** keep as is.
- **Acceptance criteria:**
  1. A code is accepted at t and t+60 s and rejected at t+120 s.
  2. A forged QR (changed id or signature) is rejected.
  3. A QR made with another secret is rejected.
  4. A non-numeric or 5-digit code is rejected.

### F9 · Guest pass and partner orders tied to a real, active stay
- **Status:** PARTIAL, with DEFECTIVE edges.
- **What exists:**
  - Server-side eligibility at the business: `checkGuestPass` accepts only bookings with `status IN ('confirmed','checked_in') AND check_in<=today AND check_out>=today` (`lib/partners.ts:307`).
  - Cancellation, no-show and checked-out bookings are therefore rejected immediately, i.e. the pass is revoked server-side.
  - The guest API hides the pass and ordering for those statuses (`app/api/public/partners/route.ts:16,25`).
- **Verified evidence:** none (no DB test of `checkGuestPass`).
- **Problems:**
  - **D-B1:** `inStay` checks only the status, not the dates (`route.ts:16`). A guest with a confirmed booking months ahead sees a pass that every business will reject (confusing) and gets `canOrder:true`.
  - **D-B2:** `placePartnerOrder` checks `check_out >= today` but **not** `check_in <= today` (`lib/partners.ts:399`). A guest can place a delivery order to the hotel weeks before arrival, and it consumes a single-use offer.
  - On departure day the pass stays valid until midnight unless staff set `checked_out`. This may be desired; owner decision.
  - Anyone holding the guest's "My booking" link (token) gets a live pass. Token sharing is not prevented, but `maxUses` is per booking.
- **Fix:** one shared `inHouse(b, today)` predicate in `partners-core` used by the guest API, `placePartnerOrder` and `checkGuestPass`.
- **Effort:** S (0.5 d + PGlite tests). **Running cost:** €0. **Owner/staff time:** none.
- **Benefit:** no false "invalid card" moments; no pre-arrival orders.
- **Dependencies:** none.
- **Priority:** P0.
- **Acceptance criteria (PGlite):**
  1. Booking with check-in tomorrow: `pass:null`, `canOrder:false`, order → `NOT_IN_HOUSE`.
  2. Booking checked in today: the pass is valid.
  3. Booking set to `cancelled`: a pass generated 30 s earlier is rejected (`guest:null`).
  4. `checked_out`: rejected.
  5. A pass from a booking with `check_out` = yesterday is rejected.

### F10 · Guessing, brute force and collisions
- **Status:** PARTIAL.
- **What exists:**
  - Only an authenticated partner session can check codes.
  - Limit of 40 checks per 10′ per business, then a 10′ block (`lib/partners.ts:317-320`). Blocks are logged to the Security center (`request-limit.ts:31-32`).
  - The code is matched only against bookings in house today (`:307-309`).
- **Analysis:** each guess matches with probability ≈ 2·N/10⁶ (N in-house bookings × 2 time windows). With N = 20 and the maximum allowed rate (5,760 per day per business), a malicious partner account would hit about 0.23 random guests per day, learning a first name and a departure date. An outsider cannot guess without a partner login. Collisions: two in-house bookings share a code in a given minute with probability ≈ N²/10⁶ (about 0.04% at N = 20), and then the first match wins (misattribution).
- **Verified evidence:** none.
- **Problems:**
  - The limit is per business, not per user. It counts successes too, so it locks out busy venues (F3).
  - No alert to the hotel on repeated failures.
  - The QR path is a 72-bit signature, so it cannot be brute-forced; the 6-digit path is the weak one.
- **Fix:**
  - Count failures only (for example 15 failures per 10′ per user).
  - Alert the PMS on a block.
  - On a code collision return "ask the guest to show the QR" instead of the first match.
- **Effort:** S (1 d). **Running cost:** €0.
- **Priority:** P1.
- **Acceptance criteria:**
  1. The 16th wrong code by one user within 10′ returns 429 and creates a PMS notification.
  2. Valid checks are never blocked by the failure counter.
  3. Two bookings with the same code in the same minute make the check return `AMBIGUOUS`.

### F11 · Redemption recording and double-use protection
- **Status:** DEFECTIVE.
- **What exists:**
  - `recordRedemption` re-checks the pass, checks the offer belongs to this partner and is still `available` (`canUse` against `usesByBooking`), and inserts a `partner_redemptions` row. Commission = amount × the partner's **current** % (`lib/partners.ts:323-331`).
  - Uses are counted across app orders (not declined or cancelled) and redemptions (`:360-367`).
- **Verified evidence:** none (only the `canUse` unit test).
- **Problems:**
  - **D-B3:** the check and the insert run outside any transaction or lock, and there is no unique constraint (`schema:2115-2126`). Two simultaneous submits, or two staff phones, can both pass `canUse` and record a single-use offer twice. The same race exists in `placePartnerOrder` (`:406-411`), where a guest sending parallel requests with a `maxUses=1` code gets two discounted orders.
  - **D-B4:** redemptions can never be voided or corrected, by the partner or by the hotel. There is no status column and no PMS action (`app/api/pms/partners/route.ts:10-21`).
  - The amount is optional; without it the commission is 0 (`:329-330`), which gives the partner an incentive to omit it.
  - Uses are counted per booking, not per person.
  - No record of the discount actually given.
- **Fix:**
  - Use `withTransaction` with `SELECT … FOR UPDATE` on the booking row (or `pg_advisory_xact_lock(booking_id, offer_id)`) and re-count inside it.
  - Add `status` (`recorded` / `voided`), `voided_by`, `void_reason` and `discount_cents`.
  - Add a PMS void action, audited.
- **Effort:** S (2 d with tests). **Running cost:** €0. **Owner/staff time:** occasional void, about 2 min each.
- **Benefit:** trustworthy usage counts and commissions.
- **Dependencies:** F13 decision on whether the amount is mandatory.
- **Priority:** P0.
- **Acceptance criteria (PGlite, concurrent):**
  1. Two parallel `redeem` calls for a `maxUses=1` offer: exactly one succeeds and the other returns `USED`.
  2. Two parallel guest orders with the same single-use code: one succeeds, the other returns `USED`.
  3. A voided redemption frees one use and drops out of commission.
  4. A partner cannot void (only the PMS can).
  5. A redemption against another partner's offer returns `OFFER`.

### F12 · Partner orders lifecycle (guest → business)
- **Status:** PARTIAL.
- **What exists:**
  - Orders are priced server-side from the approved catalogue (`priceOrder`, `lib/partners.ts:396-416`).
  - Steps: placed → accepted/declined; accepted → ready/completed/cancelled; ready → completed/cancelled (`partners-core.ts:97-102`; test `nextStatuses`).
  - The guest can cancel only while `placed` (`:422-426`). Payment link must be https. `paid` flag. Guests are told by push (`:297-300`).
  - Guest rate limit: 20 order/cancel actions per hour per booking (`route.ts:34`).
- **Verified evidence:** none.
- **Problems:**
  - Every status, including `completed` and `paid`, is set **only by the partner**. The hotel has no override, no dispute path and no confirmation from the guest.
  - A `completed` order may never have been paid (commission does not require `paid`).
  - The order total is the catalogue total; extras added at the counter are invisible.
  - No timeout: `placed` orders stay open forever.
  - D-B2 (pre-arrival orders, see F9).
- **Missing:** distinct event types (see F16); PMS correction with audit; guest "received?" confirmation; auto-expiry of unanswered orders.
- **Fix:** add PMS actions `order_adjust` and `order_void` (audited); auto-cancel `placed` orders after X hours; optional guest confirmation.
- **Effort:** M (3 d). **Running cost:** €0. **Owner/staff time:** disputes only.
- **Benefit:** commission integrity.
- **Dependencies:** F14.
- **Priority:** P1.
- **Acceptance criteria:**
  1. A partner cannot move `completed` → `cancelled` (`STEP`).
  2. The guest cannot cancel after `accepted` (`TOO_LATE`).
  3. A PMS void of a completed order removes its commission and leaves an audit row.
  4. A `placed` order older than X hours auto-cancels and the guest is notified.
  5. A tampered client price is ignored (the server re-prices).

### F13 · Commission calculation
- **Status:** PARTIAL.
- **What exists:**
  - A single % per partner, 0–50 (`partners-core.ts:32`).
  - The order commission is `round(total_after_discount × % / 100)`, snapshotted on the order (`partners-core.ts:89-90`, `lib/partners.ts:410-411`).
  - Redemption commission = `amount × current partner %` (`:330`).
  - Only `completed` orders count (`partners-core.ts:105`).
- **Verified evidence:** none (`priceOrder` tests check `commissionCents` on unit inputs only).
- **Problems:**
  - No fixed fee per order or per use, no tiered or category rates, no minimum or cap, no exclusions (e.g. tobacco, deposits, fuel for car rentals).
  - The base is undefined: gross including VAT or net. The amount is whatever the partner typed.
  - No commission on non-app sales unless the partner records a use.
  - Redemptions do not snapshot the % applied.
  - "Estimated" (placed/accepted), "confirmed" (completed) and "collected" (paid by the partner to the hotel) are not distinguished.
- **Missing:** a commission-rule table (model, rate, fixed, base, exclusions, validity dates); `commission_status` (estimated / confirmed / invoiced / collected / written off).
- **Fix:** new `partner_commission_rules` table plus a pure `commissionFor(rule, amount, kind)` in `partners-core`; snapshot the rule id on each order or redemption.
- **Effort:** M (4 d). **Running cost:** €0. **Owner/staff time:** set once per partner.
- **Benefit:** supports whichever model A–E the owner picks.
- **Dependencies:** owner and accountant (§5).
- **Priority:** P1 (P0 if any commission will be invoiced in 2027).
- **Acceptance criteria:**
  1. A percentage rule of 10% on €45.00 gives €4.50.
  2. A fixed €2 per redemption with no amount gives €2.
  3. An excluded category gives €0.
  4. A rule change on 1 July does not alter June rows.
  5. A cancelled or voided transaction gives €0.
  6. Rounding is half-up to the cent and the sum of lines equals the report total.

### F14 · Commission report
- **Status:** DEFECTIVE.
- **What exists:** `commissionReport(month)` sums `completed` orders and all redemptions per partner (`lib/partners.ts:181-193`); shown in the PMS (`partners.tsx:177-186`).
- **Verified evidence:** none (no test, as 01-AUDIT RG-09 notes).
- **Problems:**
  - **D-B5:** month boundaries are UTC (`Date.parse(\`${month}-01T00:00:00Z\`)`, `:182`). Athens is UTC+2/+3, so events between 00:00 and 02:59 local time on the 1st fall into the previous month.
  - **D-B6:** orders are grouped by `created_at` (`:185`) rather than completion time (`updated_at` when `status='completed'`). An order placed on 31 July and completed on 1 August counts in July.
  - **D-B7:** the partner list excludes `deleted_at IS NOT NULL` (`:188`). Removing a business **erases its owed commission** from the report.
  - The `percent` column shows today's %, not the % applied.
  - No export, no statement per partner, no "unpaid" column.
- **Fix:** Athens-local month window (reuse `hotelToday` / tz helpers); a `completed_at` column; include deleted partners that have rows; CSV export; PGlite tests.
- **Effort:** S (2 d). **Running cost:** €0. **Owner/staff time:** about 1 h per month to reconcile.
- **Benefit:** correct invoices.
- **Dependencies:** F13.
- **Priority:** P0 before any invoicing.
- **Acceptance criteria:**
  1. An order completed at 01:30 Athens time on 1 Aug is reported in August.
  2. An order created on 31 Jul and completed on 1 Aug is reported in August.
  3. After removing a partner, its August commission is still listed.
  4. Totals equal the sum of the rows.
  5. Voided or cancelled rows are excluded.

### F15 · Settlement, invoicing, collection, VAT
- **Status:** MISSING.
- **What exists:** nothing beyond the report. Guests pay the partner directly (`lib/partners.ts:1-3`, `placePartnerOrder` takes cash, POS or a partner's own link only), so the hotel never holds third-party money. That is good and should stay so.
- **Missing:**
  - settlement periods (monthly, closed and locked);
  - a statement sent to the partner;
  - partner acknowledgement;
  - invoice number and date (myDATA: not touched, flag only);
  - `collected_at` and dunning.
- **Fix:** `partner_settlements(period, partner_id, totals, status draft/sent/acknowledged/invoiced/collected, invoice_ref)` locking the underlying rows. Reuse the existing email sending.
- **Effort:** M (5–6 d). **Running cost:** €0. **Owner/staff time:** about 1–2 h per month.
- **Benefit:** the commission is actually collected.
- **Dependencies:** F13, F14, accountant.
- **Priority:** P1.
- **Acceptance criteria:**
  1. A closed period cannot change: a late void creates an adjustment in the next period.
  2. The statement total equals the report.
  3. Collected and uncollected amounts are visible.
  4. No hotel folio or Stripe path ever receives a partner order payment.

### F16 · Event funnel: view → interest → redemption/order → completed → cancelled/refunded
- **Status:** MISSING (PARTIAL data only).
- **What exists:** orders (placed, accepted, ready, completed, declined, cancelled) and redemptions are rows.
- **Not recorded:**
  - partner list or offer **views** (impressions);
  - "interest" (clicks on phone, website or menu; guest-card opens);
  - guest-card checks that did not lead to a use;
  - booking requests for services (car rental, boat) as distinct from food orders;
  - refunds;
  - a "confirmed transaction" distinct from the partner's own "completed".

  A QR scan is **not** treated as proof of a sale. Only `amount_cents`, typed by the partner, carries value (`:323-331`). That is correct: "interest is not a sale".
- **Fix:** a small `commercial_events(channel, kind, entity, booking_id, ts)` table written server-side on guest API reads, card opens and checks. Aggregate only; no personal data in analytics.
- **Effort:** M (3 d). **Running cost:** €0 (small table).
- **Benefit:** shows which partners and offers matter.
- **Dependencies:** a shared measurement layer (other gap tracks).
- **Priority:** P2.
- **Acceptance criteria:**
  1. Opening the partners section logs one view per booking per day.
  2. A guest-card check logs `check` and does not count as a redemption.
  3. Reports separate views, checks, uses, orders, completed orders and cancellations.
  4. Cancelled rows never count as revenue.

### F17 · Corali Guests app ("My booking") as a commercial channel
- **Status:** PARTIAL.
- **What exists:**
  - The PWA `manage-booking?app=1` (`public/guest.webmanifest:5`) composes these sections (`app/manage-booking/manage-booking.tsx:47-60`):
    - hotel news and announcements (`GuestPortal part="news"`);
    - room; guest app;
    - hotel services and departments (`GuestPortal part="services"`);
    - **partners plus guest card** (`GuestPartners`);
    - nearby;
    - upsell orders (`GuestOrders`: extras, late checkout, upgrade).
  - Department promotions: `guest_announcements` with kinds `info` / `offer` / `happy_hour`, period `starts_at`/`ends_at`, audience and target bookings, linked item and promo price (`schema:1721,2578-2582`; `guest-portal-core.ts:10,64`).
  - Measured as orders and revenue per announcement (`lib/guest-portal.ts:298-299`).
- **Verified evidence:** none (`tests/guest-portal.test.ts` covers visibility and slots only).
- **Problems:**
  - Partner offers and hotel promotions are two separate systems, with different approval, period and measurement.
  - No impression counts. No channel selection (Guests vs TV).
  - `pos_sales.announcement_id` is never written (01-AUDIT RG-07).
  - Department charges post to the folio before the department confirms (01-AUDIT, `guest-portal.ts:191`).
- **Fix / reuse:** make `guest_announcements` the shared promotion object (see F18) rather than building a new one.
- **Effort:** see F18. **Priority:** P2.

### F18 · Shared "promotion manager" (period / eligibility / order / channel / measurement)
- **Status:** MISSING.
- **What exists:** pieces only.
  - `guest_announcements` has a period, targeting and a promo price, plus revenue per announcement.
  - `partner_offers` has dates, hours, guestsOnly and maxUses, with approval.
  - `extras` are shown on TV when `settings.showExtras` is set (`lib/tv.ts:136,147`).
  - The TV assistant reads announcements as "news" (`tv-assistant.ts:135`).
- **Missing:**
  - one list of promotions across hotel departments, extras, upsells and partner offers;
  - fields `channel[]` (guests / tv / email), `priority`, `eligibility` (in-house, pre-arrival, segment);
  - impressions → requests → completed → revenue, cost and net.
- **Fix:** extend `guest_announcements` with `source` (department / partner_offer / extra / upsell), `source_id`, `channels`, `priority`. Partner offers become announcements once approved. Measurement comes from F16.
- **Effort:** L (8–10 d). **Running cost:** €0. **Owner/staff time:** about 15 min per week to curate.
- **Benefit:** one place to steer what guests see; comparable results.
- **Dependencies:** F16; TV changes need separate certification approval.
- **Priority:** P2.
- **Acceptance criteria:**
  1. A promotion with channel = guests only never reaches TV payloads or the TV assistant context.
  2. An expired or withdrawn partner offer disappears from every channel within one request.
  3. Each promotion shows impressions, requests, completed sales, cancellations and revenue for the period.

### F19 · Corali TV as a channel (assessment only)
- **Status:** PARTIAL.
- **What exists:**
  - `tvPartners` requires `enabled` AND `show_on_tv` (`lib/partners.ts:219-222`).
  - The TV assistant uses it (`tv-assistant.ts:140`; test `partner-changes.test.ts:84-95`). The assistant prompt includes partner names, delivery, hours and guest-offer titles (`tv-nearby-core.ts:207-212`).
  - The TV home shows hotel extras when `showExtras` is set (`lib/tv.ts:136,147`).
  - **TV QR codes carry no private credential.** The "My booking" QR is the bare `BOOKING_ORIGIN/manage-booking?lang=` URL with no token (`lib/tv.ts:139,154`). Wi-Fi, WhatsApp and guide QRs are generic (`:146,155-156`).
- **Not present:** a TV partners tab (no reference in `app/tv`, `app/tvapp`); a UI for `show_on_tv`; TV measurement.
- **Verified evidence:** none in a real environment.
- **Problems:** `show_on_tv` can only be changed by SQL. The TV is certified, so any TV-app change (a partners tab, showing the guest card) needs **separate approval** and is not proposed here.
- **Fix:** add a PMS toggle for `show_on_tv`. This is a server/PMS change only; the TV app is not touched.
- **Effort:** S (0.5 d). **Priority:** P2.
- **Acceptance criteria:**
  1. The TV payload and the TV assistant context contain no guest-pass QR, code, manage token or door credential.
  2. With `show_on_tv=0` the assistant context has no partners.
  3. The toggle is audited.

### F20 · Room upgrade
- **Status:** PARTIAL.
- **What exists:**
  - Offered only **before arrival** (`status='confirmed' && today<checkIn`, `guest-orders-core.ts:21-24`).
  - Live availability of other categories via `publicAvailability` for the same dates, excluding the booking's own room (`guest-orders.ts:52-61`).
  - The price difference is the current public price of the same rate plan, new category minus old (`:55-58`); at most 2 offers.
  - Reception confirms. Confirmation locks rooms (`pg_advisory_xact_lock`), re-checks a free room (including pending Stripe holds), moves the booking, queues channel sync and charges the folio as `accommodation` (`:127-146`).
- **Verified evidence:** none. No test of `confirmOrder` (01-AUDIT).
- **Problems:**
  - No in-stay upgrade.
  - The price is the public difference, not an owner-approved upgrade price (e.g. a fixed €20 per night, or a discounted share). Staff cannot change the amount at confirmation (`:143`).
  - For OTA bookings, `rate_policy` may not match a public plan, so `plans[0]` is used.
  - No check of the housekeeping impact of the room move.
- **Fix:** add an `upgrade_rules` setting (per category pair: fixed per night or % of difference, minimum lead time, in-stay allowed); let staff adjust the amount within limits.
- **Effort:** M (3–4 d). **Running cost:** €0. **Owner/staff time:** about 1 min per confirmation.
- **Benefit:** typically the highest-margin upsell in a small hotel (an empty better room).
- **Dependencies:** owner pricing decision.
- **Priority:** P1.
- **Acceptance criteria:**
  1. No upgrade is offered when the higher category is sold out for any night.
  2. Confirming when the last room was taken meanwhile returns `NO_ROOM` and nothing is charged.
  3. The approved price comes from the rule, not from the client.
  4. An in-stay upgrade (if enabled) prices only the remaining nights.
  5. A cancelled booking returns `BOOKING_CLOSED`.

### F21 · Late checkout (owner policy: 11:00; until 18:00 = 50% of the nightly rate; after 18:00 = 100%; only with no impact on the next arrival or housekeeping)
- **Status:** DEFECTIVE.
- **What exists:**
  - 50% of the **average** night up to 18:00 (`guest-orders-core.ts:9-18`; test `late check-out is half an average night`).
  - Offered only when no other booking arrives in the same room on the departure day (`guest-orders.ts:47-51`).
  - Accommodation comes from `booking_nightly_rates`, falling back to `total_cents` (`:20-23`).
- **Verified evidence:** none.
- **Problems:**
  - **D-15 is still open:** `confirmOrder` does not re-check the next arrival at confirmation (`guest-orders.ts:120-146`).
  - The check ignores unassigned (OTA) arrivals that may later be put into that room.
  - There is no 100% tier after 18:00.
  - "Average night" vs "nightly rate" (last night?) needs an owner decision.
  - Housekeeping is not informed (no reference in `app/hk` or `app/staff`).
  - No time choice and no ceiling for the request time (it can be requested any time before departure).
- **Fix:**
  - Re-check inside the confirmation transaction: same room, plus same-category unassigned arrivals versus free rooms.
  - Add a tier selection (≤18:00 = 50%, >18:00 = 100%).
  - Push a housekeeping task when confirmed.
- **Effort:** M (3 d). **Running cost:** €0. **Owner/staff time:** about 1 min per confirmation.
- **Benefit:** direct revenue with near-zero cost.
- **Dependencies:** owner decision on the price base.
- **Priority:** P0 (D-15).
- **Acceptance criteria:**
  1. An arrival assigned to the room after the request makes the confirmation fail with `NOT_AVAILABLE` and nothing is charged.
  2. Until 18:00: 50% of the chosen base. After 18:00: 100%.
  3. The housekeeping board shows the new departure time.
  4. A cancelled booking cannot be confirmed.
  5. A duplicate pending request returns `ALREADY_REQUESTED`.

### F22 · Early check-in
- **Status:** MISSING.
- **What exists:** nothing. `orderKinds` = extra, late_checkout, upgrade (`guest-orders-core.ts:4`); only the AI guard mentions it (`guest-message-ai.ts:41`).
- **Fix:** a new kind `early_checkin` that mirrors late checkout. Check that the room's previous-night booking and its turnover/housekeeping status are clear.
- **Effort:** S (2 d). **Running cost:** €0. **Owner/staff time:** about 1 min per confirmation.
- **Priority:** P2.
- **Acceptance criteria:**
  1. Not offered if the room is occupied the previous night.
  2. The confirmation re-checks.
  3. The price comes from the owner rule.

### F23 · Stay extension
- **Status:** MISSING in-stay; PARTIAL before arrival.
- **What exists:** guests can change dates (including extending) only while free cancellation applies and the status is `confirmed` (`lib/guest-changes.ts:17-31`). That includes a server price quote and availability.
- **Missing:** an extension during the stay (checked in), checked against the room being free after departure, at an approved price.
- **Fix:** reuse the change-quote path for `checked_in` bookings, limited to extending `check_out` on the same room, priced from current rates with an optional owner discount.
- **Effort:** M (3 d). **Running cost:** €0.
- **Priority:** P2.
- **Acceptance criteria:**
  1. Not offered if the same room is booked on the next night.
  2. Shortening is impossible through this path.
  3. The price is computed on the server.
  4. Folio and channel availability are updated.

### F24 · Other extras, department services / POS and offers
- **Status:** PARTIAL (see 01-AUDIT RG-07).
- **What exists:**
  - Extras with server pricing (`guest-orders.ts:36-46`) and "recommended" from CRM history (`upsell-db.ts`, `upsell.ts`).
  - Department orders and appointments with promo-priced announcements (`guest-portal.ts:159-200`).
- **Problems:** no stock or capacity for extras; no cost per item, so no net contribution; `ai_upsell_logs` is never written (`schema:772`, no writer).
- **Priority:** P2.

### F25 · Upsell measurement
- **Status:** MISSING (PARTIAL raw data).
- **What exists:** `guest_orders` rows (pending, confirmed, declined) and revenue per announcement (`guest-portal.ts:298-299`).
- **Missing:**
  - eligible guests (bookings where `guestOffers` returned an offer);
  - impressions, requests, acceptances, completed sales, cancellations and refunds;
  - revenue, direct cost and net contribution.

  The PMS guest-orders list covers 30 days only (`guest-orders.ts:105-112`).
- **Fix:** use F16 events plus a `cost_cents` column on `extras` and department items; a monthly upsell report.
- **Effort:** M (4 d).
- **Priority:** P1 (it decides which upsells are worth staff time).
- **Acceptance criteria:**
  1. The report shows, per upsell type and month: eligible, shown, requested, confirmed, declined, cancelled, revenue, cost and net.
  2. A request that is never confirmed contributes €0 revenue.

### F26 · Production state of the partner feature
- **Status:** UNKNOWN.
- **What is needed:** run `scripts/run-commercial-analysis.mjs` (C0.7) against a protected copy. It reads `partner_settings.enabled` and `show_on_tv` (`commercial-analysis-core.mjs:30`). Also count the rows in `partners`, `partner_users` and `partner_sessions`; any live partner sessions should be revoked if the feature was never used.

---

## 4. Security findings (ranked)

| # | Severity | Finding | Evidence | Fix |
|---|---|---|---|---|
| S1 | **Medium** | Guest data over-shared with partners: full name, booking reference (half of the "My booking" login) and room number, even for pick-up orders; full name in push notifications | `lib/partners.ts:196-201,414`; `partner-app.tsx:109`; `guest-self-service.ts:37-44` | F4 projection; privacy notice |
| S2 | **Medium** | Race: single-use offers can be redeemed or ordered twice (check-then-insert, no lock, no unique constraint) | `lib/partners.ts:323-331,406-411`; `schema:2115-2126` | F11 transaction and lock |
| S3 | **Medium** | Commission integrity: the partner alone sets `completed`, `paid` and the bill amount (optional); the hotel cannot void or adjust | `lib/partners.ts:288-301,329-330`; PMS actions `app/api/pms/partners/route.ts:10-21` | F11, F12, F13 |
| S4 | **Medium** | Commission report omits removed partners and uses UTC month and creation date, so money owed is under-reported or misdated | `lib/partners.ts:181-193` | F14 |
| S5 | **Low-Medium** | Pre-arrival eligibility: pass shown and orders allowed for future bookings | `app/api/public/partners/route.ts:16,25`; `lib/partners.ts:399` | F9 |
| S6 | **Low-Medium** | Partner accounts: 60-day sessions with no idle timeout, no self password change, no 2FA, password relayed by hotel staff | `lib/partners.ts:102-124,233` | F2 |
| S7 | **Low** | 6-digit guessing by a logged-in partner: about 2N/10⁶ per try, up to about 0.2 random guests per day identified (first name + departure date) at the rate limit; collisions misattribute | `guest-pass-core.ts:10-13,33-37`; `lib/partners.ts:305-320` | F10 |
| S8 | **Low** | Replay of the pass within 60–120 s (screenshot forwarding); "My booking" token sharing gives others a live pass | `guest-pass-core.ts:24-37` | Accept; first name shown; per-booking `maxUses` |
| S9 | **Low** (availability) | Rate limit per business counts successes too, so a busy venue is locked out about 20 guests into 10′ | `lib/partners.ts:317-320,324` | F3/F10 |
| S10 | **Low** | Internal booking ID in cleartext in the QR | `guest-pass-core.ts:18` | Optional opaque id |
| S11 | **Low** | Public `guest-orders` POST has no rate limit (pending-duplicate check only); every call recomputes `publicAvailability` | `app/api/public/guest-orders/route.ts:32-46` | Add `allowAttempt` per booking |
| S12 | **Info / good** | TV QR codes carry no token or credential; the door-key credential QR (`app/card/[token]`) is separate and must never be used as the privilege pass | `lib/tv.ts:139,154`; `app/card/[token]/page.tsx:20` | Keep; add a negative test |
| S13 | **Info** | `show_on_tv` can only be set via SQL | `schema:2140` | F19 |

---

## 5. Owner decisions needed

1. **Switch on partners in 2027 at all?** If yes, start with 1–2 friendly businesses on pms-test, then production, after the P0 items: F4, F9, F11, F14, F21, plus the F3 rate limit.
2. **Commission model** (one per partner; may differ by category):
   - **A.** % of the completed, guest-paid order value. Current model; percent only.
   - **B.** Fixed fee per verified guest use or order (e.g. €1–2). Simple and does not depend on the partner's typed amount.
   - **C.** % with a minimum and maximum per transaction.
   - **D.** Tiered or category rates (e.g. car rental 10%, restaurant 5%, exclusions such as fuel and deposits).
   - **E.** No commission: a flat seasonal listing fee, or pure guest-benefit (value for guests, no revenue).

   Also decide:
   - the **base**: gross including VAT, or net;
   - whether the **amount is mandatory** on each use;
   - the **settlement period**: monthly is proposed;
   - **who confirms completion**: the partner only; partner plus guest; or the hotel's right to void.
3. **Tax and accounting → accountant (flag, not decided here).** Commission income requires the hotel to issue invoices (VAT rate, myDATA classification); the code does not touch myDATA. **Keep "guest pays the business directly".** Collecting partner money through the hotel folio or Stripe would make the hotel an intermediary or agent for third-party sales (VAT, invoicing and possibly licensing implications). Do not enable that without the accountant's written opinion. See `07-LEGAL-TAX-ISSUES.md`.
4. **Privacy:** what the business may see (proposed: first name + last initial; room only for delivery, while the order is open). Update the guest privacy notice. Retention period for partner orders and uses (e.g. 2 seasons, or as the accountant requires).
5. **Guest card rules:**
   - valid on departure day until midnight, or only until the actual checkout;
   - uses per **booking** or per **person** (companions share one phone);
   - whether non-`guestsOnly` offers may be used in person.
6. **Offer types to allow:** fixed amount off, final price, free item, minimum spend, bundles. Maximum discount the hotel will approve.
7. **Late checkout price base:** the 50% / 100% tiers are based on the **last night's rate** or the **average night**. Latest request time. Rule for unassigned OTA arrivals and housekeeping capacity.
8. **Upgrade price:** public price difference (current behaviour), or a fixed owner-approved price per category pair or per night; whether upgrades are allowed **during** the stay.
9. **Early check-in and stay extension:** offer them or not; prices.
10. **TV:** showing partners on TV (`show_on_tv`, and any future TV tab) needs **separate TV certification approval**; only the assistant context is affected today.
11. **One guest card:** confirm that the "My booking" guest pass is the only privilege card. The digital door key stays a separate, private credential that is never shown to businesses.

---

## 6. Suggested order (summary)

- **P0 before switching partners on:**
  - F9: in-house predicate, no pre-arrival orders or pass. S, 0.5 d.
  - F11: redemption lock plus void. S, 2 d.
  - F14: report fixes plus tests. S, 2 d.
  - F4: data minimisation. S, 1 d.
  - F3: rate limit. Part of S.
  - F21 / D-15: late checkout re-check plus tiers plus housekeeping. M, 3 d.
  - P0 total: about 9–10 dev days. Running cost €0.
- **P1:**
  - F2: account security. 1.5 d.
  - F10: brute-force alerts. 1 d.
  - F12: hotel override and auto-expiry. 3 d.
  - F13: commission rules. 4 d.
  - F15: settlement. 5–6 d.
  - F20: upgrade rules. 3–4 d.
  - F25: upsell measurement. 4 d.
  - F1: legal fields. 1–2 d.
  - P1 total: about 23–26 d.
- **P2:**
  - F5: 0.5 d. F6: 4–5 d. F7: 0.5 d.
  - F16: 3 d. F18: 8–10 d. F19: 0.5 d.
  - F22: 2 d. F23: 3 d. F24: data hygiene.

**Owner/staff time once live:** about 10–20 min per day in season for approvals and order exceptions, plus 1–2 h per month for settlement.
