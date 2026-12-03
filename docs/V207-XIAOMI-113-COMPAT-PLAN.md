# Xiaomi 113: σχέδιο συμβατότητας για τον καθαρισμό λογαριασμών (ΜΟΝΟ ΑΝΑΓΝΩΣΗ)

**Κατάσταση:** σχέδιο. Τίποτα δεν έχει εκτελεστεί. Καμία εντολή δεν έχει σταλεί σε συσκευή.
**Έγκριση:** ο έλεγχος αυτός, αν και είναι μόνο ανάγνωση, **χρειάζεται χωριστή έγκριση του ιδιοκτήτη** πριν τρέξει.
**Συσκευή:** Xiaomi TV, εμπορικό μοντέλο ELA5956EU (`ro.product.model` = `MiTV-MZTU0`), Android 14 / Google TV, δωμάτιο 113.
**Script:** `android-tv/test/xiaomi113-account-readonly.ps1`.
**Σχετικά:** `V207-ACCOUNT-CLEANUP-ENGINEERING-REPORT.md` §7 (βήματα A/B/C), `V207-USER0-ACCOUNT-FEASIBILITY.md`, `deploy/tv113.ps1`.

## 1. Γιατί

- Το εργαλείο καθαρισμού (`AccountUiCleanup`) πατά οθόνες **μόνο** αν υπάρχει selector pack για το firmware.
- Το pack ταιριάζει σε: πρόθεμα `ro.build.fingerprint` + SDK + γλώσσα Ρυθμίσεων + είδος Ρυθμίσεων (TwoPanel ή όχι) + launcher (`launcherx` ή όχι).
- Σήμερα υπάρχουν packs **μόνο** για εξομοιωτές (`atv-api34-en`, `gtv-api34-en`).
- Στην 113 το `Selectors.select()` δίνει `null` → `ABORT UNSUPPORTED_UI`. Αυτό είναι σωστό και ασφαλές.
- Για να γραφτεί pack Xiaomi χρειάζονται στοιχεία από την ίδια την TV. Αυτό το σχέδιο τα μαζεύει **χωρίς καμία αλλαγή**.

Γνωστά από το baseline της 1.24 (`V207-PILOT-READINESS-REPORT.md`):
- fingerprint `Xiaomi/river/river:14/UKN1.240806.017/V816.0.26.6.4.7.URTMIXM`, SDK 34.
- Ρυθμίσεις και Play Store **κλειδωμένες** (`pm disable-user`).
- 1 λογαριασμός, χρήστες 0 και 10 (`new_user`).

## 2. Απαγορεύεται (σε όλο τον έλεγχο)

- `adb install`, `adb uninstall`, `pm install`, `pm uninstall`.
- `pm disable`, `pm disable-user`, `pm enable`, `pm clear`, `pm grant`, `pm revoke`, `pm hide`.
- `settings put`, `settings delete`, `setprop`, `cmd ... set-...`, `appops set`.
- `am start` / `am broadcast` / `am instrument` / `am force-stop` / `input keyevent` από τον υπολογιστή.
- Πάτημα **Remove / Κατάργηση / Αφαίρεση**, **OK** σε παράθυρο διαγραφής, **Reset / Επαναφορά**, **Erase / Διαγραφή**, **Factory**, **Offline**, **Basic Mode / Βασική λειτουργία**.
- Αφαίρεση ή προσθήκη λογαριασμού. Αλλαγή γλώσσας. Είσοδος σε λογαριασμό.
- Factory Menu, Engineer Mode, Design Menu της Xiaomi.
- Δημιουργία, διαγραφή ή αλλαγή χρήστη Android. Ο χρήστης 0 και ο χρήστης 10 μένουν **ανέγγιχτοι**.
- `reboot`, ενημέρωση firmware, αλλαγή δικτύου.
- Καταγραφή ονομάτων ή e-mail λογαριασμών σε αρχείο, chat ή μήνυμα. Μόνο πλήθη, τύποι και hash.

Το script **δεν** ξεκλειδώνει τις Ρυθμίσεις. Δεν περιέχει καμία από τις παραπάνω εντολές.

## 3. Πριν ξεκινήσετε

1. Γραπτή έγκριση του ιδιοκτήτη για **αυτόν** τον έλεγχο (μέρος A). Χωριστή έγκριση για το μέρος B (οθόνες).
2. Δωμάτιο 113 **άδειο** (χωρίς επισκέπτη).
3. Υπολογιστής Windows, adb στο `<φάκελος platform-tools>`.
4. `.\adb.exe connect 192.168.10.24:5555` → `connected`.
5. Αντιγράψτε το script στον ίδιο φάκελο.
6. Προαιρετικό baseline με το υπάρχον script: `.\tv113.ps1 snap before-check` (μόνο ανάγνωση, χωρίς ονόματα).

## 4. Μέρος A: αυτόματη ανάγνωση (το script, χωρίς οθόνες)

```powershell
cd <φάκελος platform-tools>
powershell -executionpolicy bypass -file .\xiaomi113-account-readonly.ps1
```

Το script σταματά αμέσως αν ο κατασκευαστής δεν είναι Xiaomi ή το fingerprint δεν αρχίζει με `Xiaomi/`.
Γράφει σε φάκελο `xiaomi113-ro-<ημερομηνία>`. Ονόματα λογαριασμών → `acct#<hash8>`.

| # | Τι | Εντολή (μόνο ανάγνωση) | Τι αποδεικνύει | Πώς χρησιμοποιείται στο pack |
|---|---|---|---|---|
| A1 | Firmware | `getprop ro.build.fingerprint`, `ro.build.id`, `ro.build.version.incremental`, `ro.build.version.security_patch` | Ποιο ακριβώς firmware | `fingerprintPrefix` (π.χ. `Xiaomi/river/river:14/UKN1.240806.017/`). Αλλαγή firmware = νέο pack. |
| A2 | SDK | `getprop ro.build.version.sdk` | Έκδοση Android | Πεδίο `sdk` (αναμένεται 34). |
| A3 | Γλώσσα | `getprop persist.sys.locale`, `getprop ro.product.locale`, `settings get system system_locales` | Γλώσσα UI | Πεδίο `language` (`el` ή `en`). Ελληνικά → ελληνικές λέξεις και ελληνική λίστα απαγορευμένων. |
| A4 | Πακέτο Ρυθμίσεων | `pm path com.android.tv.settings`, `dumpsys package com.android.tv.settings` | Path (περιέχει `TwoPanel;`), έκδοση, activities, αν είναι κλειδωμένο | Πεδίο `googleTv` (TwoPanel). Τα activities δείχνουν αν η Xiaomi έχει δική της παραλλαγή. |
| A5 | Άλλες Ρυθμίσεις | `pm list packages -f` (φίλτρο settings / launcher / mitv / xiaomi) | Αν υπάρχει δεύτερη εφαρμογή Ρυθμίσεων της Xiaomi | Αν οι λογαριασμοί είναι σε άλλο πακέτο → **δεν** γράφεται pack (το εργαλείο δέχεται μόνο `com.android.tv.settings`). |
| A6 | Intents | `cmd package resolve-activity --brief --user 0 -a android.settings.SETTINGS` (και `SYNC_SETTINGS`, `ADD_ACCOUNT_SETTINGS`) | Ποιο activity ανοίγει | Επιβεβαίωση της διαδρομής. Κλειδωμένες Ρυθμίσεις → «No activity found» (αναμενόμενο). |
| A7 | Launcher | `cmd package resolve-activity --brief --user 0 -a android.intent.action.MAIN -c android.intent.category.HOME`, `pm path com.google.android.apps.tv.launcherx` | Ποιος launcher είναι HOME | Πεδίο `launcherx`. Άλλος launcher → η επιβεβαίωση «Remove account?» δεν θα είναι της Google → STOP για pack. |
| A8 | Λογαριασμοί | `dumpsys account` (το script κρατά μόνο πλήθη, τύπους, hash) | Πόσοι λογαριασμοί, ποιοι τύποι, σε ποιον χρήστη | Ο λογαριασμός ξενοδοχείου πρέπει να είναι `com.google` **στον χρήστη 0**. Αλλιώς NO_PROTECTED_ACCOUNT. |
| A9 | Χρήστες | `pm list users`, `am get-current-user`, `dumpsys user` (restrictions) | Χρήστες 0 και 10, ποιος είναι μπροστά | Το εργαλείο τρέχει μόνο με χρήστη 0 μπροστά. Σύγκριση πριν/μετά: ίδιοι χρήστες. |
| A10 | Κλείδωμα | `pm list packages -d --user N`, `pm list packages --user N` (settings, vending) για κάθε χρήστη | Τι είναι κλειδωμένο τώρα | Baseline. Πρέπει να είναι **ίδιο** στο τέλος. |
| A11 | Πακέτα | `pm list packages`, `pm list packages -3`, `dumpsys package gr.hotelcorali.tv` (έκδοση) | Corali, και ότι **δεν** υπάρχει `gr.hotelcorali.tv.accountcleanup` | Το εργαλείο δεν πρέπει να υπάρχει στην TV σε αυτή τη φάση. |
| A12 | Device admin | `dumpsys device_policy` (owner / admin / hotelcorali) | Χωρίς Device Owner | Επιβεβαίωση ότι ισχύουν τα όρια (χωρίς DO/PO). |
| A13 | Internet | `dumpsys connectivity` (φίλτρο VALIDATED / default network) | Η TV έχει επικυρωμένο internet | Κριτήριο υγείας πριν/μετά. |
| A14 | PMS | PMS → «Οθόνες δωματίων» → 113 online (με το μάτι) | Η Corali TV μιλά με το PMS | Κριτήριο υγείας πριν/μετά. |
| A15 | Ambient / Photos | `settings get secure screensaver_enabled / screensaver_components / screensaver_activate_on_sleep`, `dumpsys dreams`, `pm list packages` (photos, dreamx, backdrop) | Ποιο Ambient είναι ενεργό | Baseline. Μετά από αφαίρεση (στο πιλοτικό, όχι τώρα) πρέπει να μείνει ίδιο. |
| A16 | Οθόνη μπροστά | `dumpsys activity activities` (resumed), `dumpsys window` (focus) | Ποια εφαρμογή είναι μπροστά | Έλεγχος ότι η TV είναι στην αρχική οθόνη. |

Προαιρετικά (`-WithApkPull`): `adb pull` των APK των Ρυθμίσεων και του `launcherx` στον υπολογιστή.
- Γράφει **μόνο** στον υπολογιστή. Στην TV είναι ανάγνωση.
- Από τα APK βγαίνουν (εκτός TV, με `aapt2 dump resources`) οι λέξεις **σε ελληνικά ΚΑΙ αγγλικά** (`values-el`, `values`):
  `accounts_category_title`, `account_header_remove_account`, `account_remove`, και οι λέξεις του παραθύρου «Remove account?» του launcher.
- Έτσι παίρνουμε και τις δύο γλώσσες **χωρίς** αλλαγή γλώσσας στην TV.

## 5. Μέρος B: οθόνες με το χειριστήριο (χωριστή έγκριση)

**Προϋπόθεση:** οι Ρυθμίσεις είναι κλειδωμένες. Το script δεν ξεκλειδώνει.
- Ξεκλείδωμα **μόνο** με το κανονικό κουμπί «Ξεκλείδωμα» του PMS για την 113, με χρόνο επανακλειδώματος 30′.
- Αν ο ιδιοκτήτης δεν το εγκρίνει → παραλείπεται όλο το μέρος B.

Βήματα (ο τεχνικός κρατά το χειριστήριο, δεύτερο άτομο κοιτά την οθόνη):

1. Ρυθμίσεις (γρανάζι) από την αρχική οθόνη. Τίποτα άλλο.
   ```powershell
   .\xiaomi113-account-readonly.ps1 -WithUiDump -Screen 01-settings-home
   ```
2. Κατεβείτε στο «Λογαριασμοί και σύνδεση» / «Accounts & Sign In». **OK** μόνο για να μπείτε στη λίστα. Dump `02-accounts-list`.
3. Επιλέξτε τον λογαριασμό του ξενοδοχείου. **OK** μόνο για να ανοίξει η σελίδα του. Dump `03-account-detail`.
   - Μην πατήσετε καμία γραμμή μέσα στη σελίδα. Μόνο κάτω-πάνω για να φανούν όλες οι γραμμές. Dump `04-account-detail-scrolled`.
4. **BACK** τρεις φορές → αρχική οθόνη. Dump `05-home-after`.
5. Κλείδωμα από το PMS. Ξανατρέξτε το μέρος A (φάκελος «after») και συγκρίνετε (§7).

**B2: παράθυρο επιβεβαίωσης (προεπιλογή: ΟΧΙ).**
- Για να φανεί, πρέπει να πατηθεί η γραμμή «Κατάργηση λογαριασμού» / «Remove account». Αυτό ανοίγει παράθυρο. Το παράθυρο έχει κουμπί που **σβήνει**.
- Στην 113 ο λογαριασμός ξενοδοχείου είναι ο **μόνος**. Το παράθυρο θα είναι το «τελευταίος λογαριασμός» (reset ή offline). Ένα λάθος OK = επαναφορά εργοστασίου.
- **Σύσταση: να μη γίνει στην 113.** Οι λέξεις του παραθύρου παίρνονται από το APK (§4). Το ζωντανό παράθυρο καταγράφεται στο πιλοτικό με πεταχτούς λογαριασμούς.
- Μόνο αν ο ιδιοκτήτης το εγκρίνει **ρητά και χωριστά**:
  1. Πριν το πάτημα: δεύτερο άτομο επιβεβαιώνει ότι η εστίαση είναι στη γραμμή «Remove account» και όχι αλλού.
  2. Ένα OK στη γραμμή. **Κανένα άλλο πλήκτρο** εκτός από BACK μετά.
  3. Μην μετακινήσετε την εστίαση. Μην αγγίξετε OK/κέντρο.
  4. Dump `06-confirm-dialog` από τον υπολογιστή (και `-WithScreenshot` αν εγκριθεί).
  5. **BACK** αμέσως. Επιβεβαιώστε ότι το παράθυρο έκλεισε. Ξανά BACK ως την αρχική οθόνη.

Τι γράφει το dump (`-WithUiDump`):
- `uiautomator dump` → πρώτα στο `/dev/tty` (χωρίς αρχείο στην TV).
- Αν αποτύχει: **δεν γράφεται τίποτα στην TV** — η καταγραφή της οθόνης παραλείπεται (το script είναι αυστηρά μόνο-ανάγνωση).
- Στο αρχείο εξόδου: e-mail → `acct#<hash8>`, και τα κείμενα δίπλα σε e-mail (όνομα προσώπου) → `name#<hash8>`.
- Μαζί: πακέτο και activity της οθόνης.
- `-WithScreenshot` (`screencap` στον υπολογιστή): η εικόνα **δεν** καθαρίζεται. Μένει μόνο στον υπολογιστή. Πριν σταλεί, μαυρίζονται ονόματα/e-mail με το χέρι.

Από τα dumps παίρνουμε για το pack:
- `resource-id` (π.χ. `com.android.tv.settings:id/title`, `summary`, `decor_title`, `decor_subtitle`);
- κείμενα στη γλώσσα της TV (σύγκριση με τις λέξεις από το APK);
- πακέτο κάθε οθόνης (Settings ή `launcherx`), αν υπάρχει επικάλυψη Xiaomi;
- πώς φαίνεται ο λογαριασμός (όνομα ως τίτλος, e-mail ως περίληψη, όπως στον εξομοιωτή;).

## 6. ΣΤΟΠ (σταματάτε, δεν συνεχίζετε, στέλνετε ό,τι έχετε)

- Το script γράφει `STOP` (όχι Xiaomi, TV όχι συνδεδεμένη, fingerprint άλλο από `Xiaomi/`).
- Εμφανίζεται «Allow debugging?» στην TV και δεν είναι ο υπολογιστής του τεχνικού.
- Κάποια οθόνη γράφει Reset, Επαναφορά, Erase, Διαγραφή όλων, Factory, Offline, Basic Mode / Βασική λειτουργία.
- Εμφανίζεται παράθυρο που δεν περιμένατε. → BACK, μόνο BACK.
- Η εστίαση πάει σε κουμπί που σβήνει. → BACK.
- Υπάρχει επισκέπτης στο δωμάτιο ή λογαριασμός επισκέπτη στη λίστα.
- Ο χρήστης μπροστά δεν είναι ο 0 (`am get-current-user` ≠ 0).
- Οι Ρυθμίσεις δεν ξανακλειδώνουν από το PMS μέσα σε 2′.
- Η σύγκριση πριν/μετά δείχνει αλλαγή εκτός από μετρητές.
- Το redacted αρχείο περιέχει ακόμη όνομα ή e-mail. → Δεν στέλνεται. Διορθώνεται με το χέρι.

## 7. Έλεγχος μετά

```powershell
.\xiaomi113-account-readonly.ps1 -Out xiaomi113-ro-after
.\tv113.ps1 snap after-check
.\tv113.ps1 compare tv113-before-check tv113-after-check
```
PASS μόνο αν: ίδιοι χρήστες (0, 10), ίδιο πλήθος/τύποι λογαριασμών, ίδια κλειδωμένα πακέτα ανά χρήστη, ίδιο Ambient, internet VALIDATED, 113 online στο PMS.

## 8. Τι στέλνεται πίσω

- Ο φάκελος `xiaomi113-ro-*` **χωρίς** το `salt.txt` και χωρίς τα screenshots (εκτός αν μαυρίστηκαν).
- Τα APK (αν τραβήχτηκαν) μένουν τοπικά ή ανεβαίνουν χωριστά· δεν έχουν προσωπικά δεδομένα.
- Σύντομη σημείωση: τι έγινε, τι παραλείφθηκε, ώρα, ποιος.

## 9. Τι γίνεται μετά τα στοιχεία

1. Γράφεται pack, π.χ. `xiaomi-river-14-el`, στο `Selectors.java`:
   πρόθεμα fingerprint (A1), SDK (A2), γλώσσα (A3), `googleTv` (A4/A7), resource names (A4 + APK), λέξεις `gRemove` / `lOk` (APK + dump).
2. Ελληνική λίστα απαγορευμένων λέξεων (`DENY` / `DENY_LAUNCHER`): επαναφορά, διαγραφή, εργοστασ, εκτός σύνδεσης, βασική λειτουργία κ.λπ., από τις πραγματικές λέξεις του firmware.
3. JVM tests στο `AccountSelectorsTest` / `AccountCleanupTest`: το νέο pack επιλέγεται μόνο για αυτό το fingerprint/γλώσσα· άλλο firmware → `null`· ελληνικές λέξεις reset/offline → απαγορεύονται.
4. Εξομοιωτής: τα υπάρχοντα packs δεν αλλάζουν συμπεριφορά (CI πράσινο).
5. **Παρόλα αυτά: NO-GO για οτιδήποτε καταστροφικό.** Το pack δεν πατά τίποτα στην 113 μέχρι:
   - χωριστά εγκεκριμένο πιλοτικό με **πεταχτούς** λογαριασμούς (βήμα C του §7 της αναφοράς μηχανικής);
   - ο πραγματικός λογαριασμός ξενοδοχείου και ο χρήστης 10 να μπορούν να μείνουν ανέγγιχτοι (αλλιώς δεύτερη, δοκιμαστική TV);
   - ο διακόπτης λογαριασμών να μένει κλειστός σε όλα τα άλλα δωμάτια.
6. Αν τα στοιχεία δείξουν άλλη εφαρμογή Ρυθμίσεων, άλλο launcher ή λογαριασμό ξενοδοχείου εκτός χρήστη 0 → δεν γράφεται pack. Μένει ο χειροκίνητος έλεγχος από το προσωπικό.

### 9a. Εργαλείο: από τα στοιχεία στο προτεινόμενο pack (εκτός TV)

Τρέχει **μόνο στον υπολογιστή** με τον φάκελο που έφερε ο τεχνικός. Δεν μιλά με την TV, δεν τρέχει adb, δεν αλλάζει το `Selectors.java`.

```bash
aapt2 dump resources TvSettings.apk > settings-strings.txt        # από το -WithApkPull
aapt2 dump resources launcherx.apk > launcher-strings.txt
node android-tv/test/xiaomi113/make-selector-pack.mjs xiaomi113-ro-YYYYMMDD out-pack --strings settings-strings.txt --launcher-strings launcher-strings.txt
```

Έλεγχοι (P1–P9): Xiaomi fingerprint (ακριβές build) · SDK + γλώσσα (el/en) · είδος Ρυθμίσεων ίδιο με launcher · οι λέξεις των resources στη γλώσσα της TV · μία μόνο είσοδος «Λογαριασμοί» · γραμμή λογαριασμού με e-mail ως summary · σελίδα λογαριασμού με ταυτότητα και **μία** γραμμή κατάργησης, χωρίς λέξεις reset/offline · κουμπί επιβεβαίωσης launcher (από ζωντανό παράθυρο δεύτερου λογαριασμού **ή** υποψήφιες λέξεις για ανθρώπινο έλεγχο) · όλες οι φράσεις «όλη η συσκευή» του firmware πιάνονται από τη λίστα απαγορεύσεων.

Αποτέλεσμα: `READY_FOR_CODE_REVIEW` / `INCOMPLETE` / `NO_PACK` και η προτεινόμενη γραμμή Java. Ακόμη και με READY: code review, JVM tests και χωριστά εγκεκριμένο πιλοτικό με **πεταχτούς** λογαριασμούς πριν πατηθεί οτιδήποτε. Οι ελληνικές λέξεις απαγόρευσης (επαναφορ…, εργοστασ…, εκτός σύνδεσης, βασική λειτουργία, διαγραφή όλων) υπάρχουν ήδη στο component (μόνο αυστηρότερο).

## 10. GO / NO-GO

| Βήμα | Απόφαση σήμερα |
|---|---|
| Μέρος A (script, μόνο ανάγνωση) | **NO-GO μέχρι χωριστή έγκριση του ιδιοκτήτη** |
| `-WithApkPull` | Μαζί με το A, αν εγκριθεί ρητά |
| Μέρος B (ξεκλείδωμα από PMS + dumps, χωρίς Remove) | **NO-GO μέχρι χωριστή έγκριση** |
| B2 (παράθυρο επιβεβαίωσης) | **NO-GO**· σύσταση να μη γίνει στην 113 |
| Pack + JVM tests | GO μόνο αφού έρθουν τα στοιχεία (δεν αγγίζει συσκευή) |
| Οποιαδήποτε αφαίρεση λογαριασμού στην 113 | **NO-GO** μέχρι χωριστό πιλοτικό με πεταχτούς λογαριασμούς |
