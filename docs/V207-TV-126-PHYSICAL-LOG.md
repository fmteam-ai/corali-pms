# Corali TV 1.26 — ημερολόγιο φυσικής δοκιμής (Xiaomi 113)

Εγκρίσεις κατόχου **Ε1–Ε4: 2/12/2026**. Σειρά βημάτων: [V207-TV-126-PRE-INSTALL.md](V207-TV-126-PRE-INSTALL.md) §9.

## Βήμα 0 — Ταυτότητα build: **PASS**

| Στοιχείο | Τιμή |
|---|---|
| Source | `d3e3f19` (κώδικας TV)· υπογράφηκε από το `bf08edd` |
| Υπογραφή | run 46933158068, έγκριση environment `corali-tv-signing` από τον κάτοχο |
| Έκδοση | `versionCode='27' versionName='1.26'` (aapt) |
| Πιστοποιητικό | `CN=Corali TV, O=Hotel Corali, C=GR`, SHA-256 `cee37ab00d563e521b86b2f1a67ee5da413e4e9169a91906cf349bb3539bdb81` (v2 + v3) |
| APK SHA-256 | `4aba41db2730993e0047efcede41cf222812f43a6fd1a08297c32bc0089d045e` (127 632 bytes) |

Το SHA-256 είναι ίδιο σε τρία σημεία:
- το `.sha256` του job υπογραφής·
- τη μεταφορά, run 46933662276 (`corali-tv-1.26.apk: OK`)·
- το `public/downloads/corali-tv-1.26-pilot.apk` (commit 54eb476).

## Βήμα 1 — Baseline (μόνο ανάγνωση), 2/12/2026: **PASS**

Η εντολή εκτελέστηκε από τον υπολογιστή του κατόχου. Είναι μόνο ανάγνωση και θα ξανατρέξει ίδια μετά από κάθε βήμα:
```
.\adb -s 192.168.10.24:5555 shell "pm list users; echo ==0; pm list packages -d --user 0; echo ==10; pm list packages -d --user 10; echo ==R; dumpsys user | grep no_; echo ==O; dumpsys device_policy | grep -i owner; echo ==A; dumpsys account | grep -c Account.{; echo ==V; dumpsys package gr.hotelcorali.tv | grep versionName"
```

| Στοιχείο | Μέτρηση | Αναμενόμενο | |
|---|---|---|---|
| Χρήστες | `0:Κάτοχος:4c13` (running), `10:new_user:1010` | 0 και 10 | ✓ |
| Απενεργοποιημένα, χρήστης 0 | `com.android.tv.settings`, `com.android.vending`, `com.mediatek.dtv.tvinput.isdbtuner`, `com.mediatek.dtv.tvinput.atsctuner`, `com.iwedia.tvinput` | Ρυθμίσεις / Play Store κλειδωμένα (1.25) + 3 tuner του κατασκευαστή | ✓ |
| Απενεργοποιημένα, χρήστης 10 | μόνο `com.xiaomi.floatingframe` | μόνο floatingframe (Ρυθμίσεις / Play Store **ανοιχτά**) | ✓ |
| Περιορισμοί χρηστών | `no_safe_boot`, `no_sms`, `no_install_unknown_sources`, `no_config_wifi`, `no_config_credentials`, `no_outgoing_calls`, `no_wallpaper` (προεπιλογές του συστήματος) — **κανένα `no_add_user`** | κανένα `no_add_user` | ✓ |
| Device Owner | `Device Owner Type: -1` (κανένας) | κανένας | ✓ |
| Λογαριασμοί | 1 | — (καταγραφή) | ✓ |
| Έκδοση εφαρμογής | `versionName=1.25` | 1.25 | ✓ |

**Επιτρεπόμενη αλλαγή μετά το F1:** μόνο στο `==10` εμφανίζονται επιπλέον `com.android.tv.settings` και `com.android.vending`, και η έκδοση γίνεται 1.26. Οτιδήποτε άλλο σημαίνει STOP.

## Βήμα 2 — F1 εγκατάσταση 1.26, 2/12/2026: **PASS (μέτρηση TV)** · φωτογραφία κάρτας: εκκρεμεί

Η εγκατάσταση έγινε από τον υπολογιστή του κατόχου, με **έλεγχο SHA-256 πριν από την εγκατάσταση**:
```
.\adb -s 192.168.10.24:5555 install -r <corali-tv-1.26.apk>
```
Αποτέλεσμα: `Performing Streamed Install` · `Success`. Η ενημέρωση έγινε επί της υπάρχουσας εφαρμογής, χωρίς απεγκατάσταση. Το PMS δεν χρησιμοποιήθηκε εδώ: η ενημέρωση από το PMS είναι ήδη VERIFIED (1.24 → 1.25).

Έλεγχος μετά από 2′ (ίδια εντολή με το baseline):

| Στοιχείο | Baseline | Μετά | Επιτρέπεται; |
|---|---|---|---|
| Χρήστες | 0, 10 | 0, 10 | ✓ ίδιο |
| Απενεργοποιημένα, χρήστης 0 | settings, vending + 3 tuner | ίδια | ✓ ίδιο |
| Απενεργοποιημένα, χρήστης 10 | floatingframe | **+ `com.android.tv.settings`, + `com.android.vending`**, floatingframe | ✓ η αναμενόμενη αλλαγή |
| Περιορισμοί | χωρίς `no_add_user` | ίδιοι | ✓ ίδιο |
| Device Owner | -1 | -1 | ✓ ίδιο |
| Λογαριασμοί | 1 | 1 | ✓ ίδιο |
| Έκδοση | 1.25 | **1.26** | ✓ η αναμενόμενη αλλαγή |

**Αποτέλεσμα:** η 1.26 κλείδωσε μόνη της Ρυθμίσεις και Play Store του χρήστη 10, χωρίς εντολή από το PMS. Καμία άλλη αλλαγή.

## Βήμα 3 — F11 ανάκτηση R-ADB (τεχνικός χωρίς PMS), 2/12/2026: **PASS (μέτρηση TV + παρατήρηση κατόχου)**

| Ώρα (TV) | Ενέργεια | Μέτρηση | |
|---|---|---|---|
| 19:06:25 | `am force-stop gr.hotelcorali.tv; pm enable --user 0 com.android.tv.settings` | `Package com.android.tv.settings new state: enabled` · `pidof` κενό | ✓ |
| 19:08:57 | αναμονή ~2,5′ με την εφαρμογή σταματημένη | Settings **ακόμη ενεργές** (όχι στη λίστα απενεργοποιημένων) · `pidof` κενό | ✓ ο τεχνικός δεν μπλοκάρεται |
| ~19:09 | Ρυθμίσεις από το τηλεχειριστήριο | ο κάτοχος: «**άνοιξαν**» | ✓ |
| ~19:10 | η εφαρμογή Corali TV ανοίγει από το τηλεχειριστήριο | — | — |
| 19:12:27 | μέτρηση | `com.android.tv.settings` **ξανά απενεργοποιημένο** · `pidof` = 6870 | ✓ ξανακλείδωσε μόνη της ≤ 2′ |

Τίποτα άλλο δεν άλλαξε στον χρήστη 0: vending και τα 3 tuner είναι όπως πριν.

## Βήμα 4 — F6 επανεκκίνηση με την TV κλειδωμένη, 2/12/2026: **PASS (μέτρηση TV)**

- **Ενέργεια:** `adb reboot`.
- **Μέτρηση στις 19:14:48:** `up 1 min`.
  - Το ADB ξανασυνδέθηκε (R2 ξανά PASS).
  - Χρήστες: 0 και 10, χωρίς αλλαγή.
  - Χρήστης 0: settings και vending απενεργοποιημένα (+ 3 tuner).
  - Χρήστης 10: settings, vending, floatingframe.
  - Η εφαρμογή ξεκίνησε μόνη της: `pidof` = 4163.
  - Έκδοση: 1.26.
- **Συμπέρασμα:** η TV έμεινε κλειδωμένη σε όλους τους χρήστες μετά την επανεκκίνηση.

## Βήμα 5 — Ξεκλείδωμα από το PMS (δοκιμή settings_lock 15′ έως 20:32 ώρα Ελλάδας), 2/12/2026: **PASS (μέτρηση TV)**

- **Ενέργεια:** «Ξεκλείδωμα» στην κάρτα 113 → OK.
- **Μέτρηση στις 19:23:37 (ώρα TV):**
  - χρήστης 0: απενεργοποιημένα μόνο τα 3 tuner, ενώ `settings` και `vending` είναι **ενεργά**·
  - χρήστης 10: απενεργοποιημένο μόνο το `floatingframe`, ενώ `settings` και `vending` είναι **ενεργά**.
- **Συμπέρασμα:**
  - Το ξεκλείδωμα άνοιξε **μόνο** όσα είχε κλειδώσει η Corali TV, σε κάθε χρήστη.
  - Τα tuner του κατασκευαστή και το `floatingframe` έμειναν όπως ήταν. Η προηγούμενη κατάσταση των άλλων πακέτων διατηρήθηκε.
