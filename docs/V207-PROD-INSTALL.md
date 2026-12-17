# v207: εγκατάσταση στο ΚΑΝΟΝΙΚΟ PMS (`pms.hotelcorali.gr` + `booking.hotelcorali.gr`)

**Έγκριση ιδιοκτήτη:** 17/12/2026 («ναι»). Το κανονικό PMS δεν έχει χρησιμοποιηθεί ποτέ με πραγματικούς πελάτες· Channex και myDATA ανενεργά· οι πληρωμές δοκιμάζονται με Stripe sandbox.

**Πακέτο:** `corali-pms-cpanel-v207-root.tar.gz` — **SHA-256:** `445123921a6320349aa6c7fcf0e23c5ce51437de976e00a4f053e49763c737c0`
Το **ίδιο** πακέτο που πέρασε όλους τους ελέγχους (tsc 0, eslint 0, 1743 tests / 0 fail, e2e 4/4, rehearsal 36/36) και τρέχει στο pms-test από 17/12/2026 12:43 UTC (commit `761e092`). Μετά από αυτό άλλαξαν μόνο έγγραφα.

**Βοηθός:** `deploy/corali-v207-prod-install.sh` — **SHA-256:** `ac2f6685c55d716c9611f8da6d0c3743e45d972b6ccbccc554f53ab4889b774a`

## Τι κάνει ο βοηθός
1. Ελέγχει ότι η παραγωγή είναι v206 και υγιής, και ότι το pms-test τρέχει ήδη v207.
2. Ελέγχει το SHA-256 του πακέτου και το αποσυμπιέζει σε φάκελο του root.
3. **Πρόβα** σε αντίγραφο της βάσης παραγωγής (η παραγωγή μόνο διαβάζεται). Αν δεν περάσει, σταματά χωρίς καμία αλλαγή.
4. Ρωτά **ΝΑΙ / INSTALL**. Μετά: ανοίγει τις online κρατήσεις (`PUBLIC_BOOKING_MODE=open`), κρατά αντίγραφο της βάσης (`pg_dump` στο `/home/corali/backups`) και εγκαθιστά. Αν κάποιο βήμα αποτύχει, επιστρέφει μόνος του στη v206.
5. Ελέγχει μετά: pms + booking = v207 και υγιή, pms-test ανέγγιχτο, νέα endpoints, καμία διεργασία ως root.

## Βήματα
**Βήμα 1.** cPanel → File Manager → `/home/corali/`: ανεβάστε το `corali-v207-prod-install.sh`. (Το πακέτο `corali-pms-cpanel-v207-root.tar.gz` είναι ήδη εκεί από την εγκατάσταση του test· αν λείπει, ανεβάστε το κι αυτό.)

**Βήμα 2.** WHM → Terminal, αυτή η μία εντολή:

```bash
f=/root/corali-v207-prod-install.sh && setsid -w runuser -u corali -- env -i PATH=/usr/bin:/bin cat /home/corali/corali-v207-prod-install.sh </dev/null > "$f" && echo "ac2f6685c55d716c9611f8da6d0c3743e45d972b6ccbccc554f53ab4889b774a  $f" | sha256sum -c - && bash "$f"
```

**Η μία ερώτηση:** όταν δείτε τη σύνοψη με `/home/corali/apps/…`, `pms.hotelcorali.gr`, `booking.hotelcorali.gr`, γράψτε `INSTALL` και Enter.

**Τέλος:** `ΑΠΟΤΕΛΕΣΜΑ: ΟΛΑ ΕΝΤΑΞΕΙ`. Στείλτε το log `/root/corali-v207-prod-install-….log`.
- `ΣΤΟΠ:` πριν από το ΝΑΙ ή μετά από αποτυχία του installer → η παραγωγή μένει / επέστρεψε στη v206.
- `ΣΤΟΠ: … ΔΕΝ ολοκληρώθηκε (κωδικός 5)` → μην κάνετε τίποτα· στείλτε το log αμέσως.

## Μετά την εγκατάσταση
Stripe sandbox: webhook `https://booking.hotelcorali.gr/api/webhooks/stripe`, κλειδιά `sk_test_…` + `whsec_…` στο PMS → Συνδέσεις → Stripe. Μετά οι δοκιμές του `docs/qa/wave0/BOOKING-PAYMENTS-GO-LIVE.md`, στο κανονικό PMS.
