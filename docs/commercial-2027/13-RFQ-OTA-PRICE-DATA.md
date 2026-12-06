# RFQ — OTA price data for Hotel Corali's own booking widget (Directive 2027 §6)

Status: **DRAFT. Not sent.** No sign-up, trial, subscription or spend without the owner's written approval.
Prepared: 6 December 2026. Basis: public research in `12-PRICE-COMPARISON-PROVIDERS.md` (5 December 2026).

## Σύντομα (για τον ιδιοκτήτη)

- Αυτό είναι ένα **ερωτηματολόγιο προσφοράς** προς 3 εταιρείες: Hotelchamp (RateBeat), AboutHotelier, The Hotels Network / Lighthouse Direct.
- Θέλουμε **μόνο δεδομένα τιμών μέσω API**. Το widget είναι **δικό μας** — δεν βάζουμε δική τους μηχανή κρατήσεων ούτε δικό τους script στο site.
- Δεν έχει σταλεί τίποτα. Θα σταλεί μόνο αν το εγκρίνετε, από το email του ξενοδοχείου.
- Τα νομικά (αν επιτρέπεται να δείχνουμε τιμές OTA) **δεν είναι λυμένα**. Ζητάμε γραπτά από κάθε εταιρεία από πού παίρνει τις τιμές και με ποια άδεια. Χωρίς γραπτή απάντηση και έλεγχο από δικηγόρο, το widget **δεν** δείχνει τιμές OTA.
- Στον κώδικα έχει ήδη γίνει η «πρίζα» (OTA Data Provider Adapter): όποιος πάροχος επιλεγεί μπαίνει χωρίς αλλαγή στο widget. Σήμερα είναι συνδεδεμένος ο «κενός» πάροχος, που δεν δείχνει τίποτα.

## What we are asking for

A licensed, **API-only** feed of OTA prices for Hotel Corali (Paros, Cyclades; small seasonal hotel — room count stated in the covering email), consumed server-side by our own PMS and shown in our own booking widget next to our direct price. We do **not** want:

- an external booking engine, or a mandatory hosted widget / JavaScript tag on our site;
- guest tracking, retargeting pixels, or any personal data of our visitors sent to the provider;
- scraping performed by us (we will not do it) — we need to know whether, and under what rights, **the provider** obtains the data.

If an API-only arrangement is not possible, please say so explicitly; that is a valid answer.

## Our integration (so you can quote accurately)

- Our server calls your API with: hotel id (yours), check-in, check-out, adults, children (+ ages), currency EUR, language, and optionally our room type and rate plan (refundable / non-refundable, board).
- We cache each answer for at most the age you allow (see A6) and never re-publish it outside the widget.
- Expected volume: one call per widget search that passes our own validation; the monthly figure is **[to be filled from our own widget search log before sending — not estimated here]**. Please quote per call and per monthly band.
- We swap providers through one adapter interface (`lib/ota-rate-provider-core.ts`); any provider must fit the request / response below or explain the difference.

## Questions — please answer each in writing

### A. Data source, rights, comparability, age

| # | Question |
|---|---|
| A1 | For each OTA you return (Booking.com, Expedia group, Agoda, others): how do you obtain the price — the OTA's licensed API / affiliate feed, metasearch partnership, or automated collection of public pages ("scraping")? |
| A2 | Do you hold a written licence or agreement from each OTA that permits **display of its prices on a hotel's own website**? If yes, may we see the relevant clause (under NDA if needed)? If no, state so. |
| A3 | What usage rights do you grant us: display only in our widget? storage? for how long? any attribution or logo requirement? |
| A4 | Has any OTA objected to, restricted, or taken action against your price-comparison product in the EU in the last 5 years? |
| A5 | Comparability: does each returned price match **the same** dates, number of adults/children, room type, board, cancellation policy, taxes/fees included, currency, and point of sale (country / logged-out / non-member)? Which of these are matched, which approximated, which not handled? |
| A6 | Data age: is each price fetched live per search, or served from cache? Maximum age of a price you return? Do you return a timestamp per price? (Our rule: we show a price only if it is at most 60 minutes old, target 15 minutes.) |
| A7 | Accuracy: measured accuracy rate, how measured, and do you provide evidence per disputed price (e.g. screenshot / capture log)? |
| A8 | What do you return when a price is unavailable, sold out, or not comparable — an explicit status, or nothing? (We must never show a stale or non-comparable price.) |
| A9 | Member / mobile / genius-type discounted prices: are they included, excluded, or flagged? |

### B. GDPR and security

| # | Question |
|---|---|
| B1 | With API-only use, do you receive any personal data of our visitors? (Our design sends none: dates, party size and room type only.) |
| B2 | If any personal data is processed: your role (processor / controller), DPA template, sub-processors, data location (EU?), retention. |
| B3 | Authentication method (API key / OAuth), key rotation, IP allow-listing, rate limits, uptime SLA, incident notification. |
| B4 | Company legal entity, country, VAT number, and where data is processed and stored. |

### C. Total cost

| # | Question |
|---|---|
| C1 | Price for API-only access at our volume band (and the band above): set-up, monthly, per-call / overage, minimum term, notice period. |
| C2 | Any automatic renewal or conversion of a trial into a paid plan? (We will not start a trial without written owner approval.) |
| C3 | Which OTAs are included in the base price; which cost extra. |
| C4 | Cost of an optional parity / disparity report (not the widget), if separate. |
| C5 | Exit: data export, termination fees, what happens to cached data at termination. |
| C6 | **API cost bands** (please quote each separately): up to 5 000 calls / month, up to 20 000, up to 50 000, up to 100 000; price per call above each band; whether a call that returns "no price / not comparable" is charged. |
| C7 | The **real cost per API request** on your side: is it billed per search, per OTA returned, or per date combination? Is a cached answer (within the age you allow) charged again? |

### E. Seasonality, scale and future use (added by Directive 2027 §6)

| # | Question |
|---|---|
| E1 | **Seasonal pricing:** the hotel is open about May–October. Do you offer a seasonal price (only the open months), or a lower price for low-volume months? |
| E2 | **Pausing off-season:** can the subscription be paused (no fee) for the closed months and resumed without a new set-up fee or a new minimum term? Notice needed to pause / resume? |
| E3 | If pausing is not possible: what is the cheapest way to keep the account (and our room / rate mapping) during the closed months? |
| E4 | **Multi-property:** if the owner later adds a second property, what is the price for a second hotel on the same API account? Shared or separate call bands? |
| E5 | **White-label / reseller:** our PMS may in future be offered to other small hotels. Do you allow use of your API inside a third-party PMS for other hotels (each with its own contract, or under ours)? Any partner / reseller terms? We are not asking for this now — only whether it is possible and on what basis. |
| E6 | Price changes: how much notice before a price increase, and is there a cap on yearly increases? |

### D. PMS integration

| # | Question |
|---|---|
| D1 | API documentation link (or sample), request/response schema, sandbox availability **without** a paid commitment. |
| D2 | Mapping of our room types / rate plans to OTA listings: who maintains it, how changes are detected. |
| D3 | Latency per call (p50 / p95) — our widget needs the answer within ~2 s or it shows our price alone. |
| D4 | Can we receive the OTA price **without** your price-match / discount logic? (Discounts are decided by our own rules and owner approval.) |

## Response format we will compare

Each answer is recorded per provider in the table below and scored only on documented answers. "Not stated" scores zero; nothing is assumed.

| Criterion | Weight | Hotelchamp RateBeat | AboutHotelier | THN / Lighthouse Direct |
|---|---|---|---|---|
| Licensed source documented (A1–A4) | gate | — | — | — |
| Comparability (A5, A8, A9) | 25% | — | — | — |
| Data age + timestamps (A6) | 15% | — | — | — |
| Accuracy evidence (A7) | 10% | — | — | — |
| GDPR / security (B) | 15% | — | — | — |
| Total cost 24 months (C, with E1–E3 for the closed months) | 20% | — | — | — |
| API-only integration (D) | 15% | — | — | — |

**Gate:** a provider that cannot document a lawful source and display rights (A1–A2) is not selected, whatever its score. The final legal assessment is made by the owner's lawyer on the written answers; this document does not conclude on legality.

## What public sources already say (5 Dec 2026 — to be confirmed by the providers)

| Provider | Public statement | Not stated publicly |
|---|---|---|
| Hotelchamp RateBeat | Checks OTA rates "in real time for the same search context (dates, guests, taxes and policies)"; free 2-month trial, no card (25 Feb 2026). | Data source and licence; room-type and board matching; API-only option; price after trial. |
| AboutHotelier (Ratestrip) | Greek company; plans by room band incl. 11–39 rooms; "Auto Price Tracking", "Parity Alert". | Data source; prices; API; data age. |
| THN / Lighthouse Direct | "100% price accuracy"; disparity monitoring with screenshots; 30-day trial; parent Lighthouse (Ghent) crawls "200 million+" pages daily. | Widget data source and licence; API-only option; prices. |

Sources and links: `12-PRICE-COMPARISON-PROVIDERS.md`, appendix rows 4–9 and 15. These are vendor marketing or third-party pages, **not** legal documentation.

## Emails ready to send (after approval)

The three covering emails (one per provider, with the hotel's real details and the questions above) are in `14-RFQ-EMAILS.md`. They are **drafts**: nothing has been sent.

## Sending (only after approval)

1. Owner approves the text and the recipients.
2. Sent from the hotel's own email, one provider per message, no attachments with guest or booking data.
3. Answers saved under `docs/commercial-2027/rfq-answers/` and scored in the table above.
4. Selection, contract and any spend are separate owner decisions.
