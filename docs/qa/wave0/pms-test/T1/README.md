# T1 — Επιτυχής πληρωμή (pms-test, Stripe test mode) — **PASS**

| | |
|---|---|
| Ημερομηνία | 7/12/2026, ~18:00 (EET) |
| Περιβάλλον | booking-test / pms-test, πακέτο `55608c4a` (commit `9da2a97`), Stripe sandbox «Test mode» |
| Ποιος | Ιδιοκτήτης (κράτηση και στιγμιότυπα), επαλήθευση στο chat |
| Κάρτα | `4242 4242 4242 4242` (Stripe test) — καμία πραγματική συναλλαγή |
| Κράτηση | `CR-2026-E07DFE1D` (δοκιμαστικός επισκέπτης «τεσυ τεστ»), 8/12 → 10/12/2026, 2 νύχτες, δωμάτιο 113, κανάλι direct, 2 ενήλικες |

## Αναμενόμενο (οδηγός 15, §7) και αποτέλεσμα

| Αναμενόμενο | Αποτέλεσμα | Απόδειξη |
|---|---|---|
| Σελίδα επιβεβαίωσης | «Your booking is complete!» με αριθμό CR-2026-E07DFE1D | στιγμιότυπο του ιδιοκτήτη στο chat (booking-test) |
| Κράτηση στο PMS-test | «Επιβεβαιωμένη», 200,00 € | `1-pms-bookings-list.png`, `2-pms-booking-details.png` |
| Folio με πληρωμή | Διαμονή 200,00 € (2 × 100,00), πληρωμές 200,00 €, **υπόλοιπο 0,00 €**· κίνηση «Stripe online `pi_3Uk4KwCXwhXZHr8G1YxzUOoj#1`», Stripe, −200,00 €, 7/12/2026 6:00:24 μ.μ. | `3-pms-folio-summary.png`, `4-pms-folio-movements.png` |
| Πληρωμή στο Stripe | `payment_intent.created` / `charge.succeeded` / `payment_intent.succeeded` 6:00:22, `checkout.session.completed` 6:00:23, EUR 200.00, `amount_refunded: 0` | `5-stripe-test-events.png` |

Συμφωνία: το `payment_intent` του folio (`pi_3Uk4KwCXwhXZHr8G1YxzUOoj`) είναι το ίδιο με το Stripe· το ποσό (200,00 €) ίδιο με την αξία της κράτησης· μία μόνο κίνηση πληρωμής (καμία διπλή).

## Σημειώσεις

- Κανένα email δεν στάλθηκε (το test δεν έχει αποστολή email) — σωστό.
- Η καταχώριση στο folio γίνεται από τον κοινό κώδικα εκπλήρωσης (webhook ή σελίδα επιστροφής, ό,τι φτάσει πρώτο, `ON CONFLICT DO NOTHING`). Η παράδοση του webhook με **200** στο Stripe → Webhooks → Event deliveries είναι συμπληρωματική απόδειξη· ζητήθηκε από τον ιδιοκτήτη και επανελέγχεται στα T5–T7 (webhook με Stripe CLI).

## Επανέλεγχος με το πακέτο `9c246d3f` (8/12/2026)

Νέα σελίδα αποτελέσματος `/book/result`: κράτηση `CR-2026-B4F3D9F0` (δοκιμαστικός «TES5»), 15 → 17/12/2026, 2 νύχτες, 2 ενήλικες, 1 δωμάτιο, κάρτα `4242…`. Η σελίδα δείχνει «Thank you, TES5!», αριθμό κράτησης, διαμονή, «Paid €200.00», «Total €200.00», κουμπιά «My booking» / «Back to the website» — `6-result-page-pkg-9c246d3f.png`.

## SHA-256 αποδείξεων

```
8c807b9c1c398cfdc6bef0167136080309460eaf6f95d707264c780992f55535  1-pms-bookings-list.png
1b2d0e0f3e8fefb70deedf78203253ac368b1f15954cb39502266090ea09e33d  2-pms-booking-details.png
c8252d61058cf2107e05753d664e1b7325a05f45fbe837b9cf70bf8e406dd8f9  3-pms-folio-summary.png
ef7d7fb62ea505280e4ccaa522432e69aa0531c48b1e165cbf36ae4a75a51831  4-pms-folio-movements.png
a7e1ab46d779eb79530e4af16091ee8d08167e4d699437c29dfe46b7c79405f3  5-stripe-test-events.png
5b6fe8daa4ea8a6884e6e12d48842a960e7bdbbd689808158b6155c42a7e852b  6-result-page-pkg-9c246d3f.png
```
