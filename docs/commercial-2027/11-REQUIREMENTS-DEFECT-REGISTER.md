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

Στήλες ιχνηλασιμότητας: **κριτήριο αποδοχής → κώδικας → commit → τεστ → αποδείξεις → ανεξάρτητη αναθεώρηση → πιστοποίηση**. Αναφορά: [W0-VERIFICATION-REPORT](../qa/wave0/W0-VERIFICATION-REPORT.md). Αναθ. 1 = γύρος 1 (`3d034ac..9367e27`), Αναθ. 2 = γύρος 2 (`9367e27..f03c66a`), RT = Red Team.

| ID | Κριτήριο αποδοχής | Κώδικας | Commits | Τεστ | Αποδείξεις | Ανεξάρτητη αναθεώρηση | Κατάσταση |
|---|---|---|---|---|---|---|---|
| D-17 | Η τροποποίηση OTA κρατά extras, φόρους, πληρωμές και αλλαγές προσωπικού· νύχτες και σύνολα από το νέο διάστημα· η διαφορά OTA μόνο από το ποσό OTA· audit | `scripts/ota-modify-core.mjs`, `run-channel-sync.mjs` | d369e68, f03c66a, f9eb4ca | `ota-modify-d17` (8) | regression 814/0 | Αναθ. 1 #1 HIGH, #8 · Αναθ. 2 #6 · RT M3, M4, L7 — διορθώθηκαν | IMPLEMENTED · BLOCKED για VERIFIED (Channex staging, T13) |
| D-18 | Warning του Channex = αποτυχία και επανάληψη· ένα plan δεν σταματά τα άλλα | `scripts/channel-core.mjs` (`channexWarnings`), `run-channel-sync.mjs` | 601fefb, f03c66a | `channel-readback-d18-d19` | regression | Αναθ. 1 #2 HIGH · Αναθ. 2 #3 — διορθώθηκαν | IMPLEMENTED · BLOCKED (Channex, T21) |
| D-19 | Read-back τιμών/περιορισμών κάθε 15′, τυποποιημένη σύγκριση, όχι αμέσως μετά την αποστολή | `channel-core.mjs` (`compareRestrictions`, `sameField`), `run-channel-sync.mjs` | 601fefb, f03c66a, f9eb4ca | `channel-readback-d18-d19` | regression | Αναθ. 1 #5 · Αναθ. 2 #1 · RT L2, L3 — διορθώθηκαν | IMPLEMENTED · η μορφή απάντησης Channex **δεν** έχει επαληθευτεί · BLOCKED (T22) |
| D-15 | Late checkout ποτέ μαζί με άφιξη την ίδια μέρα στο ίδιο δωμάτιο (και με πληρωμή σε εξέλιξη· και μετά την έγκριση) | `lib/guest-orders-core.ts`, `scripts/room-hold-core.mjs`, `lib/public-rate.ts` | cef2640, f03c66a, f9eb4ca | `late-checkout-d15`, `concurrency-w0` (πραγματική PostgreSQL) | race 4: 10 γύροι × 3 επαναλήψεις | Αναθ. 1 #6 · RT M5 — διορθώθηκαν | IMPLEMENTED · αναμονή pms-test (T24) |
| D-10 | Το chat αναφέρει μόνο τιμές του server· κανένα κείμενο του browser στο μοντέλο | `lib/assistant-context-core.ts`, `lib/guest-assistant.ts`, `public/assistant-widget.js`, assistant route | 40785dc, f03c66a, f9eb4ca | `assistant-context-d10` (7) | regression | Αναθ. 1 #4 · Αναθ. 2 #7 · RT M6, L1, L6 — διορθώθηκαν | IMPLEMENTED · αναμονή pms-test (T25) |
| D-03 | Μία «τρέχουσα τιμή» (ίδια προτεραιότητα με booking engine και Channex) | `lib/commercial/rates.ts` | 4416083 | `commercial-rates-d03-d04` | regression | Αναθ. 1 #9 (σκόπιμη αλλαγή, τεκμηριωμένη) | IMPLEMENTED · αναμονή pms-test (T26) |
| D-04 | Μία πληρότητα (με κρατήσεις OTA χωρίς δωμάτιο) | `lib/commercial/rates.ts` | 4416083 | `commercial-rates-d03-d04` | regression | Αναθ. 1 #9 | IMPLEMENTED · αναμονή pms-test (T26) |
| D-20 | Συγκεκριμένο μήνυμα ανά άρνηση κράτησης, 6 γλώσσες | `lib/booking-errors-core.ts`, `app/book/booking-form.tsx` | 1b76104 | `booking-errors-d20` | regression | Αναθ. 1: σωστό | IMPLEMENTED · αναμονή pms-test (T23) |
| D-21 | Καμία κράτηση PMS όσο πουλά και το Reseliva, εκτός αν αποδειχθεί κοινή διαθεσιμότητα (πρόσφατα, πλήρη, μη κενά read-backs, ≤ 60 μέρες)· και στις αλλαγές ημερομηνιών | `lib/booking-gate-core.ts`, checkout/availability routes, `lib/guest-self-service.ts` | afe1439, f03c66a, f9eb4ca | `booking-gate-d21` (5) | regression | Αναθ. 1 #3, #7 · Αναθ. 2 #1, #3, #4 · RT H1, M1, M2, L4, L5 — διορθώθηκαν · RT M2b αποδεκτό (τεκμηρίωση στην αναφορά §5) | IMPLEMENTED (φραγή) · αναμονή pms-test (T27). Η μετάβαση είναι ξεχωριστή (M0–M6). |
| D-23 | Widget χωρίς «καλύτερη τιμή»/«κερδίζετε», σύνολο με υποχρεωτικές χρεώσεις, κρυφό όταν η φραγή είναι κλειστή | `public/rate-widget.js` | 84f4b92 | `rate-widget-d23` (πραγματικός browser, 6 γλώσσες) | `docs/qa/d23/` | Αναθ. 1: σωστό | IMPLEMENTED · αναμονή pms-test (T28) |
| W0-CC | Ταυτόχρονες κρατήσεις: κανένα δωμάτιο δύο φορές από checkout, OTA, ρεσεψιόν, αλλαγή ημερομηνιών, late checkout | `scripts/room-hold-core.mjs` | f9eb4ca | `concurrency-w0` (6 σενάρια, πραγματική PostgreSQL) | 3 επαναλήψεις 6/6 | Αναθ. 2 #5 | IMPLEMENTED · αναμονή pms-test (T9) |

## 2. C0 · Σενάρια πιστοποίησης T1–T28

Όλα απαιτούν pms-test (Δ1). Σήμερα **κανένα** δεν είναι VERIFIED. Αναλυτικά αποτελέσματα: [W0-VERIFICATION-REPORT §2](../qa/wave0/W0-VERIFICATION-REPORT.md#2-t1t28--αναλυτικά-αποτελέσματα).

| # | Σενάριο (σύντομα) | Κώδικας / τεστ που το καλύπτει | Αυτόματο | pms-test | Κατάσταση |
|---|---|---|---|---|---|
| T1 | Επιτυχής πληρωμή | `booking-payment-lifecycle`, `stripe-fulfillment` | PASS | NOT RUN | IMPLEMENTED (C0.1) · BLOCKED (Β1, Β2) |
| T2 | Ακύρωση / «πίσω» | `booking-payment-lifecycle` | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1, Β2) |
| T3 | Αποτυχία κάρτας | `booking-payment-lifecycle` | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1, Β2) |
| T4 | Λήξη checkout | `booking-payment-lifecycle` | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1, Β2) |
| T5 | Αργό webhook, `paid_no_room` | `booking-payment-lifecycle` | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1, Β2) |
| T6 | Επίλυση `paid_no_room`, μία επιστροφή | `booking-payment-lifecycle` | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1, Β2) |
| T7 | Διπλό webhook | `booking-payment-lifecycle` | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1, Β2) |
| T8 | Ασύγχρονη πληρωμή | `booking-payment-lifecycle`, `stripe-options` | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1, Β2) |
| T9 | Ταυτόχρονη OTA + booking engine, τελευταίο δωμάτιο | `concurrency-w0`, `channel-sync` | PASS (πραγματική PostgreSQL) | NOT RUN | IMPLEMENTED · BLOCKED (Β1, Β3) |
| T10 | Τιμή AI εκτός ±35% | `pricing-safety`, `ai-guards` | PASS | NOT RUN | IMPLEMENTED (C0.4) · BLOCKED (Β1) |
| T11 | Αλλαγή τρόπου αυτόματης τιμολόγησης | `pricing-safety` | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1) |
| T12 | Room Revenue/ADR/RevPAR | `room-revenue`, `reports-sql` | PASS | NOT RUN | IMPLEMENTED (C0.5) · BLOCKED (Β1) |
| T13 | Τροποποίηση OTA με folio | `ota-modify-d17` | PASS | NOT RUN | IMPLEMENTED (D-17) · **PASS απαιτείται** · BLOCKED (Β1, Β3) |
| T14 | Διαγραφή από μηνύματα | `campaigns`, `marketing-consent` | PASS | NOT RUN | IMPLEMENTED (C0.2) · BLOCKED (Β1) |
| T15 | Καμπάνια από admin / αλλαγή μετά την έγκριση | `social-s0` | PASS | NOT RUN | IMPLEMENTED (C0.6) · BLOCKED (Β1) |
| T16 | Διακοπή worker κατά την αποστολή | `social-s0` | PASS | NOT RUN | IMPLEMENTED (C0.6) · BLOCKED (Β1) |
| T17 | Αξιολόγηση 1★/5★ χωρίς review gating | `social-s0`, `guest-experience` | PASS | NOT RUN | IMPLEMENTED (C0.6) · BLOCKED (Β1) |
| T18 | Αλλαγή τιμής συνεργάτη χωρίς έγκριση | `partner-changes` | PASS | NOT RUN | IMPLEMENTED (C0.3) · BLOCKED (Β1) |
| T19 | Ανάλυση C0.7 σε προστατευμένο αντίγραφο | `commercial-analysis` | PASS | NOT RUN | IMPLEMENTED · την τρέχει ο ιδιοκτήτης (Δ2) |
| T20 | Κινητό + desktop | — (χειροκίνητο) | — | NOT RUN | OPEN · BLOCKED (Β1, Β4) |
| T21–T28 | Βλ. §1 | Βλ. §1 | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1· T21/T22 και Β3) |

## 2Α. Διορθώσεις v2.1.1 και όροι της υπό όρους έγκρισης

| ID | Απαίτηση | Κριτήριο αποδοχής | Πού υλοποιείται / τεκμηριώνεται | Commit | Τεστ / απόδειξη | Ανεξάρτητη αναθεώρηση | Κατάσταση |
|---|---|---|---|---|---|---|---|
| V-1 | Πιστοποίηση Κύματος 0 = T1–T28 | Όλα τα T1–T28 PASS στο pms-test | §2 εδώ, αναφορά W0 | 9367e27 | §2 | — | IN_PROGRESS · BLOCKED (Β1–Β4) |
| V-2 | Social S1/S2/S3/S5 πριν τη σεζόν· S4 χωρίς δαπάνη· S6/S7 μετά | Λειτουργίες S1/S2/S3/S5 στο pms-test πριν τη σεζόν | 10 §9 (σχέδιο) | 9367e27 | — | — | OPEN (= R-SM1) |
| V-3 | Τιμή OTA στο site μόνο φρέσκια (≤ 15′, max 60′) και συγκρίσιμη· χειροκίνητος έλεγχος μόνο εσωτερικά | Το site δεν δείχνει μη συγκρίσιμη ή παλιά τιμή | 10 §6.6, §7.2· σήμερα το widget **δεν** δείχνει τιμή OTA (D-23) | 84f4b92 | `rate-widget-d23` | Αναθ. 1 | OPEN για τη σύγκριση (= R-PC1)· η απαγόρευση ισχύει ήδη |
| V-4 | 7 μεγέθη εσόδων, χωρίς διπλή αφαίρεση, με συμφωνία folio/πληρωμών/παραστατικών/OTA | Συμφωνία ανά κράτηση μηδέν διαφορών στα δεδομένα 2025–2026 | 10 §13.2 | — | — | — | OPEN (= R-FI1, R-FI2) |
| V-5 | Ενιαία ταυτότητα πελάτη (D-14) στο Κύμα 1 Γραμμή Β· μέχρι τότε ανά κράτηση | Καμία λειτουργία δεν υπολογίζει LTV πριν το D-14 | 10 §0Α #5 | — | — | — | OPEN (= R-CRM1) |
| V-6 | Κύκλος AI CM Observe→…→Learn με αξιολόγηση αποτελέσματος | Κάθε πρόταση έχει μετρημένο αποτέλεσμα | 10 §8.1 | — | — | — | OPEN (= R-AI1) |
| V-7 | Ασφάλεια κολύμβησης ποτέ μόνο από τον άνεμο | Safety Gate με επιπλέον πηγές | 10 §12.3 | — | — | — | OPEN (= R-BG1) |
| V-8 | Beach Guide mobile, στόχος τέλη Απριλίου, ανεξάρτητο από PMS, TV χωρίς αλλαγές | Εφαρμογή χωρίς εξάρτηση από το PMS | 10 §12.2 | — | — | — | OPEN (= R-BG1) |
| CA-1 | Καμία εγκατάσταση στην παραγωγή, καμία αλλαγή σε v206/HORIZON 112 | Κανένα deploy εκτός pms-test | Διαδικασία· πακέτα μόνο για pms-test | — | `git log`: κανένα deploy | — | ΤΗΡΕΙΤΑΙ |
| CA-2 | Καμία πραγματική μετάβαση OTA, σύνδεση πραγματικού OTA, συναλλαγή, αποστολή, συνδρομή ή δαπάνη | Μόνο Stripe test, Channex staging | D-21 φραγή (`auto` κλειστό χωρίς απόδειξη) | afe1439 | `booking-gate-d21` | Αναθ. 1, 2 | ΤΗΡΕΙΤΑΙ |
| CA-3 | Καμία αλλαγή σε TV, κλιματιστικά, myDATA | Καμία αλλαγή σε αυτούς τους φακέλους από το Κύμα 0 | `git diff 3d034ac f9eb4ca --stat` (μόνο εμπορικά αρχεία) | — | — | — | ΤΗΡΕΙΤΑΙ |
| CA-4 | Καμία μη εγκεκριμένη αλλαγή σε υπάρχουσες κρατήσεις ή οικονομικά | Καμία αλλαγή σχήματος/δεδομένων στο Κύμα 0 | `git diff 3d034ac f9eb4ca -- server/postgres-schema.sql` κενό | — | — | — | ΤΗΡΕΙΤΑΙ |
| CA-5 | Γνωστά FAIL ορατά, ποτέ σιωπηλή εξαίρεση | Κάθε SKIP/FAIL γραμμένο | Αναφορά W0 §3 (1 SKIP, αιτιολογημένο) | — | regression | — | ΤΗΡΕΙΤΑΙ |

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
| M-GATE | `lib/booking-gate-core.ts`: φραγή booking engine | checkout, availability, αλλαγή ημερομηνιών, widget | IMPLEMENTED |
| M-HOLD | `scripts/room-hold-core.mjs`: ένα κλείδωμα, ένας κανόνας «δωμάτιο πιασμένο» | checkout, OTA import, ρεσεψιόν, αλλαγή ημερομηνιών, late checkout | IMPLEMENTED (f9eb4ca) |
| M-ECON | `booking_economics` | Οικονομικά, AI CM, Channel Pricing | OPEN |
| M-APPROVE | Ενιαίο Approval Center | Τιμές, Social, συνεργάτες, AI CM | OPEN (υπάρχουν επιμέρους εγκρίσεις) |
| M-AICALL | `ai/call` με number grounding (τιμή, μονάδα, περίοδος, πλαίσιο) | AI CM, Social, chat | OPEN |

## 5. Συντονισμός migrations

- Το σχήμα (`server/postgres-schema.sql`) αλλάζει μόνο προσθετικά και idempotent.
- Κάθε νέος πίνακας/στήλη γράφεται εδώ με το commit του πριν από τη συγχώνευση.
- Κύμα 0: **καμία** αλλαγή σχήματος.
