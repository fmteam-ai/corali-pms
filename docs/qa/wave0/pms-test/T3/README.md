# T3 — Αποτυχία κάρτας (pms-test, Stripe test mode) — **PASS**

| | |
|---|---|
| Ημερομηνία | 8/12/2026 |
| Περιβάλλον | booking-test / pms-test, πακέτο `55608c4a` (commit `9da2a97`), Stripe sandbox «Test mode» |
| Κάρτα | `4000 0000 0000 0002` (Stripe test: «generic decline») |

| Αναμενόμενο (οδηγός 15 §7) | Αποτέλεσμα | Απόδειξη |
|---|---|---|
| Μήνυμα αποτυχίας | Stripe: «Your card was declined. Try another payment method or card.» · €200.00 · καμία χρέωση | `1-stripe-card-declined.png` |
| Καμία κράτηση | Η λίστα Κρατήσεων έμεινε 8 εγγραφές | `3-pms-bookings-unchanged.png` |

## Σημείωση: ημερομηνίες 8–10/12

Η σελίδα πληρωμής ήταν για 8–10/12, όπου το 113 είναι ήδη κλεισμένο (T1). Ελέγχθηκε: ο τύπος «test» έχει **τρία** ενεργά
δωμάτια (113, T998, T999 — `2-pms-rooms-type-test.png`), άρα η διαθεσιμότητα ήταν σωστή (ελεύθερα T998/T999). Ο κανόνας
διαθεσιμότητας (`lib/public-rate.ts`) και ο κανόνας κράτησης δωματίου πριν από το Stripe (`scripts/room-hold-core.mjs`)
είναι ο ίδιος. Το «γεμάτο ξενοδοχείο» (και τα τρία δωμάτια) ελέγχεται σε ξεχωριστό σενάριο.

## SHA-256
```
77b240b70edbe31cde3ac3579dff554608d6b528bdbe9cd5d4007688e086b83c  1-stripe-card-declined.png
b71650a1903dcb7e29ba35eceae03bfa988b3b3edf4ae78370314a1ddbdec098  2-pms-rooms-type-test.png
21427b65f00b7ffb48a362f3bd8a8701ccf277b7738222e97106d3fb5d7245d1  3-pms-bookings-unchanged.png
```
