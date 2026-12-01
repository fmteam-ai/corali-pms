# v207: εγκατάσταση ΜΟΝΟ στο περιβάλλον δοκιμών (`apps-test`)

**Πακέτο:** `corali-pms-cpanel-v207-root.tar.gz`
**SHA-256:** `c2a8bcfb1ac4089a2ed084098991ef61797d1dec8f69c984ce5788af3df52ce6`
**Τι έχει περάσει πριν:** commit `aa4b885`, QA 24/24 PASS, 653 tests (0 FAIL), installer SELF-TEST PASS, πρόβα αναβάθμισης 36/36.

> Αφορά **μόνο** τα `/home/corali/apps-test/*`, το `pms-test.hotelcorali.gr` και το `booking-test.hotelcorali.gr`.
> **Δεν** αγγίζει την παραγωγή (`/home/corali/apps/*`, v206), τις πραγματικές TV ή το `TV_APP_LATEST` (μένει 1.20).
> **Ποτέ** `INSTALL-TEST-ENV.sh`. Ποτέ αρχεία `corali-web-installer-*`.

Όλες οι εντολές τρέχουν στο **WHM → Terminal** (root), μία κάθε φορά.

## 0. Έλεγχοι πριν

1. Η παραγωγή είναι v206 και υγιής. Οι απαντήσεις πρέπει να γράφουν `"version":"v206"`:

```bash
curl -s -A "Mozilla/5.0" https://pms.hotelcorali.gr/api/health; echo; curl -s -A "Mozilla/5.0" https://booking.hotelcorali.gr/api/health; echo
```

2. Το περιβάλλον δοκιμών απαντά. Σήμερα δείχνει v206:

```bash
curl -s -A "Mozilla/5.0" https://pms-test.hotelcorali.gr/api/health; echo
```

3. **Καμία πραγματική TV** δεν είναι συνδεδεμένη στο test:
   - στο `pms-test` → Corali TV → «Ταυτότητα TV»
   - αν δείτε συσκευή που δεν είναι browser δοκιμής, **σταματήστε** και στείλτε μου στιγμιότυπο.

4. Καμία διεργασία της εφαρμογής δεν τρέχει ως root. Πρέπει να τυπωθεί `CHECKED`:

```bash
ps -eo user=,pid=,args= | awk '$1=="root" && /next-server|apps-test|apps\/corali/' | grep -v awk || echo CHECKED
```

5. Το `apps-test` χρησιμοποιεί τη **βάση δοκιμών**, όχι της παραγωγής. Ο έλεγχος μόνο διαβάζει και τρέχει ως `corali`, με τον έλεγχο που είναι ήδη εγκατεστημένος στο test.

   Πρώτα η βάση. Πρέπει να γράψει `test database OK — «…test…» … already a Corali TEST environment of …`. Το όνομα της βάσης πρέπει να περιέχει «test»:

```bash
setsid -w runuser -u corali -- env -i PATH=/opt/cpanel/ea-nodejs22/bin:/usr/bin:/bin node --env-file=/home/corali/apps-test/corali-pms/runtime.env /home/corali/apps-test/corali-pms/scripts/test-env-check.mjs database </dev/null
```

   Μετά οι ρυθμίσεις των δύο εφαρμογών του test: δεν πρέπει να είναι ίδιες με της παραγωγής και δεν πρέπει να έχουν integrations. Δεν πρέπει να τυπωθεί `REFUSED`:

```bash
for f in /home/corali/apps-test/corali-pms/runtime.env /home/corali/apps-test/corali-booking/runtime.env; do setsid -w runuser -u corali -- env -i PATH=/opt/cpanel/ea-nodejs22/bin:/usr/bin:/bin node /home/corali/apps-test/corali-pms/scripts/test-env-check.mjs envfile $f /home/corali/apps/corali-pms/runtime.env /home/corali/apps/corali-booking/runtime.env </dev/null && echo "OK $f"; done
```

   Αν εμφανιστεί `REFUSED`, **σταματήστε** και στείλτε μου το μήνυμα.

## 1. Ανέβασμα και έλεγχος του πακέτου

Ανεβάστε το `corali-pms-cpanel-v207-root.tar.gz` στο `/home/corali/` με τον File Manager.

```bash
mkdir -p -m 755 /opt/corali-release/v207-c2a8bcfb
```

```bash
setsid -w runuser -u corali -- env -i PATH=/usr/bin:/bin cat /home/corali/corali-pms-cpanel-v207-root.tar.gz </dev/null 2>/dev/null | head -c 300000000 > /opt/corali-release/v207-c2a8bcfb/corali-pms-cpanel-v207-root.tar.gz
```

```bash
cd /opt/corali-release/v207-c2a8bcfb && echo "c2a8bcfb1ac4089a2ed084098991ef61797d1dec8f69c984ce5788af3df52ce6  corali-pms-cpanel-v207-root.tar.gz" | sha256sum -c - && echo "c2a8bcfb1ac4089a2ed084098991ef61797d1dec8f69c984ce5788af3df52ce6  corali-pms-cpanel-v207-root.tar.gz" > corali-pms-cpanel-v207-root.tar.gz.sha256
```

Πρέπει να γράψει `OK`. Αν όχι, σταματήστε.

```bash
tar --no-same-owner -xzf /opt/corali-release/v207-c2a8bcfb/corali-pms-cpanel-v207-root.tar.gz -C /opt/corali-release/v207-c2a8bcfb && chown -R root:root /opt/corali-release/v207-c2a8bcfb && chmod -R go-w /opt/corali-release/v207-c2a8bcfb
```

## 2. Εγκατάσταση στο `apps-test` (όλες οι διαδρομές είναι του test)

```bash
export PATH=/opt/cpanel/ea-nodejs22/bin:$PATH && bash /opt/corali-release/v207-c2a8bcfb/INSTALL-CPANEL.sh --pms-root /home/corali/apps-test/corali-pms --booking-root /home/corali/apps-test/corali-booking --pms-url https://pms-test.hotelcorali.gr --booking-url https://booking-test.hotelcorali.gr --backup-dir /home/corali/backups-test --accept-uncertified-providers
```

Πριν προχωρήσει, ο installer τυπώνει μια σύνοψη και ζητά `Type INSTALL to continue:`. **Ελέγξτε πρώτα τη σύνοψη:**
- `PMS root` = `/home/corali/apps-test/corali-pms`
- `Booking root` = `/home/corali/apps-test/corali-booking`
- `PMS URL` / `Booking URL` = `https://pms-test…` / `https://booking-test…`
- `Backup path` = `/home/corali/backups-test`

Μόνο αν είναι **όλα** του test, πληκτρολογήστε `INSTALL` (κεφαλαία) και Enter. Αλλιώς πατήστε Enter χωρίς τίποτα και η εγκατάσταση ακυρώνεται.

Πρέπει να τελειώσει με `INSTALLATION COMPLETE — v207`. Αντιγράψτε μου την **εντολή rollback** που τυπώνει στο τέλος (κρατήστε την).

## 3. Έλεγχοι μετά (στείλτε μου τα αποτελέσματα)

1. Το test είναι v207 και η παραγωγή **παραμένει v206**:

```bash
for u in pms-test booking-test pms booking; do printf '%s: ' $u; curl -s -A "Mozilla/5.0" https://$u.hotelcorali.gr/api/health; echo; done
```

2. Τα νέα endpoints απαντούν στο test μέσω πραγματικού HTTPS. Αποθηκεύονται μόνο ένα challenge μίας χρήσης, που λήγει σε 60″, και ένας μετρητής ορίου αιτημάτων. Αναμένεται `{"ok":true,"nonce":…}`:

```bash
curl -s -A "Mozilla/5.0" "https://booking-test.hotelcorali.gr/api/public/tv2/challenge?device=aaaaaaaaaaaaaaaaaaaa&purpose=register"; echo
```

   Για άγνωστη συσκευή αναμένεται `{"ok":false,"error":"NOT_FOUND"}`:

```bash
curl -s -A "Mozilla/5.0" "https://booking-test.hotelcorali.gr/api/public/tv2/challenge?device=aaaaaaaaaaaaaaaaaaaa&purpose=session"; echo
```

   Στην **παραγωγή** τα endpoints αυτά **δεν υπάρχουν**. Αναμένεται 404:

```bash
curl -s -o /dev/null -w "%{http_code}\n" -A "Mozilla/5.0" "https://booking.hotelcorali.gr/api/public/tv2/challenge?device=aaaaaaaaaaaaaaaaaaaa&purpose=session"
```

3. Καμία διεργασία ως root. Πρέπει να τυπωθεί `CHECKED`:

```bash
ps -eo user=,pid=,args= | awk '$1=="root" && /next-server|apps-test|apps\/corali/' | grep -v awk || echo CHECKED
```

4. Στο **pms-test** (browser), με τον `testowner`:
   - Corali TV → ενότητα «Τηλεοράσεις (Corali TV 1.22)»:
     - η σελίδα ανοίγει·
     - «Νέα εγκατάσταση TV»: ανοίγει **πραγματικό** παράθυρο εγγραφής 30′ για 2 TV στο `booking-test`. Πατήστε **αμέσως «Κλείσιμο»** και ελέγξτε ότι γράφει «Κλειστό»·
     - τα 2 προφίλ (Xiaomi / HORIZON) φαίνονται **χωρίς** καμία επαληθευμένη δυνατότητα.
   - «Ταυτότητα TV»: οι υπάρχουσες αντιστοιχίσεις (π.χ. T998) δεν άλλαξαν.
   - Μια κράτηση και το folio της ανοίγουν κανονικά.

## 4. Επαναφορά (μόνο αν χρειαστεί)

Χρησιμοποιήστε την εντολή rollback που τύπωσε το βήμα 2. Το rollback επαναφέρει τη v206 στο `apps-test`.

Οι νέοι πίνακες της v207 μένουν στη βάση δοκιμών. Ελέγχθηκε με tests ότι:
- η v206 δουλεύει κανονικά πάνω τους·
- σε νέα εγκατάσταση της v207 γίνεται αυτόματη εναρμόνιση.

Η παραγωγή δεν επηρεάζεται.

**Σημαντικό:** installer και rollback, του test **και** της παραγωγής, μοιράζονται τον ίδιο φάκελο ασφαλείας `/var/lib/corali-rollback`.
- Όσο τρέχει η εγκατάσταση στο test, ένα rollback της παραγωγής **απορρίπτεται αμέσως** («an installation or rollback is running»). Ξανατρέξτε το μόλις τελειώσει η εγκατάσταση του test.
- Αν η εγκατάσταση του test διακοπεί και μείνει μισή, μπλοκάρει κάθε rollback και κάθε εγκατάσταση, και της παραγωγής, μέχρι να ολοκληρωθεί. Σε αυτή την περίπτωση τρέξτε την εντολή rollback του test (ή στείλτε μου την έξοδο), **πριν** κάνετε οτιδήποτε στην παραγωγή.
- Μην κάνετε την εγκατάσταση την ώρα που μπορεί να χρειαστεί επέμβαση στην παραγωγή.
