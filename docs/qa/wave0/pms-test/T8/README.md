# T8 — Πληρωμή με 3-D Secure (pms-test, Stripe test mode) — **PASS**

| | |
|---|---|
| Ημερομηνία | 8/12/2026, 10:43 (EET) |
| Περιβάλλον | booking-test / pms-test, Stripe sandbox «Test mode» |
| Κάρτα | `4000 0027 6000 3184` (Stripe test, 3-D Secure) → «Complete» |
| Κράτηση | `CR-2026-16870B34` («geo gepo», δοκιμαστικός), 15/12 → 16/12/2026, δωμάτιο T998 (τύπος test), direct, 100,00 € |

| Αναμενόμενο (οδηγός 15) | Αποτέλεσμα | Απόδειξη |
|---|---|---|
| Η πληρωμή ζητά επιβεβαίωση | `payment_intent.requires_action` 10:43:46 (`pi_3UkJzyCXwhXZHr8G1Qyh5voz`, EUR 100,00) | `../T4/1-stripe-events-expired-and-3ds.png` |
| Κράτηση **μετά** την επιβεβαίωση | `payment_intent.succeeded` / `charge.succeeded` / `checkout.session.completed` 10:43:58 · σελίδα «Your booking is complete! … CR-2026-16870B34» | ίδιο στιγμιότυπο · `1-booking-test-confirmation.png` |
| Κράτηση στο PMS-test | «Επιβεβαιωμένη», 100,00 € — ίδιο ποσό με το Stripe· 9 εγγραφές συνολικά (8 πριν + αυτή), καμία διπλή | στιγμιότυπο λίστας κρατήσεων του ιδιοκτήτη στο chat (8/12/2026) |

## SHA-256

```
935dc09710d421c80ce9aad7760b2d7fab6ee684a29861335a45c69aab43b28d  1-booking-test-confirmation.png
3f55b14359732c746d864441d617fcf769ae112de2b6fe23a0aacde2fa5da344  ../T4/1-stripe-events-expired-and-3ds.png
```
