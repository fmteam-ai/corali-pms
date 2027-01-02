# Hotel Corali: Phase A readiness report (PMS and Online Booking Engine)

**Date:** 26/12/2026
**Scope:** Phase A as defined by the owner's directive of 26/12/2026 (PMS core, online booking engine, Stripe, inventory safety, pricing, guest messages, financial basics, security/recovery, final certification).

**Evidence rule:** PASS needs evidence: a production or test-environment record, or a package gate log. NOT RUN is never counted as PASS. A scenario that depends on Channex is listed as DEFERRED, with the reason. None is dropped.

---

## 0. Summary

| Function | Recommendation |
|---|---|
| **Online booking engine taking real payments** (booking.hotelcorali.gr, Stripe live) | ⛔ **NO-GO**: P0-1, P0-2 and P0-3 below |
| **PMS for daily operation in parallel with Reseliva** (reception, room plan, arrivals and departures, housekeeping, messages) | 🟡 **CONDITIONAL GO**, after the Phase A test session (§3) and the owner actions in §6 |
| **Reseliva** (website booking engine and channel manager) | ✅ **Stays the only live sales path** until P0-1 is resolved. No change. |

**The main finding:** the PMS has no connection to Reseliva in either direction. Its booking engine is therefore a **second, independent stock of rooms**. Production is currently configured to accept bookings (`PUBLIC_BOOKING_MODE=open`). Today this causes no real bookings only because Stripe is in test mode: a real card cannot complete a payment. Stripe must **not** be switched to live keys while this holds.

---

## 1. Production version and health

| Item | Value | Evidence |
|---|---|---|
| Version | **v207.7**: package SHA-256 `1557f02b15bab166ec2d16917268923f5b690fdd4bb0688143b4c0050b9599c8`, commit `3cb0684c` | `docs/V207-7-PROD-UPDATE.md` |
| Installed | 26/12/2026 14:43 UTC. **ALL OK, 9/9 post-install checks**: pms and booking healthy, all page files present, new endpoints answer correctly, no app process running as root | log `/root/corali-v207-7-prod-update-20261226T144301Z.log` on the server |
| Package gates | Unit/integration **1807 pass, 0 fail**. 1 skipped: the Android interop test, which passed in a separate run with the Android jar. Release QA **24/24 PASS** on a fresh PostgreSQL. Upgrade rehearsal **37/37**. Server chunks **1434/1434**. verify-package OK. e2e **13/13**. TypeScript 0 errors. ESLint 0 errors. | `docs/qa/QA-REPORT-v207.md`, package build log |
| Release acceptance label | ⛔ **NOT ACCEPTED**. The 4 Stripe sandbox checks of the release QA were **NOT RUN**: no Stripe test key in the build environment. The label is correct and must not be overridden. | `docs/qa/QA-REPORT-v207.md` §provider checks |
| Rollback target | v207.6, using the «Rollback command» line in the 26/12 log | installer journal |

---

## 2. P0 defects open for Phase A

| ID | Defect | Impact | Resolution | Owner of next step |
|---|---|---|---|---|
| **P0-1** | **No shared stock with Reseliva.** The PMS neither receives Reseliva/OTA bookings nor sends availability to Reseliva. Code check: Reseliva appears only in the booking-gate comments, and channel sync exists only for Channex, which is inactive. Production runs `PUBLIC_BOOKING_MODE=open`, so the D-21 gate is bypassed. **T27 = FAIL (configuration) in production.** | With Stripe live, the same room can be sold twice (Reseliva + PMS). Even with Stripe in test mode, anyone with a public test card can create a fake booking that blocks a room in the PMS. | **Now:** set `PUBLIC_BOOKING_MODE=closed`. Open it only for supervised test windows while Stripe is in test mode. **For go-live of the PMS engine**, one of: **(a)** a dedicated online allotment (rooms sold only by the PMS engine and closed in Reseliva; needs a small, gated code change plus Reseliva configuration by the owner); **(b)** the Reseliva → Channex migration, separately approved and certified; **(c)** keep Reseliva as the only booking engine and run the PMS for operations only. | Owner decision (§6, items 1 and 7) |
| **P0-2** | **Reseliva bookings do not reach the PMS.** Arrivals, departures, the room plan and occupancy in the PMS show only bookings entered there. | The PMS calendar is incomplete unless reception enters every Reseliva booking. Reports and messages miss those guests. | For parallel operation: a written reception procedure (enter every Reseliva/OTA booking in the PMS on receipt), plus a daily check that the PMS and Reseliva arrival lists match. A permanent fix needs (a) or (b) from P0-1. | Owner (procedure) |
| **P0-3** | **Stripe certification incomplete.** Only T1 has been proven on production. Not run: T5, T6 (`paid_no_room` + one refund), T7 (duplicate webhook), refund/reconciliation, and the 4 automated sandbox checks. | Payment edge cases are unproven: late webhook, duplicate event, refund. | The Phase A test session (§3) plus the automated sandbox checks. These need a Stripe **test** secret key entered through the secure form, never in chat. Since 26/12 the runner verifies `livemode=false` before creating anything. | Owner + Dev |
| **P0-4** | **Daily database backup not verified on production.** The code exists (`run-db-backup.mjs`, encrypted, 14 copies, monitored by Sentinel), but its cron on the production server has not been confirmed. | Recovery after an incident depends on it. | Owner opens Κέντρο αξιοπιστίας → «Αντίγραφα ασφαλείας». PASS = a backup in the last 24 h and a restore rehearsal recorded. | Owner |
| **P0-5** | **Functions enabled in production but not certified:** social automations, campaigns/marketing messages, AI auto-pricing (if enabled), the guest chat assistant, the rate widget (if placed on the site). | The directive allows no uncertified critical function at go-live. | Each one is either certified (T10/T11, T14, T15–T17, T25, T28) or switched off for go-live. | Owner decision (§6, item 6) |

None of the P0 items is a code defect found by tests. All tests pass. P0-1 and P0-2 are architecture and configuration gaps. P0-3 and P0-4 are missing evidence. P0-5 is a scope decision.

---

## 3. Certification: T1–T28 and M2b against the current architecture

**Current architecture:** Reseliva is the live booking engine and channel manager. Channex is inactive. The PMS booking engine is separate. Stripe is in sandbox.

| ID | Scenario | Applies now? | pms-test | Production | Phase A status |
|---|---|---|---|---|---|
| T1 | Successful payment | yes | PASS 7/12 | **PASS** 17/12 (CR-2026-8DFA21D9) | **PASS** |
| T2 | Back / cancel at checkout | yes | PASS 8/12 | **PASS** 26/12: «not charged» page, room available again (7 available), no booking in the PMS ([evidence](qa/wave0/prod/phaseA/)) | **PASS** |
| T3 | Declined card | yes | PASS 8/12 | **PASS** 26/12: card 4000…0002 declined by Stripe, no booking 10–12/02/2027 in the PMS ([evidence](qa/wave0/prod/phaseA/)) | **PASS** |
| T4 | Checkout expiry | yes | PASS 8/12 | **PASS 26/12 (production)**: room held while the Stripe page is open, available again after ~35′ without payment, no booking created | as T2 |
| T5 | Slow webhook → `paid_no_room` | yes | NOT RUN | NOT RUN | **NOT RUN (P0-3)** |
| T6 | `paid_no_room` resolved with exactly one refund | yes | NOT RUN | NOT RUN | **NOT RUN (P0-3)** |
| T7 | Duplicate webhook | yes | — | PASS 29/12/2026 (Stripe Sandbox resend evt_1UrI1g…, no duplicate payment) | **PASS** |
| T8 | Async payment / 3-D Secure | yes | PASS 8/12 | **PASS** 26/12: card 3184 + 3DS → CR-2026-424CC467 confirmed, paid €102.21 / balance €102.20 = €204.41 in the PMS; finding: confirmation says «Balance at the hotel» although auto-charged (NEXT-PACKAGE-NOTES) | **PASS** (label fix pending) |
| T9 | OTA + engine race for the last room | **no**: needs Channex | — | — | **REQUIRED: Channex staging certification** (final architecture, 26/12) · NOT RUN |
| T10 | AI price outside ±35% | only if auto-pricing is on | NOT RUN | NOT RUN | NOT RUN · P0-5 |
| T11 | Change of auto-pricing mode | only if auto-pricing is on | NOT RUN | NOT RUN | NOT RUN · P0-5 |
| T12 | Room revenue / ADR / RevPAR | yes (financial basics) | — | PASS 02/01/2027: «Οικονομικά κρατήσεων» 2026–2027 (12 κρατήσεις, 33 νύχτες, 2.460 €) reconciles: 2.460 + 12 + 879,36 retained − 20,01 = 3.331,35 €; ADR 2.460 ÷ 33 = 74,55 €; cost 20,01 ÷ 3.351,36 = 0,6% | **PASS** (page text clarified for v207.10) |
| T13 | OTA modification keeps folio | **no**: needs Channex | — | — | **REQUIRED: Channex staging** · NOT RUN |
| T14 | Unsubscribe from messages | yes, if marketing messages are on | NOT RUN | NOT RUN | NOT RUN · P0-5 |
| T15–T17 | Social approvals, worker stop, no review gating | yes, social is on | NOT RUN | NOT RUN | NOT RUN · P0-5 |
| T18 | Partner price change needs approval | only if partner offers are shown | NOT RUN | NOT RUN | NOT RUN · Phase B |
| T19 | Owner data analysis on a protected copy | no (Phase B) | — | — | Phase B |
| T20 | Mobile + desktop | yes | — | PASS 02/01/2027 (phone, CR-2027-B5EB2B12, Sandbox 4242); desktop bookings 26–27/12 | **PASS** (fixes for v207.10: «1 νύχτα», chat button, missing-fields list) |
| T21 | Channex warnings = failure | **no**: needs Channex | — | — | **REQUIRED: Channex staging** · NOT RUN |
| T22 | Channex read-back within 15′ | **no**: needs Channex | — | — | **REQUIRED: Channex staging** · NOT RUN |
| T23 | Clear booking error message | yes | — | PASS 29/12/2026 (card 4000…0002, CR-2026-980BD2D4) | **PASS** |
| T24 | Late checkout vs same-day arrival | yes | — | PASS 02/01/2027 (late check-out 60 € offered for CR-2027-B5EB2B12; hidden after reception booking CR-2027-D2FB77FD in room 112 on 16/06) | **PASS** |
| T25 | Spoofed prices in the chat | only if the assistant is on | NOT RUN | NOT RUN | NOT RUN · P0-5 |
| T26 | One current price everywhere (incl. one-night surcharge) | yes | — | PARTIAL 02/01/2027: booking page = site = reception (120 € + 2 €); PMS seasons overview showed room minimum (fixed for v207.10) | **PARTIAL** — re-check after v207.10 and type prices |
| T27 | Engine closed while Reseliva sells | **yes** | — | open (owner decision §11) | **ACCEPTED BY OWNER while Stripe is in test mode** · PASS by design at cutover |
| T28 | Widget without «best price» | only if the widget is on the site | NOT RUN | NOT RUN | NOT RUN |
| M2b-1 | Sync worker stopped during payment | **no**: needs Channex | — | — | **REQUIRED: Channex staging** · NOT RUN |
| M2b-2 | Channex unreachable during payment | **no**: needs Channex | — | — | **REQUIRED: Channex staging** · NOT RUN |
| M2b-3 | Webhook arrives after the hold expired | yes (Stripe part) | — | NOT RUN | = T5/T6 |
| M2b-4 | OTA booking during an active payment | **no**: needs Channex | — | — | **REQUIRED: Channex staging** · NOT RUN |
| M2b-5 | Recovery and reconciliation | yes: PMS ↔ Stripe part | — | NOT RUN | NOT RUN (PMS ↔ Stripe and PMS ↔ Channex) |

**Phase A scenarios beyond T1–T28** (production, Stripe sandbox; full steps in `docs/qa/wave0/BOOKING-PAYMENTS-GO-LIVE.md`):

| Area | Scenarios | Status |
|---|---|---|
| Rooms, room plan, out-of-service rooms, amenities, paid extras | Δ1–Δ5 | NOT RUN |
| Messages: confirmation, check-in, balance, review, cancel/change, failed send, no duplicates | Μ1–Μ7 | Μ1 seen working 18/12 (not formally certified) · others NOT RUN |
| Partial refund, duplicate event, late payment | Π1–Π3 | NOT RUN (= T5–T7 + refund) |
| Date change by the guest (gate + price difference) | new | NOT RUN |
| Cancellation policy (refundable / non-refundable) | new | **PASS 26/12 (production)**: Flexible → guest cancel, full refund due €102.21 (CR-2026-9488E0C4); Non-refundable → guest cancel «χωρίς επιστροφή» (CR-2026-53E74E04, owner test) |
| Taxes and fees: stay tax and mandatory fees shown and charged correctly | new | **PASS** 02/01/2027 (climate fee 2 €/night shown, in total, in folio); amount to be confirmed by the accountant |
| One-night surcharge (v207.7) | A1.7 | NOT RUN |
| Scheduled guest messages (v207.7) | A4.8 | NOT RUN (owner check pending) |

**Totals for applicable scenarios:**

| Result | Count | Scenarios |
|---|---|---|
| PASS | 5 | T1–T4, T8 (T1 on production) |
| FAIL | 1 | T27 (configuration) |
| NOT RUN | 18 | T5–T7, T10–T12, T14–T18, T20, T23–T26, T28 |
| NOT RUN, channel manager (required by the final architecture) | 4 T + 3 M2b | T9, T13, T21, T22 + M2b-1, M2b-2, M2b-4 (Channex staging) |

---

## 4. Stripe

| Step | Requirement | Status |
|---|---|---|
| Test mode | Key stored through PMS → Συνδέσεις. Webhook signing secret correct (fixed 17/12). | ✅ working (T1 production) |
| Test certification | T2–T8 on production, Π1–Π3, M2b-3/5, plus the 4 automated sandbox checks | **open (P0-3)** |
| Live activation | **Only after:** (1) all Stripe tests PASS; (2) P0-1 resolved by option (a) or (b). With option (c) the PMS engine stays closed and live Stripe is used only for payment links from reception, such as the balance. (3) Owner's written approval. | not started |
| Live procedure | Owner enters the live secret and webhook secret in PMS → Συνδέσεις (never in chat). Creates the live webhook endpoint in Stripe. One real payment of a small amount, then a full refund of it. Check that the PMS folio and the Stripe dashboard agree. | prepared |

---

## 5. Recovery: deployment, rollback, monitoring

| Item | How it works today | Status |
|---|---|---|
| Deployment | One owner command (WHM Terminal), hash-pinned helper and package. Pre-checks. Rehearsal on a copy of the production database (production is read-only during it). `pg_dump` before any change. Post-install checks. | ✅ used for v207.1 → v207.7 |
| Rollback | Journaled automatic return to the previous version if any step fails. A manual «Rollback command» is printed in every log. The certified TV app is never uninstalled as a rollback method. | ✅ (current target: v207.6) |
| Database integrity | Schema changes are additive only and PG10-safe. The rehearsal compares the upgraded schema with a clean schema object by object (4265 objects at v207.2). | ✅ |
| Backups | Daily encrypted dump, 14 copies, restore rehearsal job | **not verified on production (P0-4)** |
| Monitoring | Κέντρο αξιοπιστίας (alerts, heartbeat, failed sends, `paid_no_room`), Sentinel job checks | ✅ present · owner should check that there are no open red alerts before go-live |
| Incident: payment without room | Shown as `paid_no_room` with an alert. Resolution = booking or exactly one refund (T6). | code ✅ · production test open |

---

## 6. Owner actions, in order

1. **Booking engine mode now (P0-1).** Approve setting `PUBLIC_BOOKING_MODE=closed` on production. During supervised test sessions it is opened and closed again. I prepare a hash-pinned command that changes only this value and restarts the booking app.
2. **Stripe test key (P0-3).** Enter the Stripe **test** secret key (`sk_test_…`) in the secure form I will show. It lets me run the 4 automated sandbox checks. The runner refuses to create anything unless Stripe answers `livemode=false`.
3. **Phase A test session**, 1–2 sittings, guided step by step: T2–T8, Π1–Π3, Δ1–Δ5, Μ1–Μ7, T12, T20, T23, T24, T26, date change, cancellation policy, taxes and fees, one-night surcharge. Screenshot evidence for each.
4. **Backups (P0-4).** Κέντρο αξιοπιστίας → «Αντίγραφα ασφαλείας»: screenshot.
5. **Receipts and invoices.** myDATA is not connected, so the PMS issues folios and Stripe issues payment receipts, **not legal tax documents**. Legal invoices continue through the hotel's existing accountant or ERP process. Confirm with the accountant.
6. **Enabled functions (P0-5).** Choose for each one: certify it now, or switch it off for go-live. Social automations, campaigns/marketing messages, AI auto-pricing, guest chat assistant, rate widget.
7. **Path for the online engine (P0-1, P0-2).** Choose (a) dedicated online allotment, (b) Channex migration (separate approval and certification), or (c) Reseliva remains the only booking engine. **My recommendation:** (c) now, so the hotel is safe today. Then (a) as the fastest safe way to take direct bookings in the PMS. (b) only after its own evaluation (backlog B1.6).
8. **Reception procedure (P0-2).** Approve the rule that every Reseliva/OTA booking is entered in the PMS on receipt, with a daily cross-check of arrival lists.

---

## 7. Final recommendation

- **Online booking engine with real payments: ⛔ NO-GO.** It stays closed. Reseliva remains the only live sales path. To reach GO: P0-1 resolved with (a) or (b); all applicable scenarios in §3 PASS (DEFERRED items stay deferred); Stripe live procedure (§4) completed with owner approval.
- **PMS operational use alongside Reseliva: 🟡 CONDITIONAL GO.** Conditions: owner actions 1, 3, 4, 5, 6 and 8 are done; the §3 session shows no FAIL in the functions that stay enabled.
- **No production change, live payment, real booking, TV change or channel change** is made by this report. Each needs separate owner approval.

---

## 8. Owner decision, 26/12/2026: the PMS replaces Reseliva

> «το pms και το συστημα online κρατησων θα αντικαστησει το reseliva μολις ειναι πληρως λειτουργικο»

**What this means:**
- There is no long period of two systems selling together. The interim allotment (option a) is not needed.
- **Until the cutover day,** Reseliva is the only live sales path. The PMS booking engine takes no real bookings (P0-1 still applies).
- **On the cutover day**, one supervised switch:
  1. Freeze Reseliva sales for a short window.
  2. Import every future Reseliva booking into the PMS. Check the count and the amounts against Reseliva.
  3. Connect the OTAs to the PMS. This needs a channel manager, because the OTAs are connected today through Reseliva. Candidate: Channex, after its evaluation (B1.6) and its own certification (T9, T13, T21, T22, M2b-1/2/4, currently DEFERRED).
  4. Point the website «Book» button to booking.hotelcorali.gr.
  5. Stripe goes live (§4).
  6. Close Reseliva.
- **Rollback for the cutover:** Reseliva stays configured, but closed, for an agreed period. If a P0 appears, the website button and the OTAs go back to Reseliva, and bookings taken in the PMS in the meantime are entered there by hand.

**Cutover is GO only when:**
- all applicable §3 scenarios PASS
- the channel-manager certification PASS (if OTAs stay)
- the Reseliva import reconciles with 0 differences
- the owner approves in writing

**Owner answer, 26/12/2026:** «δεν υπαρχει σημερα συνδεσει με OTA». There are no OTA connections today, so Reseliva today is only the website booking engine.

---

## 9. Final architecture directive, 26/12/2026 (supersedes §8 where they differ)

**Target architecture:**

| Component | Role |
|---|---|
| Corali PMS | The authoritative system for reservations, stock, rates and availability |
| Corali Booking Engine | The only direct booking path on the website |
| Channel manager | OTA connections. Candidate: Channex, subject to final integration approval |
| Stripe | Payments |

All reservations are recorded in and controlled by the PMS. There is one active booking system, never two. The release is production-ready only if it fully replaces Reseliva.

**Channel manager without OTAs today.** Because the architecture requires a channel manager, its certification is a go-live gate in **Channex staging**, even though no OTA is connected today: T9, T13, T21, T22, M2b-1, M2b-2, M2b-4. Connecting a real OTA needs separate owner authorization.

**Additional P0 items:**

| ID | Item | Status | Needs |
|---|---|---|---|
| P0-6 | **Import of Reseliva reservations.** The PMS has no reservation import today (code check: no CSV or API import for reservations). Needed: an import tool with a dry run and a reconciliation report per reservation (dates, room type, guests, amount, paid, balance, guest contact). Import must be idempotent, keyed on the Reseliva reference. | OPEN (Dev) | A Reseliva export of future reservations from the owner, to fix the format. A first sample may contain only the column headers. |
| P0-7 | **Inventory of Reseliva:** room types, rate plans, prices per date, restrictions (min stay, closed dates), policies, extras, OTA mappings (none today). | OPEN | Owner exports or screenshots from the Reseliva admin |
| P0-8 | **Channel-manager certification in Channex staging** (scenarios above) | NOT RUN | Owner approval to use a Channex **staging** account. The key goes in through the PMS form. |
| P0-9 | **Website:** after the cutover, every «Book» link on hotelcorali.gr points only to booking.hotelcorali.gr. Verified by a crawl of all pages. | OPEN | Read-only WordPress access, or the owner changes the button at the cutover |

**Acceptance gates for the cutover (all must PASS):**
1. Every applicable §3 scenario, including T5–T7 and the cancellation, modification and overbooking tests.
2. Channel-manager certification in staging (P0-8).
3. Reseliva inventory replicated in the PMS (P0-7): rates, restrictions and policies match date by date.
4. Import dry run with **0 unexplained differences** per reservation (P0-6).
5. Backups and restore verified (P0-4). Monitoring shows no open red alerts.
6. Written owner authorization for the cutover.

**Cutover runbook**, on a quiet day agreed with the owner:

| Step | Action | Check |
|---|---|---|
| 0 | Final backup of the PMS database. Reseliva export saved. | backup listed in Κέντρο αξιοπιστίας |
| 1 | **Freeze:** Reseliva stops selling (owner, in the Reseliva admin) | a test search on the website finds no availability in Reseliva |
| 2 | Final export from Reseliva, then import into the PMS | reconciliation report: every reservation matched, 0 differences |
| 3 | Rates, restrictions and availability re-checked in the PMS | sample of 30 dates matches the export |
| 4 | Stripe live keys in PMS → Συνδέσεις, live webhook (separate authorization) | €1 payment + refund, folio = Stripe |
| 5 | `PUBLIC_BOOKING_MODE=open` (the PMS is now the only stock) | booking.hotelcorali.gr shows availability |
| 6 | Website «Book» button → booking.hotelcorali.gr | crawl: no link to Reseliva remains |
| 7 | Monitoring: first 48 h, checked twice a day | no `paid_no_room`, no failed confirmations |
| 8 | Reseliva kept closed but configured for an agreed period, then retired (separate authorization) | — |

**Recovery during the cutover:** if any check in steps 2–6 fails:
- Revert the website button.
- Set `PUBLIC_BOOKING_MODE=closed`.
- Reopen Reseliva.
- Enter by hand into Reseliva any booking taken in the PMS in the meantime.

The freeze window keeps this list empty or very short.

**Until the cutover:** `PUBLIC_BOOKING_MODE=closed` on production. It is opened only for supervised tests while Stripe is in test mode.

## 10. Owner decision, 26/12/2026: no import from Reseliva

> «δεν θα γινει καμια εισαγωγη απο το reseliva, ολα θα στηθουν απο την αρχη στο PMS.»

**Changes to §9:**
- **P0-6 (import tool) is cancelled.** No code is built for it.
- **P0-7 changes:** rooms, room types, rates, restrictions, policies and extras are set up from scratch in the PMS by the owner and Dev. Each setting is verified in the Phase A tests: Δ1–Δ5, T26, one-night surcharge, cancellation policy, taxes and fees.
- **Remaining requirement, for inventory safety:** any **future** reservation that exists in Reseliva at the freeze must exist in the PMS before `PUBLIC_BOOKING_MODE=open`. Otherwise its room could be sold again. Reception enters these reservations by hand; this is not an import. A simple checklist confirms them: the Reseliva list of future reservations against the PMS, one by one. If Reseliva has no future reservations at the freeze, the checklist is empty and is signed as such.
- **Cutover gate 4** becomes «manual checklist complete, 0 missing». Runbook step 2 becomes «reception enters remaining future Reseliva reservations into the PMS; checklist signed».

## 11. Owner decision, 26/12/2026: the PMS booking engine stays open

> «οχι, οι κρατησεις δεν θα κλεισουν»

**Recorded:** `PUBLIC_BOOKING_MODE=open` stays on production. Owner action 1 in §6 is withdrawn.

**Why this is acceptable for now:** Stripe is in **test mode**. A real card cannot complete a payment, so no real guest can take a room in the PMS while Reseliva sells.

**Conditions that follow from it:**
- **Stripe live keys stay off until the cutover.** With live keys and the engine open, the PMS and Reseliva become two live stocks, which breaks the "one booking system" rule (T27).
- **Residual risk:** anyone who knows a public Stripe test card can create a fake booking that blocks a room in the PMS only, never in Reseliva. Reception treats any PMS booking that is not from our tests as suspicious and cancels it. Test bookings are cleared before the cutover.
- **T27** is reported as **ACCEPTED BY OWNER (test mode only)** until the cutover. At the cutover it becomes PASS by design, because Reseliva closes.
