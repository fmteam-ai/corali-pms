# T4 — Λήξη checkout (pms-test, Stripe test mode) — **PASS**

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

## Πλευρά PMS — OK

- [x] Κρατήσεις pms-test: **καμία** νέα κράτηση για τη συνεδρία που έληξε — 9 εγγραφές, η μόνη νέα είναι η πληρωμένη T8 (στιγμιότυπο του ιδιοκτήτη, 8/12/2026)
- [x] Διαθεσιμότητα: αναζήτηση 15→16/12 στο booking-test πρέπει να δείχνει **2** διαθέσιμα δωμάτια «test» (3 μείον το T998 της T8)· αν η κράτηση-αναμονή του T4 δεν είχε απελευθερωθεί θα έδειχνε 1. **Αποτέλεσμα: «test — 2 available · 1 nights», 100,00 €** (`2-booking-test-availability-15-16-12.png`)

Συμπέρασμα: η συνεδρία που έληξε δεν άφησε κράτηση ούτε δεσμευμένο δωμάτιο.

## SHA-256

```
3f55b14359732c746d864441d617fcf769ae112de2b6fe23a0aacde2fa5da344  1-stripe-events-expired-and-3ds.png
e1df38e7f2b69f3599445a0db1acbf2456cf6cfc4291d8e9d3b88d0997831d0c  2-booking-test-availability-15-16-12.png
```
