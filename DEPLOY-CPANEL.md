# Hotel Corali PMS v206 — ασφαλής εγκατάσταση cPanel (ως root, WHM Terminal)

## Τι κάνει η εγκατάσταση

Ενημερώνει μαζί, ως ζεύγος, τις δύο ενεργές εφαρμογές:

- `/home/corali/apps/corali-pms`
- `/home/corali/apps/corali-booking`

Κανόνες ασφαλείας (v206, ανεξάρτητη ανασκόπηση 3):

- Ο root τρέχει **μόνο** κώδικα του πακέτου, από φάκελο που ανήκει στον root μαζί με κάθε γονικό του φάκελο (π.χ. `/opt/corali-release/…`). Τα αρχεία πρέπει να είναι ακριβώς αυτά που πέρασαν το QA (`RELEASE-EVIDENCE.json`), χωρίς κανένα επιπλέον.
- Ό,τι αγγίζει τα αρχεία του λογαριασμού `corali` τρέχει **ως ο χρήστης `corali`**, χωρίς terminal και με καθαρό περιβάλλον: `runtime.env`, βάση, backup, migrations, έλεγχοι, εναλλαγή φακέλων, `restart.txt`. Ένα αρχείο ή μια ρύθμιση του χρήστη δεν μπορεί ποτέ να κάνει τον root να τρέξει κάτι.
- Τα stages ετοιμάζονται δίπλα στις εφαρμογές, στον ίδιο δίσκο, ώστε η εναλλαγή να είναι απλή μετονομασία.
- Κάθε μετονομασία γράφεται σε ημερολόγιο (journal) του root, **πριν** γίνει. Σε αποτυχία, Ctrl-C ή kill αναιρείται με αντίστροφη σειρά, ώστε PMS και Booking να μένουν πάντα στην ίδια έκδοση. Αν «πέσει» ο server στη μέση, το `ROLLBACK-CPANEL-v206.sh` ολοκληρώνει την αναίρεση από το ίδιο journal.
- Manifest, journal και script rollback κρατιούνται από τον root στο `/var/lib/corali-rollback` (mode 700), όχι στο home του χρήστη.
- Ο web installer (PHP) **δεν χρησιμοποιείται** για τη v206. Δεν μπορεί να τρέξει ως root.

## 0. Πρόβα αναβάθμισης (υποχρεωτική πριν την εγκατάσταση)

Βλ. βήμα 2 παρακάτω: `scripts/rehearse-upgrade.sh`, πάνω σε αντίγραφο της βάσης παραγωγής. Η παραγωγή μόνο διαβάζεται.

## 1. Ανέβασμα στο home και εξαγωγή από τον root σε φάκελο του root

Ανεβάστε στο `/home/corali/` το `corali-pms-cpanel-v206-root.tar.gz`. Το SHA-256 το έχετε από μένα, όχι από αρχείο στον server.

Στο **WHM → Terminal** (root). Αντικαταστήστε το `XXXXXXXX` με τους 8 πρώτους χαρακτήρες και το `<SHA256>` με **ολόκληρο** το SHA-256 που σας δόθηκε, όχι με αυτό του αρχείου `.sha256` στον server:

```bash
mkdir -p -m 755 /opt/corali-release/v206-XXXXXXXX
```

Το αρχείο αντιγράφεται **ως ο χρήστης corali**, χωρίς πρόσβαση στο terminal σας (ο root δεν ανοίγει αρχεία του χρήστη):

```bash
setsid -w runuser -u corali -- env -i PATH=/usr/bin:/bin cat /home/corali/corali-pms-cpanel-v206-root.tar.gz </dev/null 2>/dev/null | head -c 300000000 > /opt/corali-release/v206-XXXXXXXX/corali-pms-cpanel-v206-root.tar.gz
```

```bash
cd /opt/corali-release/v206-XXXXXXXX && echo "<SHA256>  corali-pms-cpanel-v206-root.tar.gz" | sha256sum -c - && echo "<SHA256>  corali-pms-cpanel-v206-root.tar.gz" > corali-pms-cpanel-v206-root.tar.gz.sha256
```

Πρέπει να εμφανιστεί `OK`. Αλλιώς σταματήστε: είναι άλλο αρχείο.

```bash
tar --no-same-owner -xzf corali-pms-cpanel-v206-root.tar.gz -C /opt/corali-release/v206-XXXXXXXX && chown -R root:root /opt/corali-release/v206-XXXXXXXX && chmod -R go-w /opt/corali-release/v206-XXXXXXXX
```

Μην αντιγράψετε `runtime.env` στον φάκελο του πακέτου. Ο installer το παίρνει (ως `corali`) από κάθε ενεργή εφαρμογή.

## 2. Πρόβα σε αντίγραφο της παραγωγής

```bash
export PATH=/opt/cpanel/ea-nodejs22/bin:$PATH
```

```bash
bash /opt/corali-release/v206-XXXXXXXX/scripts/rehearse-upgrade.sh --prod-env /home/corali/apps/corali-pms/runtime.env --expect-sha256 <ΟΛΟΚΛΗΡΟ-ΤΟ-SHA256>
```

Τι κάνει:
- Δημιουργεί για λίγα λεπτά έναν **προσωρινό χρήστη συστήματος** `corali_rh…`, που σβήνεται στο τέλος μαζί με τον φάκελό του `/home/.corali-rehearsal-…`. Αν έχετε CSF, μπορεί να έρθει email ειδοποίησης για τον νέο χρήστη: είναι αναμενόμενο.
- Χρειάζεται ελεύθερο χώρο περίπου 5× το μέγεθος της βάσης + 1,5 GB στο `/home` και 1× + 256 MB στο `/root`.
- Αν κλείσει το terminal ή κοπεί η σύνδεση, τρέξτε την ξανά: τα υπολείμματα καθαρίζονται αυτόματα. Μόνο ο καθαρισμός, χωρίς πρόβα: `bash /opt/corali-release/v206-XXXXXXXX/scripts/rehearse-upgrade.sh --cleanup` (μετά το `export PATH=…` από πάνω).
- Αν σταματήσει με «no PostgreSQL 10 server binaries», στείλτε μου το μήνυμα (θα χρειαστεί η παράμετρος `--pg-bin`).
- Αν σταματήσει με «upgraded schema differs from a clean install», η βάση παραγωγής διαφέρει από τις παλιές εκδόσεις: τίποτα δεν άλλαξε, στείλτε μου τη λίστα που τυπώθηκε.

Πρέπει να τελειώσει με `UPGRADE REHEARSAL PASS — v206 (…)`. Σημειώστε τον «Migration time on the copy»: τόσο περίπου θα περιμένουν PMS και Booking κατά την πραγματική εγκατάσταση. Γι' αυτό η εγκατάσταση γίνεται σε ήσυχη ώρα.

## 3. Εγκατάσταση (ήσυχη ώρα)

```bash
export PATH=/opt/cpanel/ea-nodejs22/bin:$PATH && bash /opt/corali-release/v206-XXXXXXXX/INSTALL-CPANEL.sh --accept-uncertified-providers
```

Ελέγξτε τις διαδρομές και πληκτρολογήστε ακριβώς `INSTALL`. Το `--accept-uncertified-providers` χρειάζεται επειδή οι εξωτερικοί πάροχοι (Stripe, Viva, Channex κ.λπ.) δεν έχουν πιστοποιηθεί σε sandbox. Η απόφαση καταγράφεται.

Παράμετροι (τα defaults είναι σωστά για τον Hotel Corali):

```text
--pms-root PATH       ενεργός φάκελος PMS
--booking-root PATH   ενεργός φάκελος booking
--user USER           cPanel Unix user
--pms-url URL         δημόσιο PMS URL
--booking-url URL     δημόσιο booking URL
--backup-dir PATH     φάκελος backup βάσης (τον γράφει ο χρήστης corali)
--yes                 εκτέλεση χωρίς ερώτηση επιβεβαίωσης
--skip-db-backup      μόνο αν έχει ήδη ληφθεί ανεξάρτητο PostgreSQL backup
```

**Κανόνας:** οτιδήποτε άλλο από `INSTALLATION COMPLETE — v206` με κωδικό εξόδου `0` → σταματάτε και στέλνετε το μήνυμα. Αν τυπωθούν πολλές γραμμές που αρχίζουν με `INSTALLATION`, ισχύει η **τελευταία από αυτές**. Το αποτέλεσμα γράφεται και στο `/var/lib/corali-rollback/install-v206-….result` (`exit=0` = επιτυχία).

**Πληκτρολόγηση:** τα `INSTALL`, `ROLLBACK` και `OK` γράφονται με **λατινικούς κεφαλαίους** (αγγλικό πληκτρολόγιο). Τα ελληνικά «ΟΚ» δεν γίνονται δεκτά.

Χώρος: η εγκατάσταση χρειάζεται στο `/home` περίπου 500 MB ελεύθερα + το backup της βάσης (ελέγχεται πριν από οτιδήποτε).

Τον κωδικό εξόδου τον βλέπετε με την εντολή `echo $?` αμέσως μετά.

Κωδικοί εξόδου:
- `0`: ολοκληρώθηκε.
- `1`: απέτυχε· οι εφαρμογές **δεν άλλαξαν** (το ζεύγος στην προηγούμενη έκδοση). Αν είχε φτάσει στο βήμα 4, οι προσθήκες στη βάση έχουν γίνει: είναι συμβατές με την προηγούμενη έκδοση.
- `2`: λάθος παράμετρος, τίποτα δεν έγινε.
- `130`: διακόπηκε (Ctrl-C) πριν από την εναλλαγή, τίποτα δεν άλλαξε.
- Οποιοσδήποτε άλλος κωδικός (π.χ. `129`, `143`): διακόπηκε πολύ νωρίς· στείλτε το μήνυμα.
- `5`: η αναίρεση δεν ολοκληρώθηκε. **Μη μετακινήσετε φακέλους με το χέρι.** Τρέξτε την εντολή rollback που εμφανίζεται. Αν δείξει ξανά 5, στείλτε το μήνυμα.

Το αποτέλεσμα κάθε εκτέλεσης γράφεται και στο `/var/lib/corali-rollback/install-v206-….result`, ακόμη κι αν κλείσει το terminal.

## 4. Τελικός έλεγχος

Μετά το `INSTALLATION COMPLETE — v206`:
1. Ανοίξτε από browser τα `https://pms.hotelcorali.gr/api/health` και `https://booking.hotelcorali.gr/api/health`. Και τα δύο πρέπει να δείχνουν `"ok":true` και `"version":"v206"`. (Από browser, επειδή το ModSecurity/Cloudflare μπορεί να απαντήσει 406 σε έλεγχο από τον server.)
2. Είσοδος στο PMS · αρχική σελίδα · «Ενέργειες σήμερα» · καμπανάκι.
3. Μία κράτηση · το folio · check-in σε δωμάτιο **χωρίς** TV (χωρίς προειδοποίηση) · `/book` στα Ελληνικά και στα Αγγλικά. Πληρωμή μην δοκιμάσετε με πραγματική κάρτα.
4. **Corali TV:** το 112 δείχνει «ξεκλείδωτες» και «παλιά Corali TV» · το 113 δείχνει «νέα εγκατάσταση περιμένει έγκριση» → **Έγκριση** · το κλείδωμα του 113 και η πολιτική ήχου μένουν ίδια.
5. **Συντήρηση:** ανοίγει, και η «Παράκαμψη από διαχειριστή» εμφανίζεται μόνο σε ιδιοκτήτη ή διαχειριστή.
6. Μετά από 5–10 λεπτά: το καμπανάκι δείχνει τα θέματα των TV μία φορά, χωρίς επαναλήψεις.

Η δρομολόγηση πρέπει να είναι: `https://pms.hotelcorali.gr/` → `/login` · `https://booking.hotelcorali.gr/` → `/book` · τα `/login`, `/pms/*` και `/api/pms/*` δεν εκτίθενται από το Booking app.

## Rollback

Ο installer γράφει το manifest και αντίγραφο του script rollback στο `/var/lib/corali-rollback`. Στο τέλος εμφανίζει την ακριβή εντολή, για παράδειγμα:

```bash
export PATH=/opt/cpanel/ea-nodejs22/bin:$PATH
```

```bash
bash /var/lib/corali-rollback/ROLLBACK-CPANEL-v206.sh /var/lib/corali-rollback/corali-deployment-v206-ΧΧΧΧ.manifest --confirm-in-browser
```

Μετά πληκτρολογήστε `ROLLBACK`.

**Ποτέ** μην τρέχετε ως root script από τον φάκελο της εφαρμογής (`/home/corali/apps/...`): τα αρχεία εκεί τα ελέγχει ο χρήστης.

Το rollback επαναφέρει και τις δύο εφαρμογές. Αναφέρει επιτυχία μόνο όταν το `/api/health` και των δύο απαντά με την παλιά έκδοση. Χωρίς το `--confirm-in-browser`, ο αυτόματος έλεγχος από τον server μπορεί να μπλοκαριστεί από το ModSecurity και το rollback να αναιρεθεί. Γι' αυτό:

- Με το `--confirm-in-browser` το script σας δείχνει τα δύο URL και την έκδοση που περιμένει. **Περιμένετε 1–2 λεπτά** να ξεκινήσουν οι εφαρμογές, ανανεώστε τις σελίδες και πληκτρολογήστε `OK` **μόνο** αν και οι δύο δείχνουν `"ok":true` και **την έκδοση που γράφει το script**. Αλλιώς πληκτρολογείτε οτιδήποτε άλλο και το rollback αναιρείται. Αν μετά σας ρωτήσει ξανά (για την αναίρεση), κάνετε το ίδιο για την έκδοση που γράφει τότε.
- Τον κωδικό εξόδου τον βλέπετε με την εντολή `echo $?` αμέσως μετά.

Κωδικοί εξόδου:
- `0`: επαληθευμένο rollback.
- `1`: άρνηση (`ROLLBACK REFUSED`, τίποτα δεν μετακινήθηκε), ή αποτυχία με αναίρεση (`ROLLBACK FAILED`).
- `2`: λάθος παράμετρος, τίποτα δεν έγινε.
- `4`: διακομμένη εκτέλεση (rollback ή εγκατάσταση) αναιρέθηκε και επαληθεύτηκε.
- `5`: η αναίρεση δεν ολοκληρώθηκε. **Μη μετακινήσετε φακέλους με το χέρι**: στείλτε το μήνυμα.
- `6`: αναιρέθηκε στον δίσκο, αλλά δεν επιβεβαιώθηκε από το `/api/health`.

Η βάση **δεν** επαναφέρεται. Οι migrations είναι additive και ο παλιός κώδικας δουλεύει πάνω στο νέο σχήμα. Επαναφορά παλιού dump θα έσβηνε νεότερες κρατήσεις.

## Πρώτος owner και χαμένο 2FA

Οι εντολές αυτής της ενότητας χρειάζονται τη σωστή Node.js. Πριν από κάθε μία, στο ίδιο terminal: `export PATH=/opt/cpanel/ea-nodejs22/bin:$PATH`. Στείλτε μου πρώτα το μήνυμα: θα σας δώσω την ακριβή εντολή για τον server σας, ώστε να τρέξει ως ο χρήστης `corali` και όχι ως root.

Μόνο αν δεν υπάρχει owner:

```bash
cd /home/corali/apps/corali-pms
bash scripts/create-admin.sh hcorali "Hotel Corali" admin@hotelcorali.gr
```

Για ρητή επαναφορά χαμένου 2FA:

```bash
cd /home/corali/apps/corali-pms
node --env-file=runtime.env scripts/reset-admin-2fa.mjs hcorali CONFIRM
```

Η επαναφορά 2FA ακυρώνει τις ενεργές συνεδρίες. Ενεργοποιήστε ξανά το 2FA αμέσως από το Προφίλ.

## Cron γενεθλίων

Καθημερινά στις 09:00 ώρα Ελλάδας:

```bash
cd /home/corali/apps/corali-pms && node --env-file=runtime.env scripts/run-birthday-automation.mjs
```

## AI βοηθός στο hotelcorali.gr

Προσθέστε πριν το `</body>` της ιστοσελίδας (σε WordPress π.χ. με plugin τύπου “Header and Footer Scripts” / WPCode → Footer):

```html
<script src="https://booking.hotelcorali.gr/assistant-widget.js" defer></script>
```

Προαιρετικά: `data-language="el"` (ή `auto`), `data-color="#b64b31"`, `data-position="left"`. Το API δέχεται κλήσεις μόνο από hotelcorali.gr, www.hotelcorali.gr και το booking domain. Χρειάζεται το Anthropic API key στο ⚙️ Γενικά → Συνδέσεις.

## Corali TV (οθόνη καλωσορίσματος στα δωμάτια)

PMS → ⚙️ Γενικά → Corali TV: συμπληρώστε Wi-Fi, ώρες, μήνυμα και προτάσεις. Κάθε δωμάτιο έχει σύνδεσμο `https://booking.hotelcorali.gr/tv/…`.

Στο Google TV stick: Fully Kiosk Browser → Settings → Web Content → Start URL = σύνδεσμος δωματίου· Device Management → Launch on Boot ON, Keep Screen On ON. Στην τηλεόραση ενεργοποιήστε HDMI-CEC. Για τα κινητά: «Εκτύπωση καρτών QR». Ο καιρός χρειάζεται εξερχόμενη σύνδεση του server στο `api.open-meteo.com`.

## Μυστικά και TLS

Τα βασικά server secrets (`PMS_DOCUMENT_KEY`, session secret, database credentials) παραμένουν στα προστατευμένα `runtime.env` με mode 600. Τα κλειδιά παρόχων που εισάγονται από την οθόνη PMS αποθηκεύονται κρυπτογραφημένα στην PostgreSQL με το κοινό `PMS_DOCUMENT_KEY` των δύο εφαρμογών. Η παλιά παραμετροποίηση παρόχων μέσω `runtime.env` λειτουργεί ως εφεδρεία όταν δεν υπάρχει εγγραφή PMS. Τα κλειδιά δεν περιλαμβάνονται στο archive ή στο deployment manifest. Με `DATABASE_SSL=true` η επικύρωση πιστοποιητικού παραμένει ενεργή· για ιδιωτική CA ορίστε `DATABASE_SSL_CA=/absolute/path/ca.pem`.

### Αυτόματη είσπραξη υπολοίπου (Stripe, cron)

Στις κρατήσεις με προκαταβολή, το Stripe αποθηκεύει την κάρτα (ο επισκέπτης ενημερώνεται στη φόρμα και στη σελίδα πληρωμής). Ο worker χρεώνει το υπόλοιπο όταν η άφιξη απέχει όσες ημέρες ορίζει η πολιτική πληρωμής (προεπιλογή 7· απενεργοποιείται από PMS → Πολιτική πληρωμής). Αν η χρέωση αποτύχει (ή δεν υπάρχει κάρτα), ο επισκέπτης λαμβάνει email με σύνδεσμο πληρωμής που ισχύει 48 ώρες, το ξενοδοχείο ειδοποιείται (PMS και email στη διεύθυνση «From» του SMTP) και, αν το υπόλοιπο δεν εξοφληθεί μέσα στις 48 ώρες, η κράτηση ακυρώνεται αυτόματα (με email στον επισκέπτη και στο ξενοδοχείο). Από την κράτηση στο PMS μπορείτε να καταργήσετε την αυτόματη ακύρωση. Cron **κάθε ώρα** (π.χ. `5 * * * *`), **σε ένα μόνο PMS instance**:

```bash
cd /home/corali/apps/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-balance-collection.mjs >> /home/corali/logs/corali-balance.log 2>&1
```

Το Viva.com μπορεί να ρυθμιστεί στις Συνδέσεις· η ολοκλήρωση κράτησης είναι ανεξάρτητη από πάροχο (lib/booking-fulfillment.ts) ώστε να προστεθεί αργότερα ως επιλογή πληρωμής.

### myDATA (ΑΑΔΕ)

Ρύθμιση στο PMS → Συνδέσεις → ΑΑΔΕ / myDATA: περιβάλλον (dev για δοκιμές, prod για παραγωγή), ΑΦΜ ξενοδοχείου, σειρές αποδείξεων/τιμολογίων, κατηγορία ΦΠΑ διαμονής (2 = 13%) και extras, και **κατηγορία «λοιπών φόρων» για το τέλος ανθεκτικότητας στην κλιματική κρίση** (υποχρεωτική όταν χρεώνεται το τέλος). Οι κωδικοί πρέπει να επιβεβαιωθούν από τον λογιστή πριν περάσετε σε prod. Τα παραστατικά (απόδειξη 11.2 για επισκέπτη, τιμολόγιο 2.1 για εταιρεία/πρακτορείο με ελληνικό ΑΦΜ) εκδίδονται από το folio της κράτησης. Ο διακομιστής πρέπει να επιτρέπει εξερχόμενες κλήσεις προς mydataapidev.aade.gr / mydatapi.aade.gr. Cron επαναποστολής ανά 10 λεπτά, **σε ένα μόνο PMS instance**:

```bash
cd /home/corali/apps/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-mydata-queue.mjs >> /home/corali/logs/corali-mydata.log 2>&1
```

### Social media (Facebook / Instagram)

Στο PMS → Συνδέσεις → Facebook / Instagram: pageId, instagramAccountId, graphVersion (π.χ. v21.0), appSecret, pageAccessToken και verifyToken. Webhook του Meta app (Messenger & Instagram messaging): `https://booking.hotelcorali.gr/api/webhooks/meta` με το ίδιο verifyToken. Οι αναρτήσεις δημοσιεύονται μόνο μετά από έγκριση· cron ανά 5 λεπτά, **σε ένα μόνο PMS instance**:

```bash
cd /home/corali/apps/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-social-publisher.mjs >> /home/corali/logs/corali-social.log 2>&1
```

### Marketing: επεξεργασία βίντεο / Reels

Η επεξεργασία βίντεο γίνεται στον server με ffmpeg (πακέτα `ffmpeg-static` / `ffprobe-static`, ή `FFMPEG_PATH` / `FFPROBE_PATH`). Αρχεία στο `MARKETING_MEDIA_DIR` (προεπιλογή `~/corali-marketing-media`). Λεπτομέρειες, όρια, άδεια ffmpeg (GPL, μόνο στον server) και μετάβαση: `docs/social-manager/VIDEO-REELS-EL.md`. Cron ανά λεπτό, **σε ένα μόνο PMS instance**:

```bash
cd /home/corali/apps/corali-pms && /usr/bin/nice -n 19 /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-video-render.mjs >> /home/corali/logs/corali-video.log 2>&1
```

### Marketing: κύκλος διαφημίσεων και εβδομαδιαία αξιολόγηση (S7)

Ο κύκλος διαφημίσεων διαβάζει τη δαπάνη από τη Meta και **μόνο σταματά** ό,τι ξεπερνά όριο ή kill switch (δεν ενεργοποιεί, δεν δημιουργεί, δεν αυξάνει budget· χωρίς συνδεδεμένο λογαριασμό διαφημίσεων τρέχει σε δοκιμαστική λειτουργία χωρίς δίκτυο). Η εβδομαδιαία αξιολόγηση αποθηκεύει την ελληνική αναφορά και γράφει προτάσεις στο Approval Center. Ο cron καλεί το PMS (`PMS_ORIGIN`) με υπογραφή από το `PMS_DOCUMENT_KEY`, **σε ένα μόνο PMS instance** — ωριαία και κάθε Δευτέρα 07:40:

```bash
cd /home/corali/apps/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-marketing-cycle.mjs ads >> /home/corali/logs/corali-marketing.log 2>&1
cd /home/corali/apps/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-marketing-cycle.mjs weekly >> /home/corali/logs/corali-marketing.log 2>&1
```

### Channel Manager (Booking.com, Expedia, Airbnb)

Ο συγχρονισμός γίνεται μέσω Channex (λογαριασμός και σύνδεση των OTA εκεί). Στο PMS → Συνδέσεις → Channel Manager συμπληρώστε property id, environment (production ή staging) και API key, και αντιστοιχίστε κάθε τύπο δωματίου με το room type id του Channex (μετά τον «Έλεγχο σύνδεσης Channex» εμφανίζεται λίστα). Cron **κάθε λεπτό** (`* * * * *`), **σε ένα μόνο PMS instance** — οι εκτελέσεις δεν επικαλύπτονται. Το Channex κρατά μια κράτηση OTA στη ροή μόνο ~30 λεπτά· αν το cron σταματήσει, ο έλεγχος σύνδεσης το δείχνει:

```bash
cd /home/corali/apps/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-channel-sync.mjs >> /home/corali/logs/corali-channels.log 2>&1
```

Μετά την πρώτη ρύθμιση πατήστε «Πλήρης συγχρονισμός διαθεσιμότητας» και μετά «Έλεγχος σύνδεσης Channex» (όλα πρέπει να είναι ✅). Ο συγχρονισμός στέλνει μόνος του πλήρη διαθεσιμότητα κάθε ώρα. Οι περιορισμοί (min stay, stop sell, κλειστή άφιξη/αναχώρηση) στέλνονται από το PMS σε όποιον τύπο δωματίου έχει επιλεγμένο rate plan (στήλη «Rate plan» μετά τον έλεγχο σύνδεσης) — μην τους αλλάζετε στο Channex, θα αντικατασταθούν. Οι τιμές ορίζονται προς το παρόν στο Channex. Δοκιμή εισερχόμενων: Channex → Applications → «Booking CRS» → δημιουργία κράτησης· εμφανίζεται στο PMS μέσα σε ένα λεπτό. Αν χρησιμοποιείτε άλλον Channel Manager, αλλάζει μόνο ο adapter (scripts/run-channel-sync.mjs).

### Τιμές ανταγωνιστών (rate shopper)

Στο PMS → Στρατηγική εσόδων προσθέστε έως 5 ανταγωνιστές. Οι τιμές καταχωρούνται χειροκίνητα ή έρχονται από υπηρεσία rate-shopping με JSON API (endpoint https με {from} {to}, απάντηση `{"rates":[{"date":"2026-10-01","rate":145}]}`, token στη μεταβλητή `RATE_SHOPPER_TOKEN` του runtime.env). Οι σελίδες των OTA δεν γίνονται scrape. Ημερήσιο cron (π.χ. 06:10), **σε ένα μόνο PMS instance**:

```bash
cd /home/corali/apps/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-rate-shopper.mjs >> /home/corali/logs/corali-rates.log 2>&1
```

### Corali TV πρίζες (Shelly, cron)

Αν οι τηλεοράσεις παίρνουν ρεύμα από Shelly smart πρίζες (PMS → Corali TV → «Αυτόματο άναμμα τηλεόρασης»): server και auth key από την εφαρμογή Shelly (Ρυθμίσεις χρήστη → Authorization cloud key), Device ID κάθε πρίζας στη γραμμή του δωματίου. Η πρίζα ανάβει τη μέρα άφιξης από την ώρα που ορίζετε (και αμέσως με το check-in στο PMS) και σβήνει με το check-out. Η τηλεόραση πρέπει να ανάβει μόνη της όταν επανέρχεται το ρεύμα. Προσθέστε **σε ένα μόνο PMS instance** cron ανά 5 λεπτά:

```bash
cd /home/corali/apps/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-tv-power.mjs >> /home/corali/logs/corali-tv-power.log 2>&1
```

Ο worker αλλάζει μια πρίζα μόνο όταν αλλάζει η αυτόματη απόφαση (άφιξη/αναχώρηση), ώστε ένα χειροκίνητο «Άναμμα/Σβήσιμο» από το PMS να μένει μέχρι την επόμενη άφιξη ή αναχώρηση. Το Shelly Cloud δέχεται περίπου 1 εντολή το δευτερόλεπτο.

### Διαγραφή στοιχείων ταυτότητας (GDPR, cron)

Ημερομηνία γέννησης και αριθμός διαβατηρίου/ταυτότητας από το online pre-check-in διαγράφονται οριστικά 3 χρόνια μετά την τελευταία αναχώρηση του επισκέπτη. Προσθέστε **σε ένα μόνο PMS instance** ημερήσιο cron (π.χ. 03:15):

```bash
cd /home/corali/apps/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-data-retention.mjs >> /home/corali/logs/corali-retention.log 2>&1
```

Κάθε εκτέλεση καταγράφεται στο «Ιστορικό ενεργειών» (retention.purge). Η ίδια διαγραφή εκτελείται επίσης από το ημερήσιο birthday cron.

### Ψηφιακά κλειδιά (Apple / Google Wallet) — v171

PMS → Κρατήσεις → «Ψηφιακά κλειδιά». Οι κάρτες των κρατήσεων δημιουργούνται και στέλνονται από το ίδιο cron των αυτοματοποιημένων μηνυμάτων (παρακάτω) — δεν χρειάζεται νέο cron. Χρειάζονται: SMTP (για το email), Apple Developer Pass Type ID (.p12 + WWDR G4) για το Apple Wallet, Google Wallet issuer + service account (.json) για το Google Wallet. Οι κλειδαριές / συσκευές πόρτας ρωτούν `POST /api/public/access/verify` (booking domain) με το «κλειδί συσκευών» του PMS.

> **Node.js στα cron:** χρησιμοποιείτε πάντα το Node.js 22 του cPanel (`/opt/cpanel/ea-nodejs22/bin/node`, ή όποιο `ea-nodejs22`/`alt-nodejs22` έχει ο server). Το `/usr/bin/node` σε πολλούς servers είναι παλιά έκδοση χωρίς `--env-file` και το cron αποτυγχάνει σιωπηλά (`bad option: --env-file`). Έλεγχος: `/opt/cpanel/ea-nodejs22/bin/node -v` (πρέπει v22+).

### Καθημερινό κρυπτογραφημένο αντίγραφο βάσης (cron)

Το PMS κρατά προσωπικά δεδομένα πελατών· ο installer παίρνει αντίγραφο μόνο σε κάθε αναβάθμιση. Προσθέστε **σε ένα μόνο PMS instance** ημερήσιο cron (π.χ. 03:40). Κρατά τα 14 νεότερα αντίγραφα στο `/home/corali/backups/db` (αλλαγή με `BACKUP_DIR` / `BACKUP_KEEP` στο runtime.env), κρυπτογραφημένα AES-256-GCM με κλειδί από το `PMS_DOCUMENT_KEY`:

```bash
cd /home/corali/apps/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-db-backup.mjs >> /home/corali/logs/corali-db-backup.log 2>&1
```

**v189 — δοκιμαστική επαναφορά (κάθε Κυριακή, αυτόματα μετά το backup).** Ένα αντίγραφο αποδεικνύεται μόνο αν επαναφερθεί. Δημιουργήστε μία φορά μια **κενή, ξεχωριστή** βάση (cPanel → PostgreSQL Databases, π.χ. `corali_rehearsal`, με τον ίδιο χρήστη) και προσθέστε στο `runtime.env` του PMS:

```
REHEARSAL_DATABASE_URL=postgresql://ΧΡΗΣΤΗΣ:ΚΩΔΙΚΟΣ@localhost:5432/corali_rehearsal
```

**v190:** χρησιμοποιήστε για τη βάση δοκιμής **ξεχωριστό χρήστη PostgreSQL** με δικαιώματα μόνο σε αυτήν (cPanel → PostgreSQL Databases → νέος χρήστης, προσθήκη μόνο στη `corali_rehearsal`)· αλλιώς το PMS το σημειώνει ως σύσταση. Η δοκιμή αρνείται να γράψει αν η βάση στόχος είναι στην πραγματικότητα η βάση παραγωγής (ακόμη και με άλλη διεύθυνση — ελέγχεται με μοναδική τιμή) ή αν περιέχει άλλους πίνακες. Η βάση δοκιμής αδειάζει **πάντα** στο τέλος, ακόμη κι αν η επαναφορά αποτύχει, και αν ο καθαρισμός δεν επιβεβαιωθεί στέλνεται κρίσιμη ειδοποίηση.

Κάθε Κυριακή το νεότερο αντίγραφο αποκρυπτογραφείται, επαναφέρεται εκεί, μετρώνται οι βασικοί πίνακες (κρατήσεις, folio, πληρωμές, χρήστες, παραστατικά) έναντι της ζωντανής βάσης και η βάση δοκιμής αδειάζει ξανά. Το αποτέλεσμα φαίνεται στο PMS → Αξιοπιστία → Αντίγραφα ασφαλείας. Η δοκιμή αρνείται να τρέξει αν η διεύθυνση δείχνει στη βάση παραγωγής. Χωρίς `REHEARSAL_DATABASE_URL` ελέγχεται μόνο ότι το αρχείο αποκρυπτογραφείται και διαβάζεται («μερική»). Με το χέρι: `node --env-file=runtime.env scripts/run-restore-rehearsal.mjs`. Αν το `pg_restore` δεν είναι δίπλα στο `pg_dump`, ορίστε `PG_RESTORE_BIN`.

Κατεβάζετε τακτικά ένα αντίγραφο εκτός server (cPanel → File Manager). Χωρίς το `PMS_DOCUMENT_KEY` το αρχείο δεν ανοίγει — κρατήστε το κλειδί σε ασφαλές μέρος (π.χ. password manager), αλλιώς το αντίγραφο δεν επαναφέρεται. Επαναφορά: `node --env-file=runtime.env scripts/restore-db-backup.mjs ΑΡΧΕΙΟ.dump.enc /tmp/restore.dump` και μετά `pg_restore --clean --no-owner --dbname=… /tmp/restore.dump`. Αν το `pg_dump` δεν είναι στο PATH, ορίστε `PG_DUMP_BIN`.

### Ειδοποιήσεις για εισερχόμενα email (IMAP)

PMS → Συνδέσεις → «Εισερχόμενα email (IMAP) · ειδοποιήσεις»: IMAP server `ded5552.inmotionhosting.com`, port `993`, email `corali@hotelcorali.gr` και ο κωδικός του γραμματοκιβωτίου → Αποθήκευση → «Έλεγχος σύνδεσης». Ο έλεγχος γίνεται από το cron των αυτοματοποιημένων μηνυμάτων (κάθε λεπτό), μόνο ανάγνωση· τα email μένουν μη αναγνωσμένα.

### Αυτοματοποιημένα μηνύματα (cron)

Μετά τη ρύθμιση των παρόχων και την ενεργοποίηση από PMS → Αυτόματα μηνύματα, προσθέστε **σε ένα μόνο PMS instance** cPanel cron ανά λεπτό. Το cron χρειάζεται ακόμη κι αν οι προγραμματισμένοι αυτοματισμοί είναι απενεργοποιημένοι: στέλνει τα μηνύματα αποτυχίας πληρωμής και ακύρωσης κράτησης (email, και WhatsApp με εγκεκριμένο template).

```bash
cd /home/corali/apps/corali-pms && /opt/cpanel/ea-nodejs22/bin/node --env-file=runtime.env scripts/run-message-automations.mjs >> /home/corali/logs/corali-automations.log 2>&1
```

Χρησιμοποιήστε την πραγματική διαδρομή Node.js της εγκατάστασής σας. Ο worker δεν πρέπει να εκτελείται και στο booking instance. Η αποστολή confirmation καθυστερεί έως την επόμενη εκτέλεση (συνήθως ≤1 λεπτό). Πριν ενεργοποιήσετε WhatsApp, καταχωρίστε εγκεκριμένα Meta templates για κάθε ενεργό γεγονός και γλώσσα και βεβαιωθείτε ότι ο επισκέπτης έχει συναινέσει. Παρακολουθείτε το ιστορικό αποστολών στο PMS και τη λειτουργία του cron.

### v189 — αξιοπιστία cron και ειδοποιήσεων (χωρίς νέο cron)

- **Heartbeat:** κάθε εκτέλεση του cron μηνυμάτων και του channel sync καταγράφει έναρξη και ολοκλήρωση. Αν σταματήσει, το βλέπουν το PMS και οι τηλεοράσεις των δωματίων (που ρωτούν όλη μέρα) και στέλνουν μόνα τους ειδοποίηση.
- **Εξωτερικός έλεγχος (προαιρετικός, συνιστάται):** για ειδοποίηση ακόμη κι αν πέσει όλος ο server, δημιουργήστε δωρεάν έλεγχο σε υπηρεσία «dead-man switch» (π.χ. healthchecks.io, περίοδος 1 λεπτό, χάρη 10 λεπτά) και βάλτε τη διεύθυνση ping στο `runtime.env` του PMS: `CRON_HEARTBEAT_URL=https://hc-ping.com/…`. Το cron στέλνει ping σε κάθε επιτυχή εκτέλεση (`…/fail` σε αποτυχία)· η υπηρεσία σάς ειδοποιεί όταν σταματήσουν.
- **Παράδοση ειδοποιήσεων:** κάθε κρίσιμο πρόβλημα πηγαίνει στο PMS, ως push στα κινητά της ρεσεψιόν (Corali Staff) και με email στους owner/admin (ή στις διευθύνσεις του `ALERT_EMAILS=a@…,b@…`). Κάθε παράδοση επιβεβαιώνεται ή ξαναδοκιμάζεται (1′, 5′, 15′, 60′, 3 ώρες)· αν κανείς δεν πατήσει «Το είδα» σε 30 λεπτά, στέλνεται ξανά. Το push από το cron περνά από το PMS, άρα χρειάζεται `PMS_ORIGIN` στο runtime.env (το ορίζει ο installer).
- **Συμφωνία πληρωμών με το Stripe:** καθημερινά στις 04:12 (και «Έλεγχος τώρα» στο PMS) διαβάζονται οι επιτυχείς πληρωμές του Stripe των 3 τελευταίων ημερών και συγκρίνονται με όσες κατέγραψε το PMS — μόνο ανάγνωση, τίποτα δεν αλλάζει στο Stripe.
- **Έλεγχος μετά την εγκατάσταση:** ο installer επιβεβαιώνει ότι τα αρχεία είναι ακριβώς εκείνα του πακέτου που πέρασε το QA (`RELEASE-EVIDENCE.json`) και ότι κάθε `ON CONFLICT` του κώδικα λειτουργεί στη βάση παραγωγής, πριν ενεργοποιήσει τη νέα έκδοση.

## Κλείδωμα Cloudflare — ανάκτηση πρόσβασης (v202)

Στο PMS → Κέντρο ασφαλείας ορίζετε τι γίνεται όταν το Cloudflare σταματήσει να στέλνει το κλειδί για 30 λεπτά:

- **Άνοιγμα όλων** (προεπιλογή): όλο το PMS και η σελίδα κρατήσεων ανοίγουν χωρίς την προστασία του Cloudflare (fail-open), ώστε να μη χαθεί η πρόσβαση. Έρχεται **άμεση** ειδοποίηση (push / email).
- **Προστασία διαχείρισης**: ανοίγουν μόνο οι σελίδες πελατών· το PMS, η σύνδεση και το API διαχείρισης μένουν κλειδωμένα. Ανάκτηση από το τερματικό του cPanel, στον φάκελο της εφαρμογής PMS:

```bash
node --env-file=runtime.env scripts/edge-lock.mjs status
node --env-file=runtime.env scripts/edge-lock.mjs off
```

Η αλλαγή καταγράφεται στο audit log και ως ειδοποίηση· οι εφαρμογές τη βλέπουν μέσα σε 30 δευτερόλεπτα.

## Corali Sentinel και εξωτερικός watchdog (v202)

1. **Cron του Sentinel** (κάθε 5 λεπτά), cPanel → Cron Jobs:

```bash
cd /home/corali/apps/corali-pms && /usr/bin/node --env-file=runtime.env scripts/run-sentinel.mjs
```

   Ο Sentinel διαβάζει μόνο (σύνδεση `default_transaction_read_only`) και γράφει μόνο τα δικά του συμβάντα. Δεν διορθώνει,
   δεν επανεκκινεί, δεν στέλνει εντολές. Συμβάντα και αναφορές: PMS → Κρατήσεις → Corali Sentinel.

2. **MONITORING_SECRET** (τουλάχιστον 32 χαρακτήρες) στο `runtime.env` και των δύο εφαρμογών, για το υπογεγραμμένο
   `/api/monitoring/heartbeat`. Χωρίς αυτό απαντά 503.

3. **Fly.io watchdog**: οδηγίες στο `corali-watchdog-v202.tar.gz` (README-GR.md). Ειδοποιεί μέσω Telegram / ntfy / webhook,
   ανεξάρτητα από τον server του ξενοδοχείου.

| Endpoint | Ποιος | Τι δείχνει |
|---|---|---|
| `/api/health` | δημόσιο (installer, watchdog) | εφαρμογή + PostgreSQL |
| `/api/health/deep` | μόνο συνδεδεμένος διαχειριστής | κάθε κρίσιμη υπηρεσία και πόσο πρόσφατη είναι η δουλειά της |
| `/api/monitoring/heartbeat` | watchdog (υπογεγραμμένο HMAC) | μόνο καταστάσεις και μετρητές προόδου, χωρίς δεδομένα |
