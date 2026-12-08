# T2 — Ακύρωση / «πίσω» από την πληρωμή (pms-test, Stripe test mode) — **PASS**

| | |
|---|---|
| Ημερομηνία | 7–8/12/2026 |
| Περιβάλλον | booking-test / pms-test, πακέτο `55608c4a` (commit `9da2a97`), Stripe sandbox «Test mode» |
| Ενέργεια | Έναρξη πληρωμής, «←» στη σελίδα του Stripe χωρίς πληρωμή |

| Αναμενόμενο (οδηγός 15 §7) | Αποτέλεσμα | Απόδειξη |
|---|---|---|
| Μήνυμα ότι δεν έγινε χρέωση | «The payment was cancelled and you were not charged. The room is available again; you can try once more.» + «New search» | `1-booking-test-cancel-message.png` |
| Καμία κράτηση | Η λίστα Κρατήσεων έμεινε 8 εγγραφές (καμία νέα· η μόνη μελλοντική είναι η CR-2026-E07DFE1D του T1) | `2-pms-bookings-unchanged.png` |
| Το δωμάτιο ελευθερώνεται | Το μήνυμα προκύπτει από `cancelCheckout` (κλείσιμο του Stripe Checkout, μετά αποδέσμευση)· η κατάσταση «cancelled» επιστρέφεται μόνο μετά την αποδέσμευση | ίδιο |

## SHA-256
```
b0562d5a474bd41e3b099b748809dd3e339712cc9dacf98cbd0640a505b7b420  1-booking-test-cancel-message.png
21427b65f00b7ffb48a362f3bd8a8701ccf277b7738222e97106d3fb5d7245d1  2-pms-bookings-unchanged.png
```
