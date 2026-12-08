# T4 — Λήξη checkout (pms-test, Stripe test mode) — **σε εξέλιξη** (λείπει η πλευρά PMS)

| | |
|---|---|
| Ημερομηνία | 8/12/2026 |
| Περιβάλλον | booking-test / pms-test, Stripe sandbox «Test mode» |
| Οδηγός 15 | «Ανοίγετε checkout και περιμένετε να λήξει» → «Το δωμάτιο ελευθερώνεται· καμία κράτηση» |

## Πλευρά Stripe — OK

`1-stripe-events-expired-and-3ds.png` (Workbench → Events, 8/12/2026):

| Ώρα (EET) | Event | Ερμηνεία |
|---|---|---|
| 11:09:30 | `checkout.session.expired` (`evt_1UkKOsCXwhXZHr8GHbcJN8Ts`), Source **Automatic**, `amount_total` 10000 | **T4**: το checkout έμεινε ανοιχτό και έληξε μόνο του (το `expires_at` ορίζεται 31′ μετά τη δημιουργία) — χωρίς χρέωση |
| 10:43:46 → 10:43:58 | `payment_intent.created` → `payment_intent.requires_action` → `charge.succeeded` / `payment_intent.succeeded` → `checkout.session.completed`, EUR 100,00 (`pi_3UkJzyCXwhXZHr8G1Qyh5voz`) | **T8** (3-D Secure): η πληρωμή ζήτησε επιβεβαίωση και ολοκληρώθηκε μετά — βλ. `../T8/` |
| 10:29:35 → 10:31:38 | `charge.failed` / `payment_intent.payment_failed` EUR 200 → `payment_intent.canceled` + `checkout.session.expired` | **T3** (απόρριψη κάρτας) και κατόπιν λήξη της συνεδρίας από τον PMS όταν ο επισκέπτης την εγκατέλειψε — συμφωνεί με το `../T3/` |

## Πλευρά PMS — εκκρεμεί

- [ ] Κρατήσεις pms-test: **καμία** νέα κράτηση για τη συνεδρία που έληξε
- [ ] Διαθεσιμότητα των ίδιων ημερομηνιών: το δωμάτιο ξανά διαθέσιμο

Μόλις έρθουν τα στιγμιότυπα, το T4 γίνεται PASS.

## SHA-256

```
3f55b14359732c746d864441d617fcf769ae112de2b6fe23a0aacde2fa5da344  1-stripe-events-expired-and-3ds.png
```
