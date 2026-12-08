# 11 · Ενιαίο μητρώο απαιτήσεων και σφαλμάτων (ιχνηλασιμότητα)

| | |
|---|---|
| Ημερομηνία | 5 Δεκεμβρίου 2026 · ενημέρωση 6 Δεκεμβρίου 2026 (Οδηγία «Wave 0 Review & Parallel Implementation», §8) |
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
| D-21 | Καμία κράτηση PMS όσο πουλά και το Reseliva, εκτός αν αποδειχθεί κοινή διαθεσιμότητα (πρόσφατα, πλήρη, μη κενά read-backs, ορίζοντας 400 ημέρες από σήμερα — §3)· και στις αλλαγές ημερομηνιών | `lib/booking-gate-core.ts`, checkout/availability routes, `lib/guest-self-service.ts` | afe1439, f03c66a, f9eb4ca, 4b02d26 | `booking-gate-d21` (5), `booking-horizon-365` (4) | regression | Αναθ. 1 #3, #7 · Αναθ. 2 #1, #3, #4 · RT H1, M1, M2, L4, L5 — διορθώθηκαν · RT M2b: **όχι τελικά αποδεκτό** μέχρι τα σενάρια Stripe test + Channex staging (Οδηγία §2· σχέδιο στο §2Β εδώ) | IMPLEMENTED (φραγή) · αναμονή pms-test (T27). Η μετάβαση είναι ξεχωριστή (M0–M6). |
| D-23 | Widget χωρίς «καλύτερη τιμή»/«κερδίζετε», σύνολο με υποχρεωτικές χρεώσεις, κρυφό όταν η φραγή είναι κλειστή | `public/rate-widget.js` | 84f4b92 | `rate-widget-d23` (πραγματικός browser, 6 γλώσσες) | `docs/qa/d23/` | Αναθ. 1: σωστό | IMPLEMENTED · αναμονή pms-test (T28) |
| W0-CC | Ταυτόχρονες κρατήσεις: κανένα δωμάτιο δύο φορές από checkout, OTA, ρεσεψιόν, αλλαγή ημερομηνιών, late checkout | `scripts/room-hold-core.mjs` (`assertRoomsFree`: ένας ορισμός για checkout, εκπλήρωση πληρωμής, κράτηση/αλλαγή ρεσεψιόν, αλλαγή από τον επισκέπτη, OTA) | f9eb4ca, 4b02d26 | `concurrency-w0` (9 σενάρια + απογραφή ότι δεν υπάρχει δεύτερος ορισμός, πραγματική PostgreSQL) | 9/9 (4b02d26) | Αναθ. 2 #5 | IMPLEMENTED · αναμονή pms-test (T9) |

## 2. C0 · Σενάρια πιστοποίησης T1–T28

Όλα απαιτούν pms-test (Δ1). VERIFIED μέχρι σήμερα: **T1, T2, T3, T4, T8** (7–8/12/2026). Τα υπόλοιπα εκκρεμούν. Αναλυτικά αποτελέσματα: [W0-VERIFICATION-REPORT §2](../qa/wave0/W0-VERIFICATION-REPORT.md#2-t1t28--αναλυτικά-αποτελέσματα).

| # | Σενάριο (σύντομα) | Κώδικας / τεστ που το καλύπτει | Αυτόματο | pms-test | Κατάσταση |
|---|---|---|---|---|---|
| T1 | Επιτυχής πληρωμή | `booking-payment-lifecycle`, `stripe-fulfillment` | PASS | **PASS** 7/12/2026 ([αποδείξεις](../qa/wave0/pms-test/T1/README.md)) | **VERIFIED** (pms-test, Stripe test: CR-2026-E07DFE1D, folio υπόλοιπο 0, ίδιο `pi_`) |
| T2 | Ακύρωση / «πίσω» | `booking-payment-lifecycle` | PASS | **PASS** 8/12/2026 ([αποδείξεις](../qa/wave0/pms-test/T2/README.md)) | **VERIFIED** (pms-test: μήνυμα «not charged», καμία κράτηση) |
| T3 | Αποτυχία κάρτας | `booking-payment-lifecycle` | PASS | **PASS** 8/12/2026 ([αποδείξεις](../qa/wave0/pms-test/T3/README.md)) | **VERIFIED** (pms-test: Stripe decline, καμία κράτηση) |
| T4 | Λήξη checkout | `booking-payment-lifecycle` | PASS | **PASS** 8/12/2026 ([αποδείξεις](../qa/wave0/pms-test/T4/README.md)) | **VERIFIED** (pms-test: λήξη στο Stripe, καμία κράτηση, δωμάτιο ελεύθερο) |
| T5 | Αργό webhook, `paid_no_room` | `booking-payment-lifecycle` | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1, Β2) |
| T6 | Επίλυση `paid_no_room`, μία επιστροφή | `booking-payment-lifecycle` | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1, Β2) |
| T7 | Διπλό webhook | `booking-payment-lifecycle` | PASS | NOT RUN | IMPLEMENTED · BLOCKED (Β1, Β2) |
| T8 | Ασύγχρονη πληρωμή | `booking-payment-lifecycle`, `stripe-options` | PASS | **PASS** 8/12/2026 ([αποδείξεις](../qa/wave0/pms-test/T8/README.md)) | **VERIFIED** (pms-test: 3-D Secure, κράτηση μετά την επιβεβαίωση) |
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
| R-PC1 | Έρευνα εξουσιοδοτημένων παρόχων σύγκρισης τιμών, ανανέωση κατά την αναζήτηση ή cache ≤ 15′ (max 60′), μόνο συγκρίσιμες τιμές | §7 | — (χωρίς συνδρομή χωρίς έγκριση) | IN_PROGRESS · RFQ [13](13-RFQ-OTA-PRICE-DATA.md) (δεν στάλθηκε) · adapter `lib/ota-rate-provider-core.ts` με κενό πάροχο (3b7720e, `ota-rate-provider` 6 τεστ) · BLOCKED: έγκριση αποστολής RFQ, γραπτές απαντήσεις, νομικός έλεγχος |
| R-FI1 | Financial Baseline 2025–2026 σε 7 μεγέθη | §13.1–13.2 | Δ2 | IN_PROGRESS · σύγκριση 2025↔2026 ανά μήνα στο `/pms/reports/economics` (d83cb0d). Λείπει: εκτέλεση σε προστατευμένο αντίγραφο πραγματικών δεδομένων (Δ2) |
| R-FI2 | `booking_economics` + συμφωνία με folio/πληρωμές/παραστατικά/OTA | §13.2 | — | IMPLEMENTED (μηχανή, d83cb0d, `booking-economics` 8 τεστ) · OPEN: συμφωνία με παραστατικά myDATA και τιμολόγια OTA (μόνο ανάγνωση, χωρίς αλλαγή στο myDATA) |
| R-AI1 | AI Commercial Manager, 8 ενότητες, κύκλος Observe→Learn, number grounding με μονάδα/περίοδο | §8 | R-FI2 | OPEN |
| R-SM1 | Social S1, S2, S3, S5 πριν από τη σεζόν | §9 | Δ38 | OPEN |
| R-CRM1 | Ενιαία ταυτότητα πελάτη (D-14) | §0Α #5 | — | OPEN |
| R-PA1 | Συνεργάτες D-B1…B7 + τεστ ασφάλειας/απομόνωσης/εξαργύρωσης/παραγγελιών/προμηθειών | §10 | Πιλότος παραγωγής: ξεχωριστή έγκριση | OPEN |
| R-UP1 | Ενιαίο upselling | §11 | D-15 | OPEN |
| R-BG1 | Beach Guide mobile, Safety Gate όχι μόνο από τον άνεμο | §12 | Άδεια δεδομένων (Δ37) για παραγωγή | OPEN |

## 2Β. M2b — σενάρια staging (Οδηγία §2)

Το M2b **δεν** είναι τελικά αποδεκτό. Γίνεται αποδεκτό μόνο αν **όλα** τα παρακάτω περάσουν στο pms-test με Stripe **test** και Channex **staging**, με αποδείξεις στο `docs/qa/m2b/` (στιγμιότυπα PMS, γεγονότα Stripe, αρχείο sync Channex, ερωτήματα βάσης). Κανένα σενάριο δεν τρέχει με πραγματική κάρτα ή πραγματικό OTA.

| ID | Σενάριο | Πώς γίνεται | Προστασία επισκέπτη (PASS) | Προστασία ξενοδοχείου (PASS) | Αυτόματη κάλυψη σήμερα | Κατάσταση |
|---|---|---|---|---|---|---|
| M2b-1 | Καθυστέρηση sync | Πληρωμή ξεκινά· η αποστολή διαθεσιμότητας στο Channex καθυστερεί (worker σταματημένος 10′) | Κρατά το δωμάτιο που πλήρωσε | Το Channex δείχνει 0 διαθέσιμα αμέσως μόλις ξαναρχίσει ο worker· read-back συμφωνεί | `concurrency-w0`, `channel-readback-d18-d19` | BLOCKED (Β1–Β3) |
| M2b-2 | Αποτυχία επικοινωνίας | Channex staging μη προσβάσιμο κατά την πληρωμή (λάθος host στο pms-test) | Η πληρωμή ολοκληρώνεται κανονικά | Συναγερμός sync· retry μέχρι επιτυχία· καμία σιωπηλή απώλεια | `channel-sync` (retry, warnings) | BLOCKED (Β1–Β3) |
| M2b-3 | Καθυστερημένο webhook | Stripe CLI: το `checkout.session.completed` στέλνεται μετά τη λήξη της δέσμευσης | Αν το δωμάτιο είναι ελεύθερο: κράτηση. Αν όχι: `paid_no_room`, μία επιστροφή, ενημέρωση | Ποτέ δύο κρατήσεις στο ίδιο δωμάτιο· ειδοποίηση προσωπικού μία φορά | `booking-payment-lifecycle` (late confirmation ×3) | BLOCKED (Β1, Β2) |
| M2b-4 | Σύγκρουση OTA με ενεργή πληρωμή | Κράτηση από Channex staging για το ίδιο δωμάτιο ενώ ο επισκέπτης είναι στη σελίδα Stripe | Ο επισκέπτης παίρνει άλλο ελεύθερο δωμάτιο του ίδιου τύπου, ή `paid_no_room` με επιστροφή | Η κράτηση OTA **ποτέ** δεν απορρίπτεται· παίρνει πρώτα δωμάτιο που δεν πληρώνεται | `concurrency-w0` (OTA προτιμά μη δεσμευμένο) | BLOCKED (Β1–Β3) |
| M2b-5 | Επαναφορά | Μετά τα 1–4: worker ξανά σε λειτουργία, reconciliation | Κάθε επισκέπτης: κράτηση **ή** επιστροφή, ποτέ τίποτα | Μηδέν διαφορές PMS ↔ Channex ↔ Stripe (reconciliation) | `reconcile`, `stripe-reconcile` | BLOCKED (Β1–Β3) |

## 3Β. Νέες εγγραφές (Οδηγία §8)

Πηγές: [10 · v2.1](10-MASTER-PLAN-2027-v2.1.md), [σχέδιο Social](../social-manager/IMPLEMENTATION-PLAN.md), [09C](09C-GAP-PRICING-AI-CRM-REVIEWS.md). Κάθε γραμμή θα αποκτήσει κώδικα, τεστ και σενάριο πιστοποίησης πριν γίνει IMPLEMENTED.

### Social S0–S8

| ID | Απαίτηση | Κριτήριο αποδοχής | Κώδικας / commit | Κατάσταση |
|---|---|---|---|---|
| S0 | Υποχρεωτικές διορθώσεις ασφάλειας (έγκριση καμπανιών από ιδιοκτήτη, όχι διπλές αποστολές, όχι review gating, `ai_auto_reply` κλειστό) | Τεστ C0.6 | C0.6 | IMPLEMENTED · αναμονή pms-test |
| S1 | Approval Center, AI gateway, audit, kill switch | Τίποτα δεν δημοσιεύεται χωρίς έγκριση ιδιοκτήτη· κάθε κλήση AI με όριο κόστους· διακόπτης που σταματά όλες τις δημοσιεύσεις | M-APPROVE, M-AIGW (e3e084e) | IN_PROGRESS · λείπει ενιαίος kill switch Social |
| S2 | Media Asset & Rights Management | Κάθε εικόνα με πηγή, δικαιώματα, λήξη· καμία δημοσίευση χωρίς δικαίωμα | — | OPEN |
| S3 | Revenue Intelligence & Direct Booking Booster | Καμπάνιες από κενά πληρότητας, μέτρηση σε κρατήσεις (με attribution) | — | OPEN (εξαρτάται από M-ECON, ATTR-1) |
| S4 | Meta Ads | Προετοιμασία χωρίς δαπάνη· καμία διαφήμιση χωρίς έγκριση και προϋπολογισμό | — | OPEN · καμία δαπάνη |
| S5 | AI Content Studio & ημερολόγιο | Κείμενα μόνο με πραγματικά στοιχεία (M-AICALL)· όχι μαζικά άρθρα AI | — | OPEN |
| S6 | Social Inbox, ελεγχόμενη αυτόματη απάντηση | Αυτόματη απάντηση μόνο σε εγκεκριμένα θέματα· όλα τα άλλα σε άνθρωπο | — | OPEN (μετά την έναρξη σεζόν) |
| S7 | Analytics & Owner Commercial Dashboard | Αποτέλεσμα ανά post σε κρατήσεις/έσοδα, όχι μόνο likes | — | OPEN |
| S8 | Τελική αποδοχή | S1–S7 στο pms-test με αποδείξεις | — | OPEN |

### Revenue Leakage L1–L10

| ID | Κανόνας | Υπάρχει σήμερα | Λείπει | Κατάσταση |
|---|---|---|---|---|
| L1 | Αναχώρηση με ανοιχτό υπόλοιπο | Αυτόματη χρέωση υπολοίπου, κολλημένα links (Reliability) | Εύρημα «έφυγε με υπόλοιπο» | PARTIAL |
| L2 | Extras / POS χωρίς folio | `reconcile-core` (POS, παραγγελίες, ακυρώσεις) | Late checkout χωρίς χρέωση | PARTIAL |
| L3 | Έκπτωση εκτός πολιτικής / χωρίς έγκριση | — | Έλεγχος τελικής τιμής έναντι ορίου | OPEN |
| L4 | Τιμή κάτω από όριο ή κάτω από καθαρό κόστος καναλιού | Server clamp τιμών (C0.4)· καθαρό ανά κανάλι (M-ECON) | Εύρημα ανά κράτηση | PARTIAL |
| L5 | Leads χωρίς απάντηση > Χ ώρες | — | Ταυτότητα lead (CRM-1) | OPEN |
| L6 | Προμήθεια OTA ≠ σύμβαση | Ποσοστά `channel_commissions`, σήμα COMMISSION_ASSUMED (M-ECON) | Σύγκριση με τιμολόγιο OTA | PARTIAL |
| L7 | PMS ↔ Channex διαφορά τιμής/διαθεσιμότητας | Read-back D-19, 400 ημέρες | Εμφάνιση ως εύρημα με ποσό | PARTIAL · αναμονή staging |
| L8 | No-show / ακύρωση εκτός προθεσμίας χωρίς χρέωση πολιτικής | — | Κανόνας + εύρημα | OPEN |
| L9 | Προμήθεια συνεργάτη επιβεβαιωμένη, όχι εισπραγμένη | `partner_orders.commission_cents` | Πίνακας εκκαθάρισης | OPEN |
| L10 | Αίτημα upsell χωρίς απόφαση πριν την ημερομηνία του | — | Κανόνας (μετά UP-1) | OPEN |

### Λοιπές περιοχές

| ID | Απαίτηση | Κριτήριο αποδοχής | Εξαρτάται από | Κατάσταση |
|---|---|---|---|---|
| GBP-1 | Google Business Profile / Free Booking Links: να μη χαθεί η προβολή στη μετάβαση Reseliva→Channex | Τεκμηρίωση Channex (C7) ή συνεργάτη· FBL ενεργά πριν το cutover· έλεγχος τιμής στο Google = τιμή site | R-CH1 (C7), Δ14 | BLOCKED (κλειδί staging, απάντηση C7) |
| CONV-1 | Booking Engine Conversion | Funnel ανά βήμα (αναζήτηση → δωμάτιο → στοιχεία → πληρωμή → κράτηση) χωρίς cookies παρακολούθησης· λόγος εγκατάλειψης από τα δικά μας γεγονότα (D-20) | ATTR-1 | OPEN |
| ATTR-1 | Marketing Attribution | `cid` / UTM / `offer_id` / `lead_id` από `booking_sessions` σε `bookings`· χωρίς tracking/remarketing χωρίς νομική έγκριση | — | OPEN |
| REP-1 | Reputation Management | Εισαγωγή κριτικών, απάντηση μόνο με έγκριση, **όχι** review gating | S0 | OPEN |
| CPS-1 | Channel Pricing Safety | Καμία τιμή OTA κάτω από όριο/καθαρό κόστος· όχι διπλό markup (D-22)· read-back μετά από κάθε αλλαγή· ιστορικό | R-CH1, R-CH3, R-CH4 | OPEN |
| CRM-1 | CRM / Guest Identity (D-14) | Μία ταυτότητα ανά πελάτη με έλεγχο συγχώνευσης από άνθρωπο· καμία LTV πριν από αυτό· συναίνεση marketing ανά κανάλι | — | IMPLEMENTED v1 (`lib/guest-identity-core.ts`, /pms/guests/identities, tests/guest-identity 5/5): ίδιο πραγματικό e-mail = ίδιος· διευθύνσεις relay OTA ποτέ· τηλέφωνο / όνομα+χώρα μόνο πρόταση· «διαφορετικοί» υπερισχύει· η συναίνεση μένει ανά e-mail. Πιστοποίηση: σε pms-test |

### Beach & Weather Guide (§12)

| ID | Απαίτηση | Κριτήριο αποδοχής | Κατάσταση |
|---|---|---|---|
| BG-1 | Κοινή βάση 20 παραλιών Πάρου, επαληθευμένη από προσωπικό | Κάθε παραλία: έκθεση σε ανέμους, παροχές, πρόσβαση, ημερομηνία επαλήθευσης | OPEN |
| BG-2 | Weather & Marine Engine με υποχρεωτικές πηγές | Κάθε τιμή με πηγή και ώρα· παλιά/ακατάλληλα δεδομένα → «μη διαθέσιμο» (RT-15) | OPEN · εμπορική άδεια Open-Meteo (Δ37) |
| BG-3 | Safety Gate: ποτέ μόνο από τον άνεμο | Ύψος και περίοδος κύματος, swell, ρεύματα όπου υπάρχουν, επίσημες προειδοποιήσεις (ΕΜΥ/METEOALARM)· με προειδοποίηση ή κύμα πάνω από όριο η παραλία **δεν** προτείνεται για κολύμπι, σε 6 γλώσσες | OPEN |
| BG-4 | Σενάρια ασφάλειας κολύμβησης | Δοκιμές: (α) ισχυρός Β άνεμος + προειδοποίηση → μόνο προστατευμένες, με προειδοποίηση· (β) προστατευμένη από άνεμο αλλά swell από άλλη κατεύθυνση → **όχι** κολύμπι· (γ) χωρίς δεδομένα κύματος → «μη διαθέσιμο»· (δ) λήξη προειδοποίησης → επαναφορά μόνο με νέα δεδομένα | OPEN |
| BG-5 | Κατάταξη ανά ώρα | Η κατάταξη δεν ξεπερνά ποτέ το Safety Gate | OPEN |
| BG-6 | Καμία επινόηση από AI | Το AI γράφει κείμενο μόνο από τα δεδομένα· αριθμοί μόνο από την engine | OPEN |
| BG-7 | 6 γλώσσες | Ανθρώπινος έλεγχος μεταφράσεων ασφάλειας | OPEN |
| BG-8 | Mobile PWA + QR handoff | Καμία προσωπική πληροφορία στο QR | OPEN |
| BG-9 | Ανεξαρτησία | Πίνακες `destination_*`, δικός worker, δικός διακόπτης· με τον διακόπτη κλειστό καμία επίπτωση σε PMS/TV | OPEN |
| BG-10 | TV | **Μόνο** με ξεχωριστή έγκριση και πλήρη κύκλο πιστοποίησης TV· καμία αλλαγή στην Corali TV σήμερα | HOLD (Οδηγία §10) |

### Ανεξάρτητος έλεγχος f9eb4ca..HEAD (Οδηγία §8)

Αναλυτικά: [16 · Release manifest](16-RELEASE-MANIFEST.md) §1. Κάθε εύρημα έκλεισε με κώδικα + τεστ στην ίδια παράδοση.

| ID | Εύρημα | Κατάσταση |
|---|---|---|
| RV-1 | Μπλοκάρισμα AI χωρίς ειδοποίηση 100 % | FIXED (ai-gateway «review §5-1») |
| RV-2 | Αποτυχημένες κλήσεις χρεώνονταν στο μέγιστο | FIXED (ai-gateway «review §5-2») |
| RV-3 | Προσφορά συνεργάτη: αντιστροφή απόφασης από το Κέντρο Εγκρίσεων | FIXED (approval-center) |
| RV-4 | Αναπαραγωγή στιγμιότυπου αγνοούσε Collected/Outstanding | FIXED (economics-ledger) |
| RV-5 | Αρνητική προμήθεια | FIXED |
| RV-6 | Απόφαση κολλημένη σε «executing» | FIXED (Αποδέσμευση από owner/admin, ελέγχει την ενότητα) |
| RV-7 | Αναδρομική έκδοση παράλληλα με κλείδωμα μήνα | FIXED (advisory lock + ενιαία συναλλαγή) |
| RV-8 | Ασυνέπεια προμήθειας μεταξύ των δύο μηχανών | FIXED |
| RV-9 | Όρια μήνα σε UTC | FIXED (ώρα Ελλάδας) |
| RV-10 | Κράτηση χωρίς folio και χωρίς υπόλοιπο σε παλιό μήνα | OBSERVATION — δεν βρέθηκε διαδρομή που την παράγει· επανέλεγχος στο pms-test (σύγκριση με λογιστήριο) |
| RV-11 | Σειρά κλειδωμάτων δωματίου/κράτησης (deadlock → ακύρωση, όχι αλλοίωση) | OBSERVATION — καμία αλλοίωση δεδομένων· επανέλεγχος στο M2b |
| RV-12 | Grounding: τιμές «ανά βράδυ» χωρίς € | FIXED (ai-grounding «review §8-12»)· ποσά ολογράφως: εκτός v1 |

## 3Γ. Διορθώσεις ασυνεπειών του Master Plan (χωρίς νέο Master Plan)

Το [10 · v2.1](10-MASTER-PLAN-2027-v2.1.md) διαβάζεται **με τις διορθώσεις αυτού του πίνακα**. Όπου διαφωνούν, ισχύει αυτός ο πίνακας.

| # | Θέμα | Τι έλεγε / πού | Τι ισχύει |
|---|---|---|---|
| ΑΣ-1 | Μετάβαση Reseliva→Channex | §6.2 και χρονοδιάγραμμα: «M5 μετάβαση παραγωγής 1–20 Φεβ.» | Η πραγματική μετάβαση είναι **HOLD** (Οδηγία §5). Επιτρέπονται μόνο: Capability Report, Migration Inventory (μόνο ανάγνωση), πρόβα στο staging. Το cutover χρειάζεται ξεχωριστή έγκριση. |
| ΑΣ-2 | Ορίζοντας απόδειξης διαθεσιμότητας | D-21: «≤ 60 μέρες» | 400 ημέρες από σήμερα, read-back σε παράθυρα 100 ημερών (4b02d26). Τα 60 είναι **άλλο** όριο: μέγιστη διάρκεια **διαμονής** (60 νύχτες) στη μηχανή κρατήσεων — όχι πόσο νωρίτερα γίνεται η κράτηση. |
| ΑΣ-3 | Οικονομική συμφωνία (reconciliation) | «7 μεγέθη με συμφωνία folio/πληρωμών/παραστατικών/OTA» σαν ένα βήμα | Δύο βήματα: (α) μηχανή M-ECON από folio + Stripe — IMPLEMENTED· (β) συμφωνία με myDATA και τιμολόγια OTA — OPEN, μόνο ανάγνωση, χωρίς αλλαγή στο myDATA (Οδηγία §10). |
| ΑΣ-4 | Σύγκριση τιμών | §7: «πηγή τιμών OTA στάδιο 1» χωρίς όρο αδειών | Τιμή OTA εμφανίζεται μόνο από πάροχο με γραπτώς τεκμηριωμένη πηγή και δικαίωμα προβολής, εγκεκριμένο από τον ιδιοκτήτη μετά από νομικό έλεγχο· ≤ 60′· μόνο συγκρίσιμη (adapter, 3b7720e). Μέχρι τότε: καμία τιμή OTA. Καμία συλλογή τιμών από εμάς. |
| ΑΣ-5 | Ασφάλεια κολύμβησης | §12: περιγραφή με έμφαση στην προστασία από άνεμο | BG-3/BG-4: η ασφάλεια **ποτέ** μόνο από τον άνεμο· σενάρια (α)–(δ) υποχρεωτικά. |
| ΑΣ-6 | Όριο κόστους AI | §17: «€50/μήνα, ειδοποιήσεις 50/80/100%» | Το gateway μετρά σε USD (νόμισμα χρέωσης Anthropic) με ένα όριο προειδοποίησης· 50/80/100% και ένδειξη € είναι OPEN (M-AIGW). Το κόστος είναι εκτίμηση από τον τιμοκατάλογο· το τιμολόγιο είναι η αλήθεια. |
| ΑΣ-7 | Τοποθεσία στο RFQ | — | Το ξενοδοχείο είναι στην Πάρο (το πρώτο πρόχειρο του 13 έγραφε λάθος περιοχή· διορθώθηκε πριν από οποιαδήποτε αποστολή). |

## 4. Κοινοί μηχανισμοί

| ID | Μηχανισμός | Χρησιμοποιείται από | Κατάσταση |
|---|---|---|---|
| M-RATES | `lib/commercial/rates.ts`: μία τιμή, μία πληρότητα | Pricing AI, suggestions, αναφορές, assistant | IMPLEMENTED |
| M-GATE | `lib/booking-gate-core.ts`: φραγή booking engine | checkout, availability, αλλαγή ημερομηνιών, widget | IMPLEMENTED |
| M-HOLD | `scripts/room-hold-core.mjs`: ένα κλείδωμα, ένας κανόνας «δωμάτιο πιασμένο» | checkout, OTA import, ρεσεψιόν, αλλαγή ημερομηνιών, late checkout | IMPLEMENTED (f9eb4ca) |
| M-ECON | `lib/booking-economics-core.ts` (υπολογισμός, όχι πίνακας· καμία εγγραφή) | Οικονομικά, AI CM, Channel Pricing | IMPLEMENTED (d83cb0d) |
| M-APPROVE | Ενιαίο Approval Center `/pms/approvals` (μόνο προβολή· η έγκριση μένει σε κάθε ενότητα) | Βοηθός, Social, καμπάνιες, συνεργάτες, πληρωμές χωρίς δωμάτιο | IMPLEMENTED (e3e084e, `approval-center` 2 τεστ). Λείπει: προτάσεις τιμών / AI CM όταν υπάρξουν |
| M-AIGW | AI Gateway `scripts/ai-gateway-core.mjs` + `lib/ai-gateway.ts`: κάθε κλήση Claude ελέγχεται με το μηνιαίο όριο πριν σταλεί και καταγράφεται μετά | Βοηθοί PMS/επισκέπτη/TV, μετάφραση, pricing AI, φωνή, πρόχειρα μηνυμάτων, sales advisor | IMPLEMENTED (e3e084e, `ai-gateway` 5 τεστ). Βλ. ΑΣ-6 |
| M-AICALL | `ai/call` με number grounding (πάνω στο M-AIGW) (τιμή, μονάδα, περίοδος, πλαίσιο) | AI CM, Social, chat | OPEN |

## 5. Συντονισμός migrations

- Το σχήμα (`server/postgres-schema.sql`) αλλάζει μόνο προσθετικά και idempotent.
- Κάθε νέος πίνακας/στήλη γράφεται εδώ με το commit του πριν από τη συγχώνευση.
- Κύμα 0: **καμία** αλλαγή σχήματος.
- §7 AI Gateway (e3e084e): **νέοι** πίνακες `ai_usage`, `ai_budget` (μόνο προσθήκη, idempotent· καμία αλλαγή σε υπάρχοντα πίνακα — `v207-migration-compat` ελέγχει ακριβώς 17 προσθετικές εντολές). Δεν είναι μέρος του Κύματος 0.
