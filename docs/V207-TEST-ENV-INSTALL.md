# v207: εγκατάσταση ΜΟΝΟ στο περιβάλλον δοκιμών (`apps-test`)

**Πακέτο:** `corali-pms-cpanel-v207-root.tar.gz`
**SHA-256:** `568bbb0cdb9d15b0eded6f84bea9f79a04a92b46d83d1d7d80a4ad2057acebe2`
**Κώδικας:** commit `0ab16d7` (16/12/2026 — αντικαθιστά το `84d6d815`, που είναι εγκατεστημένο στο pms-test). **Τι νέο:** σε αλλαγή δωματίου επισκέπτη που έχει κάνει check-in, το δωμάτιο που μένει κενό δηλώνεται ακάθαρτο με καθαρισμό αναχώρησης, η TV του καθαρίζει τα στοιχεία του επισκέπτη και το «Καλώς ήρθατε» ακολουθεί τον επισκέπτη στο νέο δωμάτιο· στο πλάνο δωματίων μια ολοκληρωμένη διαμονή δεν κρύβει πια την ενεργή κράτηση των ίδιων ημερών· οι καρτέλες πληροφοριών και οι ανακοινώσεις της TV σε όλες τις 6 γλώσσες· πριν από τον καθαρισμό λογαριασμού, μια TV σε Γαλλικά/Γερμανικά/Ιταλικά/Ισπανικά γυρίζει πρώτα στα Αγγλικά· το ιστορικό εκκαθάρισης δείχνει τα 5 πιο πρόσφατα· η κάρτα TV λέει ότι ο λόγος ρύθμισης θέλει τουλάχιστον 5 γράμματα· το βήμα «μηνύματα» της διαδρομής επισκέπτη λέει καθαρά τι έγινε και η «Επανάληψη» δεν στέλνει ποτέ δεύτερη φορά ό,τι έχει ήδη ο πελάτης. Μετά από 79 γύρους ανεξάρτητου ελέγχου (ο τελευταίος καθαρός). Βάση: μόνο 2 νέες κενές στήλες (`tv_messages.to_all`, `tv_messages.booking_id`). Κανένα νέο cron. Η αυτόματη αφαίρεση εφαρμογών επισκέπτη στο check-out θέλει την Corali TV 1.32, που υπογράφεται και εγκαθίσταται χωριστά, αργότερα· με την 1.31 όλα τα υπόλοιπα δουλεύουν όπως πριν.

**Νέο στον βοηθό:** γράφει `PUBLIC_BOOKING_MODE=open` **μόνο** στα δύο `runtime.env` του `apps-test`, ώστε να ανοίξουν οι δοκιμαστικές κρατήσεις (T1–T8). Γράφει επίσης `MARKETING_MEDIA_DIR=/home/corali/corali-marketing-media-test` στο `runtime.env` του PMS του test (ξεχωριστός φάκελος για τα βίντεο του test). Στην παραγωγή δεν γράφει τίποτα· στο τέλος ελέγχει ότι η παραγωγή **δεν** έχει αυτή τη ρύθμιση.

> Αφορά **μόνο** τα `/home/corali/apps-test/*`, το `pms-test.hotelcorali.gr` και το `booking-test.hotelcorali.gr`.
> **Δεν** αγγίζει την παραγωγή (`/home/corali/apps/*`, v206), τις πραγματικές TV ή το `TV_APP_LATEST` (μένει 1.20).
> **Ποτέ** `INSTALL-TEST-ENV.sh`. Ποτέ αρχεία `corali-web-installer-*`.

Όλες οι εντολές τρέχουν στο **WHM → Terminal** (root), μία κάθε φορά.

## ★ Εύκολη εγκατάσταση: 2 αρχεία και 1 εντολή

**Βήμα 1.** Στο cPanel → **File Manager**, ανεβάστε στον φάκελο `/home/corali/` αυτά τα 2 αρχεία:
- `corali-pms-cpanel-v207-root.tar.gz` (το πακέτο)
- `corali-v207-test-install.sh` (ο βοηθός εγκατάστασης)

**Βήμα 2.** Στο **WHM → Terminal**, επικολλήστε **αυτή τη μία εντολή** και πατήστε Enter:

```bash
f=/root/corali-v207-test-install.sh && setsid -w runuser -u corali -- env -i PATH=/usr/bin:/bin cat /home/corali/corali-v207-test-install.sh </dev/null > "$f" && echo "03162a4d9885923b9331ff27106828f5cbda2fc04310f1f8f2c31bcc828350a3  $f" | sha256sum -c - && bash "$f"
```

Η εντολή ελέγχει πρώτα ότι ο βοηθός είναι ακριβώς αυτός που σας έστειλα (`OK`), και μετά τον τρέχει. Ο βοηθός κάνει μόνος του όλα όσα περιγράφονται παρακάτω (§0–§3):
1. Ελέγχει ότι η παραγωγή είναι v206 και υγιής.
2. Ελέγχει ότι το test χρησιμοποιεί τη βάση δοκιμών.
3. Ελέγχει ότι καμία διεργασία της εφαρμογής δεν τρέχει ως root.
4. Ελέγχει το SHA-256 του πακέτου και το αποσυμπιέζει.
5. Το εγκαθιστά **μόνο** στο `apps-test`.
6. Κάνει όλους τους ελέγχους μετά την εγκατάσταση.

**Μία μόνο ερώτηση:** κάποια στιγμή εμφανίζεται μια σύνοψη (πού θα γίνει η εγκατάσταση) και η ερώτηση «γράψτε ΝΑΙ (ή INSTALL)». Αν **όλες** οι γραμμές γράφουν `apps-test` / `pms-test` / `booking-test` / `backups-test`, γράψτε `INSTALL` και πατήστε Enter.

**Τέλος:** πρέπει να δείτε `ΑΠΟΤΕΛΕΣΜΑ: ΟΛΑ ΕΝΤΑΞΕΙ`. Στείλτε μου το αρχείο log που αναφέρει στο τέλος (`/root/corali-v207-test-install-….log`) ή ένα στιγμιότυπο.

Αν εμφανιστεί `ΣΤΟΠ:`, ο βοηθός σταμάτησε **πριν αλλάξει οτιδήποτε** στην παραγωγή. Στείλτε μου το μήνυμα.

Μετά, στο browser (pms-test):
- Corali TV: η σελίδα ανοίγει με τη σύντομη λίστα δωματίων. Ανοίξτε ένα δωμάτιο → «⚙ Ένταση»: φαίνονται ελάχιστη και μέγιστη ένταση. Τα τεχνικά είναι στην κλειστή ενότητα «Για τεχνικό».
- Marketing → «Επεξεργασία βίντεο»: η σελίδα ανοίγει.
- Μια κράτηση και το folio της ανοίγουν κανονικά.

## ★ Μετά: εργασίες cron για το test (μία φορά)

Η επεξεργασία βίντεο και ο κύκλος marketing χρειάζονται cron. Τα βάζετε **μόνο** για το `apps-test`. **Μην** αλλάξετε τα cron της παραγωγής (`/home/corali/apps/…`).

**1.** Φάκελος για τα log του test. Στο **WHM → Terminal**:

```bash
setsid -w runuser -u corali -- mkdir -p /home/corali/logs-test </dev/null
```

**2.** cPanel → **Cron Jobs** → «Add New Cron Job». Προσθέστε μία μία τις παρακάτω εργασίες: πρώτα ο χρόνος, μετά η εντολή.

Επεξεργασία βίντεο — χρόνος `* * * * *` (κάθε λεπτό):

```bash
cd /home/corali/apps-test/corali-pms && /usr/bin/nice -n 19 /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-video-render.mjs >> /home/corali/logs-test/corali-video.log 2>&1
```

Κύκλος διαφημίσεων — χρόνος `7 * * * *` (κάθε ώρα):

```bash
cd /home/corali/apps-test/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-marketing-cycle.mjs ads >> /home/corali/logs-test/corali-marketing.log 2>&1
```

Εβδομαδιαία αξιολόγηση — χρόνος `40 7 * * 1` (Δευτέρα 07:40):

```bash
cd /home/corali/apps-test/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-marketing-cycle.mjs weekly >> /home/corali/logs-test/corali-marketing.log 2>&1
```

Δημοσίευση αναρτήσεων — χρόνος `*/5 * * * *` (κάθε 5 λεπτά). **Μόνο αν δεν υπάρχει ήδη** για το `apps-test`:

```bash
cd /home/corali/apps-test/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-social-publisher.mjs >> /home/corali/logs-test/corali-social.log 2>&1
```

Καλό να ξέρετε:
- Κάθε εντολή αρχίζει με `cd /home/corali/apps-test/corali-pms`. Αν δείτε `/home/corali/apps/` χωρίς `-test`, μην την αποθηκεύσετε.
- Στο test δεν υπάρχει σύνδεση Facebook / Instagram: δεν δημοσιεύεται τίποτα, και οι διαφημίσεις τρέχουν σε δοκιμαστική λειτουργία χωρίς δίκτυο.
- Οι αυτόματοι υπότιτλοι **δεν** θέλουν δικό τους cron. Τρέχουν από το PMS όταν τους ζητήσετε στην επεξεργασία βίντεο, και μένουν κλειστοί μέχρι να μπει κλειδί και μηνιαίο όριο.
- Τα αρχεία βίντεο του test μπαίνουν στο `/home/corali/corali-marketing-media-test` (το γράφει ο βοηθός στο `runtime.env` του test).

---

*Τα παρακάτω είναι τα ίδια βήματα αναλυτικά: χρειάζονται μόνο αν θέλετε να τα κάνετε με το χέρι.*

## 0. Έλεγχοι πριν

1. Η παραγωγή είναι v206 και υγιής. Οι απαντήσεις πρέπει να γράφουν `"version":"v206"`:

```bash
curl -s -A "Mozilla/5.0" https://pms.hotelcorali.gr/api/health; echo; curl -s -A "Mozilla/5.0" https://booking.hotelcorali.gr/api/health; echo
```

2. Το περιβάλλον δοκιμών απαντά (σήμερα: v207 από την προηγούμενη εγκατάσταση):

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
mkdir -p -m 755 /opt/corali-release/v207-568bbb0c
```

```bash
setsid -w runuser -u corali -- env -i PATH=/usr/bin:/bin cat /home/corali/corali-pms-cpanel-v207-root.tar.gz </dev/null 2>/dev/null | head -c 300000000 > /opt/corali-release/v207-568bbb0c/corali-pms-cpanel-v207-root.tar.gz
```

```bash
cd /opt/corali-release/v207-568bbb0c && echo "568bbb0cdb9d15b0eded6f84bea9f79a04a92b46d83d1d7d80a4ad2057acebe2  corali-pms-cpanel-v207-root.tar.gz" | sha256sum -c - && echo "568bbb0cdb9d15b0eded6f84bea9f79a04a92b46d83d1d7d80a4ad2057acebe2  corali-pms-cpanel-v207-root.tar.gz" > corali-pms-cpanel-v207-root.tar.gz.sha256
```

Πρέπει να γράψει `OK`. Αν όχι, σταματήστε.

```bash
tar --no-same-owner -xzf /opt/corali-release/v207-568bbb0c/corali-pms-cpanel-v207-root.tar.gz -C /opt/corali-release/v207-568bbb0c && chown -R root:root /opt/corali-release/v207-568bbb0c && chmod -R go-w /opt/corali-release/v207-568bbb0c
```

## 2. Εγκατάσταση στο `apps-test` (όλες οι διαδρομές είναι του test)

```bash
export PATH=/opt/cpanel/ea-nodejs22/bin:$PATH && bash /opt/corali-release/v207-568bbb0c/INSTALL-CPANEL.sh --pms-root /home/corali/apps-test/corali-pms --booking-root /home/corali/apps-test/corali-booking --pms-url https://pms-test.hotelcorali.gr --booking-url https://booking-test.hotelcorali.gr --backup-dir /home/corali/backups-test --accept-uncertified-providers
```

(Χειροκίνητος τρόπος, χωρίς τον βοηθό.) Πριν προχωρήσει, ο installer τυπώνει μια σύνοψη και ζητά `Type INSTALL to continue:`. **Ελέγξτε πρώτα τη σύνοψη:**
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

Χρησιμοποιήστε την εντολή rollback που τύπωσε το βήμα 2. Το rollback επαναφέρει στο `apps-test` το πακέτο που ήταν εγκατεστημένο πριν (σήμερα: v207 `c2e7dae0`).

Οι νέοι πίνακες της v207 μένουν στη βάση δοκιμών. Ελέγχθηκε με tests ότι:
- η v206 δουλεύει κανονικά πάνω τους·
- σε νέα εγκατάσταση της v207 γίνεται αυτόματη εναρμόνιση.

Η παραγωγή δεν επηρεάζεται.

**Σημαντικό:** installer και rollback, του test **και** της παραγωγής, μοιράζονται τον ίδιο φάκελο ασφαλείας `/var/lib/corali-rollback`.
- Όσο τρέχει η εγκατάσταση στο test, ένα rollback της παραγωγής **απορρίπτεται αμέσως** («an installation or rollback is running»). Ξανατρέξτε το μόλις τελειώσει η εγκατάσταση του test.
- Αν η εγκατάσταση του test διακοπεί και μείνει μισή, μπλοκάρει κάθε rollback και κάθε εγκατάσταση, και της παραγωγής, μέχρι να ολοκληρωθεί. Σε αυτή την περίπτωση τρέξτε την εντολή rollback του test (ή στείλτε μου την έξοδο), **πριν** κάνετε οτιδήποτε στην παραγωγή.
- Μην κάνετε την εγκατάσταση την ώρα που μπορεί να χρειαστεί επέμβαση στην παραγωγή.
