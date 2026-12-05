# 11 · Ενιαίο μητρώο απαιτήσεων και σφαλμάτων (ιχνηλασιμότητα)

| | |
|---|---|
| Ημερομηνία | 5 Δεκεμβρίου 2026 |
| Κλάδος | `claude/commercial-c0` |
| Βάση | [10 · Master Plan v2.1.1](10-MASTER-PLAN-2027-v2.1.md) και η «v2.1 — Conditional Approval & Implementation Authorization» |
| Κανόνας | Κάθε απαίτηση ή σφάλμα συνδέεται με **κώδικα**, **αυτόματο τεστ** και **σενάριο πιστοποίησης**. Τίποτα δεν θεωρείται ολοκληρωμένο μόνο επειδή υπάρχει κώδικας ή unit test. |

## Καταστάσεις

| Κατάσταση | Σημασία |
|---|---|
| `OPEN` | Δεν έχει υλοποιηθεί |
| `IN_PROGRESS` | Υλοποιείται |
| `IMPLEMENTED` | Κώδικας + αυτόματα τεστ περνούν. **Δεν** είναι πιστοποιημένο. |
| `VERIFIED` | Πέρασε το σενάριο στο pms-test (Stripe test mode / Channex staging) με αποδείξεις στο `docs/qa/` |
| `CERTIFIED` | VERIFIED + πλήρης regression + ανεξάρτητη αναθεώρηση + Red Team + backup και αποδεδειγμένο rollback |
| `BLOCKED` | Περιμένει απόφαση, πρόσβαση ή εξωτερικό στοιχείο (γράφεται τι) |

Κανένα σενάριο δεν εξαιρείται σιωπηλά. Ένα γνωστό FAIL μένει ορατό εδώ μέχρι να διορθωθεί.

## 1. Κύμα 0 · Κρίσιμα σφάλματα (P0)

| ID | Σφάλμα | Κώδικας | Αυτόματο τεστ | Σενάριο | Commit | Κατάσταση |
|---|---|---|---|---|---|---|
| D-17 | Τροποποίηση OTA σβήνει folio/πληρωμές | `scripts/ota-modify-core.mjs`, `scripts/run-channel-sync.mjs` | `tests/ota-modify-d17.test.ts` (5) | T13 | d369e68 | IMPLEMENTED |
| D-18 | Warnings του Channex θεωρούνται επιτυχία | `scripts/channel-core.mjs` (`channexWarnings`), `run-channel-sync.mjs` | `tests/channel-readback-d18-d19.test.ts` | T21 | 601fefb | IMPLEMENTED |
| D-19 | Read-back τιμών/περιορισμών μία φορά την ώρα, χωρίς περιορισμούς | `channel-core.mjs` (`compareRestrictions`, `readbackDue`), `reliability-core.mjs` | `tests/channel-readback-d18-d19.test.ts` | T22 | 601fefb | IMPLEMENTED · η μορφή απάντησης Channex **δεν** έχει επαληθευτεί σε staging |
| D-15 | Late checkout εγκρίνεται με άφιξη την ίδια μέρα | `lib/guest-orders-core.ts` (`assertLateCheckoutFree`), `lib/guest-orders.ts` | `tests/late-checkout-d15.test.ts` | T24 | cef2640 | IMPLEMENTED |
| D-10 | Τιμές από τον browser στο chat | `lib/assistant-context-core.ts`, `lib/guest-assistant.ts` | `tests/assistant-context-d10.test.ts` (5) | T25 | 40785dc | IMPLEMENTED |
| D-03 | Λάθος «τρέχουσα τιμή» | `lib/commercial/rates.ts` → pricing AI, suggestions, αναφορά εσόδων | `tests/commercial-rates-d03-d04.test.ts` | T26 | 4416083 | IMPLEMENTED |
| D-04 | Τρεις διαφορετικές πληρότητες | `lib/commercial/rates.ts` → + staff assistant | `tests/commercial-rates-d03-d04.test.ts` | T26 | 4416083 | IMPLEMENTED |
| D-20 | Γενικό μήνυμα λάθους στην κράτηση | `lib/booking-errors-core.ts`, `app/book/booking-form.tsx` | `tests/booking-errors-d20.test.ts` | T23 | 1b76104 | IMPLEMENTED |
| D-21 | Δύο booking engines χωρίς κοινή διαθεσιμότητα | `lib/booking-gate-core.ts`, checkout/availability routes, `PUBLIC_BOOKING_MODE` | `tests/booking-gate-d21.test.ts` | T27 | afe1439 | IMPLEMENTED (φραγή). Η μετάβαση είναι ξεχωριστή (M0–M6). |
| D-23 | Ισχυρισμοί «καλύτερη τιμή» στο widget, χωρίς τέλη | `public/rate-widget.js` | `tests/rate-widget-d23.test.ts` (πραγματικός browser, 6 γλώσσες) | T28 | 84f4b92 | IMPLEMENTED · στιγμιότυπα `docs/qa/d23/` |

## 2. C0 · Σενάρια πιστοποίησης T1–T28

Όλα απαιτούν pms-test (Δ1). Σήμερα **κανένα** δεν είναι VERIFIED.

| # | Σενάριο (σύντομα) | Κώδικας / τεστ που το καλύπτει | Κατάσταση |
|---|---|---|---|
| T1 | Επιτυχής πληρωμή | `booking-payment-lifecycle`, `stripe-fulfillment` | IMPLEMENTED (C0.1) |
| T2 | Ακύρωση / «πίσω» | `booking-payment-lifecycle` | IMPLEMENTED (C0.1) |
| T3 | Αποτυχία κάρτας | `booking-payment-lifecycle` | IMPLEMENTED (C0.1) |
| T4 | Λήξη checkout | `booking-payment-lifecycle` | IMPLEMENTED (C0.1) |
| T5 | Αργό webhook, `paid_no_room` | `booking-payment-lifecycle` | IMPLEMENTED (C0.1) |
| T6 | Επίλυση `paid_no_room`, μία επιστροφή | `booking-payment-lifecycle` | IMPLEMENTED (C0.1) |
| T7 | Διπλό webhook | `booking-payment-lifecycle` | IMPLEMENTED (C0.1) |
| T8 | Ασύγχρονη πληρωμή | `booking-payment-lifecycle`, `stripe-options` | IMPLEMENTED (C0.1) |
| T9 | Ταυτόχρονη OTA + booking engine, τελευταίο δωμάτιο | `booking-payment-lifecycle`, `channel-sync` | IMPLEMENTED · χρειάζεται Channex staging |
| T10 | Τιμή AI εκτός ±35% | `pricing-safety`, `ai-guards` | IMPLEMENTED (C0.4) |
| T11 | Αλλαγή τρόπου αυτόματης τιμολόγησης | `pricing-safety` | IMPLEMENTED (C0.4) |
| T12 | Room Revenue/ADR/RevPAR | `room-revenue`, `reports-sql` | IMPLEMENTED (C0.5) |
| T13 | Τροποποίηση OTA με folio | `ota-modify-d17` | IMPLEMENTED (D-17) · **PASS απαιτείται** |
| T14 | Διαγραφή από μηνύματα | `campaigns`, `marketing-consent` | IMPLEMENTED (C0.2) |
| T15 | Καμπάνια από admin / αλλαγή μετά την έγκριση | `social-s0` | IMPLEMENTED (C0.6) |
| T16 | Διακοπή worker κατά την αποστολή | `social-s0` | IMPLEMENTED (C0.6) |
| T17 | Αξιολόγηση 1★/5★ χωρίς review gating | `social-s0`, `guest-experience` | IMPLEMENTED (C0.6) |
| T18 | Αλλαγή τιμής συνεργάτη χωρίς έγκριση | `partner-changes` | IMPLEMENTED (C0.3) |
| T19 | Ανάλυση C0.7 σε προστατευμένο αντίγραφο | `commercial-analysis` | IMPLEMENTED · την τρέχει ο ιδιοκτήτης (Δ2) |
| T20 | Κινητό + desktop | — (χειροκίνητο) | OPEN · χειροκίνητη δοκιμή στο pms-test |
| T21–T28 | Βλ. §1 | Βλ. §1 | IMPLEMENTED |

## 3. Απαιτήσεις έγκρισης v2.1 (εκτός Κύματος 0)

| ID | Απαίτηση | Ενότητα 10 | Εξαρτάται από | Κατάσταση |
|---|---|---|---|---|
| R-CH1 | Channex Capability Report C1–C10 | §6.3 | Δ15 (κλειδί staging μέσω ασφαλούς φόρμας) | BLOCKED (κλειδί) |
| R-CH2 | Reseliva Migration Inventory + συμφωνία ανά κράτηση/ημερομηνία/δωμάτιο/ποσό/κατάσταση/κωδικό OTA, κρατήσεις κατά το cutover, rollback με συμφωνία | §6.2 | Δ13, Δ32 (μόνο προετοιμασία) | OPEN |
| R-CH3 | Channel Pricing Control Center ανά OTA/τύπο/περίοδο/rate plan, με προμήθειες, εκπτώσεις, καθαρό, όρια, ιστορικό | §6.4 | R-CH1, D-22 | OPEN |
| R-CH4 | Πρόληψη διπλού markup (D-22) | §6.5 | R-CH1 | OPEN |
| R-PC1 | Έρευνα εξουσιοδοτημένων παρόχων σύγκρισης τιμών, ανανέωση κατά την αναζήτηση ή cache ≤ 15′, μόνο συγκρίσιμες τιμές | §7 | — (χωρίς συνδρομή χωρίς έγκριση) | OPEN |
| R-FI1 | Financial Baseline 2025–2026 σε 7 μεγέθη | §13.1–13.2 | Δ2 | OPEN |
| R-FI2 | `booking_economics` + συμφωνία με folio/πληρωμές/παραστατικά/OTA | §13.2 | — | OPEN |
| R-AI1 | AI Commercial Manager, 8 ενότητες, κύκλος Observe→Learn, number grounding με μονάδα/περίοδο | §8 | R-FI2 | OPEN |
| R-SM1 | Social S1, S2, S3, S5 πριν από τη σεζόν | §9 | Δ38 | OPEN |
| R-CRM1 | Ενιαία ταυτότητα πελάτη (D-14) | §0Α #5 | — | OPEN |
| R-PA1 | Συνεργάτες D-B1…B7 + τεστ ασφάλειας/απομόνωσης/εξαργύρωσης/παραγγελιών/προμηθειών | §10 | Πιλότος παραγωγής: ξεχωριστή έγκριση | OPEN |
| R-UP1 | Ενιαίο upselling | §11 | D-15 | OPEN |
| R-BG1 | Beach Guide mobile, Safety Gate όχι μόνο από τον άνεμο | §12 | Άδεια δεδομένων (Δ37) για παραγωγή | OPEN |

## 4. Κοινοί μηχανισμοί

| ID | Μηχανισμός | Χρησιμοποιείται από | Κατάσταση |
|---|---|---|---|
| M-RATES | `lib/commercial/rates.ts`: μία τιμή, μία πληρότητα | Pricing AI, suggestions, αναφορές, assistant | IMPLEMENTED |
| M-GATE | `lib/booking-gate-core.ts`: φραγή booking engine | checkout, availability, widget | IMPLEMENTED |
| M-ECON | `booking_economics` | Οικονομικά, AI CM, Channel Pricing | OPEN |
| M-APPROVE | Ενιαίο Approval Center | Τιμές, Social, συνεργάτες, AI CM | OPEN (υπάρχουν επιμέρους εγκρίσεις) |
| M-AICALL | `ai/call` με number grounding (τιμή, μονάδα, περίοδος, πλαίσιο) | AI CM, Social, chat | OPEN |

## 5. Συντονισμός migrations

- Το σχήμα (`server/postgres-schema.sql`) αλλάζει μόνο προσθετικά και idempotent.
- Κάθε νέος πίνακας/στήλη γράφεται εδώ με το commit του πριν από τη συγχώνευση.
- Κύμα 0: **καμία** αλλαγή σχήματος.
