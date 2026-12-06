# Οδηγός πιστοποίησης στο pms-test (Οδηγία 2027 §2)

Ένας οδηγός για όλα: εγκατάσταση πακέτου, Stripe σε **test mode**, Stripe test webhook, Channex **staging**, ρυθμίσεις, έλεγχος ότι **δεν** υπάρχουν κλειδιά παραγωγής, σενάρια T1–T28 και M2b-1…5, χειροκίνητο T20.

**Κανόνες ασφαλείας (ισχύουν παντού):**
- Όλα γίνονται **μόνο** στο `pms-test.hotelcorali.gr` / `booking-test.hotelcorali.gr` (φάκελος `apps-test`). Η παραγωγή (v206) **δεν** αγγίζεται.
- **Κανένα κλειδί, κωδικός ή token στο chat.** Τα κλειδιά μπαίνουν μόνο στο PMS-test (Συνδέσεις) από εσάς.
- Ποτέ πραγματική κάρτα. Ποτέ πραγματικό OTA. Ποτέ `INSTALL-TEST-ENV.sh`. Ποτέ αρχεία `corali-web-installer-*`.
- Τηλεοράσεις, κλιματιστικά και myDATA: **καμία** ενέργεια σε αυτά τα σενάρια.

---

## 1. Εγκατάσταση του πακέτου

Ακολουθήστε τον οδηγό `docs/V207-TEST-ENV-INSTALL.md` («Εύκολη εγκατάσταση: 2 αρχεία και 1 εντολή»). Το πακέτο, το SHA-256 και η εντολή είναι στο `docs/commercial-2027/16-RELEASE-MANIFEST.md`.

Πριν: πάρτε αντίγραφο της βάσης **test** (ο βοηθός το κάνει μόνος του και τυπώνει την εντολή επαναφοράς — κρατήστε τη).

Μετά, στείλτε μου την έξοδο των ελέγχων του §3 του οδηγού εγκατάστασης.

## 2. Stripe σε test mode

1. Στο Stripe Dashboard ανάψτε τον διακόπτη **«Test mode»** (πάνω δεξιά). Η σελίδα γίνεται πορτοκαλί.
2. **Developers → API keys**: αντιγράψτε το **Secret key** που αρχίζει από `sk_test_` και το **Publishable key** που αρχίζει από `pk_test_`.
3. Στο **pms-test** → **Συνδέσεις → Stripe**: επικολλήστε τα δύο κλειδιά → Αποθήκευση.
   - Αν κατά λάθος βάλετε κλειδί `sk_live_`, το pms-test το **απορρίπτει** («μόνο test κλειδιά σε περιβάλλον δοκιμών»).
4. **Μην** τα γράψετε στο `runtime.env` του test: ο έλεγχος του βοηθού το απαγορεύει (καμία ενσωμάτωση στο runtime.env).

## 3. Stripe test webhook

1. Stripe Dashboard (σε **Test mode**) → **Developers → Webhooks → Add endpoint**.
2. URL: `https://booking-test.hotelcorali.gr/api/webhooks/stripe`
3. Events (μόνο αυτά τα 4):
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `checkout.session.expired`
4. Αποθήκευση → **Signing secret** (αρχίζει από `whsec_`) → Reveal → αντιγραφή.
5. pms-test → Συνδέσεις → Stripe → πεδίο **Webhook secret** → επικόλληση → Αποθήκευση.
6. Δοκιμή: στο Stripe → το endpoint → «Send test webhook» → `checkout.session.expired`. Στο Stripe πρέπει να δείξει **200**.

## 4. Channex staging

1. Λογαριασμός στο **https://staging.channex.io**. Είναι **ξεχωριστός** από τον πραγματικό (`secure.channex.io`). Αν δεν έχετε, κάντε νέα εγγραφή εκεί.
2. Στο staging: δημιουργήστε **δοκιμαστικό** κατάλυμα με τους ίδιους τύπους δωματίων (π.χ. Δίκλινο, Τρίκλινο) και 1 rate plan ανά τύπο.
3. Staging → Profile → **API key** → δημιουργία → αντιγραφή.
4. pms-test → **Συνδέσεις → Channel Manager (Channex)**:
   - Environment: **staging**
   - Property id: το id του δοκιμαστικού καταλύματος (από τη διεύθυνση της σελίδας του στο staging)
   - API key: επικόλληση → Αποθήκευση → «Έλεγχος σύνδεσης».
5. Το pms-test δείχνει τη **διεύθυνση webhook**. Στο staging → Webhooks → νέο → επικολλήστε αυτή τη διεύθυνση, events: booking (new / modification / cancellation).
6. Στο pms-test → Συνδέσεις → Channex → «Έλεγχος σύνδεσης»: πρέπει να δείξει τους τύπους δωματίων και τα rate plans του staging. Αν κάποιος τύπος λείπει, στείλτε μου την έξοδο του ελέγχου (χωρίς κλειδιά).

## 5. Οι ρυθμίσεις (`runtime.env`) του test — ακριβώς

Δύο αρχεία: `/home/corali/apps-test/corali-pms/runtime.env` και `/home/corali/apps-test/corali-booking/runtime.env`. Τα γράφει ο βοηθός εγκατάστασης· εσείς **μόνο ελέγχετε**.

| Ρύθμιση | Τιμή στο test | Σημείωση |
|---|---|---|
| `DATABASE_URL` | η βάση **test** (το όνομα περιέχει «test») με **δικό της** χρήστη | ποτέ η βάση ή ο χρήστης της παραγωγής |
| `PMS_ORIGIN` | `https://pms-test.hotelcorali.gr` | |
| `BOOKING_ORIGIN` | `https://booking-test.hotelcorali.gr` | |
| `PMS_OWNER_ID` | περιέχει «test» (π.χ. `hotel-corali-test`) | ποτέ `hotel-corali` |
| `APP_ROLE` | `pms` / `booking` (ένα ανά αρχείο) | |
| `PUBLIC_BOOKING_MODE` | `open` | μόνο στο test, για T1–T8 |
| `SESSION_SECRET`, `PMS_DOCUMENT_KEY`, `CRON_SECRET` | νέα, ≥ 32 χαρακτήρες, **διαφορετικά** από την παραγωγή | |
| `CHANNEX_BASE_URL` | **κενό** ή `https://staging.channex.io` | ποτέ `secure.channex.io` |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | **δεν υπάρχουν** | τα κλειδιά Stripe test μπαίνουν από τις Συνδέσεις |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, SMTP, WhatsApp, myDATA, Tuya, Omada, Shelly | **δεν υπάρχουν** | καμία άλλη ενσωμάτωση στο test |

## 6. Έλεγχος: κανένα κλειδί παραγωγής στο test

Τρεις εντολές (σε root shell). Τυπώνουν **μόνο** το είδος κάθε κλειδιού (test / live / υπάρχει / δεν υπάρχει), **ποτέ** την τιμή του. Στείλτε μου την έξοδο.

1. Τα δύο `runtime.env` (καμία ενσωμάτωση, νέα μυστικά, κανένας Channex παραγωγής). Αναμένεται `OK` δύο φορές:

```bash
for f in /home/corali/apps-test/corali-pms/runtime.env /home/corali/apps-test/corali-booking/runtime.env; do setsid -w runuser -u corali -- env -i PATH=/opt/cpanel/ea-nodejs22/bin:/usr/bin:/bin node /home/corali/apps-test/corali-pms/scripts/test-env-check.mjs envfile $f /home/corali/apps/corali-pms/runtime.env /home/corali/apps/corali-booking/runtime.env </dev/null && echo "OK $f"; done
```

2. Η βάση είναι η βάση test. Αναμένεται `test database OK`:

```bash
setsid -w runuser -u corali -- env -i PATH=/opt/cpanel/ea-nodejs22/bin:/usr/bin:/bin node --env-file=/home/corali/apps-test/corali-pms/runtime.env /home/corali/apps-test/corali-pms/scripts/test-env-check.mjs database </dev/null
```

3. **Νέο:** τα κλειδιά που αποθηκεύσατε στις Συνδέσεις του test. Αναμένεται π.χ. `stripe: secret key test, publishable key test, webhook secret set` · `channelManager: environment staging, api key set` · `credentials OK`:

```bash
setsid -w runuser -u corali -- env -i PATH=/opt/cpanel/ea-nodejs22/bin:/usr/bin:/bin node --env-file=/home/corali/apps-test/corali-pms/runtime.env /home/corali/apps-test/corali-pms/scripts/test-env-check.mjs credentials </dev/null
```

Αν γράψει `LIVE key`, `STAGING` ή `no external integrations`, **σταματάμε** και διορθώνουμε πριν από οποιοδήποτε σενάριο.

## 7. Σενάρια T1–T28 (Κύμα 0)

Για κάθε σενάριο: στιγμιότυπο οθόνης + ώρα. Αποθήκευση στο `docs/qa/wave0/pms-test/` (σας στέλνω φάκελο-πρότυπο). PASS μόνο με απόδειξη από το pms-test — όχι από emulator ή μόνο από «HTTP 200».

| # | Τι κάνετε | Τι πρέπει να δείτε |
|---|---|---|
| T1 | Κράτηση στο booking-test, κάρτα `4242 4242 4242 4242`, οποιαδήποτε μελλοντική ημερομηνία, CVC 123 | Σελίδα επιβεβαίωσης· κράτηση στο PMS-test· folio με πληρωμή |
| T2 | Ξεκινάτε πληρωμή και πατάτε «πίσω» | Καμία κράτηση· το δωμάτιο ελευθερώνεται |
| T3 | Κάρτα `4000 0000 0000 0002` (απόρριψη) | Μήνυμα αποτυχίας· καμία κράτηση |
| T4 | Ανοίγετε checkout και περιμένετε να λήξει (ή «expire» από Stripe) | Το δωμάτιο ελευθερώνεται· καμία κράτηση |
| T5–T7 | Τα τρέχω εγώ με το Stripe CLI σε test (καθυστερημένο / διπλό webhook) με δική σας παρουσία | Ποτέ δύο κρατήσεις· μία επιστροφή όπου χρειάζεται |
| T8 | Κάρτα 3-D Secure `4000 0027 6000 3184` → «Complete» | Κράτηση μετά την επιβεβαίωση |
| T9 | Κράτηση από Channex staging για το τελευταίο δωμάτιο ενώ γίνεται πληρωμή στο booking-test | Ποτέ διπλή κράτηση· η OTA δεν απορρίπτεται |
| T10–T12 | Αυτόματη τιμή εκτός ±35%, αλλαγή τρόπου τιμολόγησης, Room Revenue/ADR/RevPAR | Η τιμή κόβεται στο όριο· ιστορικό· αναφορές με τον ορισμό D-01 |
| T13 | Τροποποίηση κράτησης από Channex staging (ημερομηνίες) | Folio και πληρωμές μένουν· νέες νύχτες· ιστορικό |
| T14–T18 | Διαγραφή από μηνύματα, καμπάνια με έγκριση, διακοπή worker, αξιολόγηση 1★/5★, αλλαγή τιμής συνεργάτη | Όπως στο μητρώο (`11-…REGISTER.md` §2) |
| T19 | Ανάλυση σε προστατευμένο αντίγραφο (Δ2) — την τρέχετε εσείς | Αρχείο JSON μόνο με σύνολα |
| T20 | **Χειροκίνητο** — βλ. §9 | |
| T21–T28 | Όπως στο μητρώο §1 (D-17…D-23) | |

## 8. Σενάρια M2b-1…5 (Stripe test + Channex staging μαζί)

Τα κάνουμε **μαζί**, με εσάς στο τηλέφωνο. Κανένα με πραγματική κάρτα ή πραγματικό OTA. Αποδείξεις στο `docs/qa/m2b/`.

| # | Τι γίνεται | Σωστό αποτέλεσμα |
|---|---|---|
| M2b-1 | Πληρωμή ενώ ο worker συγχρονισμού είναι σταματημένος 10′ | Ο επισκέπτης κρατά το δωμάτιο· μόλις ξεκινήσει ο worker, το Channex δείχνει 0 διαθέσιμα |
| M2b-2 | Channex staging μη προσβάσιμο κατά την πληρωμή | Η πληρωμή ολοκληρώνεται· συναγερμός· επανάληψη μέχρι επιτυχία |
| M2b-3 | Το webhook του Stripe φτάνει μετά τη λήξη της δέσμευσης | Κράτηση αν υπάρχει δωμάτιο· αλλιώς μία επιστροφή και ειδοποίηση |
| M2b-4 | Κράτηση OTA (staging) για το ίδιο δωμάτιο την ώρα της πληρωμής | Η OTA **ποτέ** δεν απορρίπτεται· ο επισκέπτης παίρνει άλλο δωμάτιο ή επιστροφή |
| M2b-5 | Επαναφορά και συμφωνία | Κάθε επισκέπτης: κράτηση **ή** επιστροφή· μηδέν διαφορές PMS ↔ Channex ↔ Stripe |

## 9. T20 — χειροκίνητο (κινητό + υπολογιστής)

Δύο συσκευές: ένα κινητό (iPhone ή Android) και ένας υπολογιστής. Κάρτα μόνο `4242 4242 4242 4242`.

Σε **κάθε** συσκευή:
1. Ανοίξτε `https://booking-test.hotelcorali.gr`.
2. Επιλέξτε ημερομηνίες (2 νύχτες) και 2 ενήλικες → «Αναζήτηση».
3. Ελέγξτε: η τιμή δείχνει **σύνολο** με υποχρεωτικές χρεώσεις· **δεν** γράφει «καλύτερη τιμή» ή «κερδίζετε»· τα κείμενα χωράνε στην οθόνη· δεν χρειάζεται οριζόντιο scroll.
4. Αλλάξτε γλώσσα (EN, DE, FR, IT, ES) — ίδιοι έλεγχοι.
5. Επιλέξτε δωμάτιο → συμπληρώστε στοιχεία **δοκιμαστικού** επισκέπτη (όχι πραγματικά) → πληρωμή με `4242…`.
6. Σελίδα επιβεβαίωσης: σωστές ημερομηνίες, ποσό, αριθμός κράτησης.
7. Στο pms-test: η κράτηση υπάρχει, το folio έχει την πληρωμή, το δωμάτιο δεν πουλιέται ξανά.
8. Στο κινητό: γυρίστε την οθόνη οριζόντια στο βήμα 3 — η σελίδα πρέπει να μένει χρησιμοποιήσιμη.

Στείλτε μου 1 στιγμιότυπο ανά βήμα και συσκευή (χωρίς κάρτα ή κωδικούς στην εικόνα). PASS μόνο αν **όλα** τα βήματα περάσουν και στις δύο συσκευές.

## 10. Νέα σημεία της έκδοσης προς έλεγχο στο pms-test

| Οθόνη | Τι ελέγχετε |
|---|---|
| Εγκρίσεις → «Έγκριση από εδώ» | Έγκριση/απόρριψη μιας δοκιμαστικής πρότασης· δεύτερο πάτημα δεν την εκτελεί ξανά· ιστορικό |
| Χρήση AI | Όριο, όριο ανά λειτουργία, ισοτιμία €, τιμολόγιο. Στο test **δεν** υπάρχει κλειδί AI: το PMS δουλεύει χωρίς AI |
| Αναφορές → Οικονομική εικόνα (7 μεγέθη) | Τα 7 μεγέθη ενός μήνα· συμφωνία λογαριασμών· «Κλείδωμα μήνα» → «Έλεγχος» = «αναπαράγεται ακριβώς» |
