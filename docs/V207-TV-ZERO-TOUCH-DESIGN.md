# Corali TV v207 / Android 1.22 — Zero-touch καταχώριση TV από το PMS

Κατάσταση: **ΣΧΕΔΙΑΣΜΟΣ** (1/12/2026). Έγκριση ιδιοκτήτη: μόνο ανάπτυξη και δοκιμές σε dev/test.
Αυτός ο σχεδιασμός **δεν** εγκρίνει:
- αλλαγή στην παραγωγή·
- εγκατάσταση APK σε πραγματικές TV·
- αλλαγή του `TV_APP_LATEST` (μένει 1.20)·
- αλλαγή σε ενεργές ρυθμίσεις ή πολιτικές TV.

---

## 1. Αρχιτεκτονική

```
 TV (Corali TV 1.22)                          PMS / Booking (v207)                         Προσωπικό (PMS)
 ───────────────────                          ────────────────────                         ───────────────
 1ο άνοιγμα: δημιουργεί ζεύγος κλειδιών
 EC P-256 στο Android Keystore
 (μη εξαγώγιμο)
        │ POST /api/public/tv2/register
        │  bootstrap + public key + μοντέλο/firmware/caps
        │  + attestation (αν υπάρχει) + υπογραφή
        ├──────────────────────────────────────▶ tv_devices: PENDING
        │                                        προφίλ μοντέλου (πρόταση)
        │                                                                    ◀── «Νέες TV σε αναμονή»
        │                                                                        μοντέλο · firmware · IP · ώρα
        │                                                                        [Αναγνώριση] [Δωμάτιο ▼] [Καταχώριση]
        │                                        tv_devices: ACTIVE, room=113, binding v1  ◀──┘ (audit)
        │ GET  /api/public/tv2/challenge  (nonce, 60 s, μίας χρήσης)
        │ POST /api/public/tv2/session    (υπογραφή nonce με το ιδιωτικό κλειδί)
        ├──────────────────────────────────────▶ επαλήθευση → συνεδρία 24 h (HttpOnly cookie στο WebView)
        │ σελίδα καλωσορίσματος, εντολές, ήχος,
        │ καθαρισμός — μόνο με τη συνεδρία
```

**Αρχές:**
- **Κανένας κωδικός στην TV.**
- **Ο server ποτέ δεν βλέπει το ιδιωτικό κλειδί.**
- **Η αντιστοίχιση σε δωμάτιο γίνεται μόνο από το PMS.**
- Πριν από την καταχώριση, η TV δείχνει **μόνο το λογότυπο** (καμία φόρμα, κανένα στοιχείο).
- Κάθε λειτουργία ενεργοποιείται μόνο όταν το **εγκεκριμένο προφίλ** του μοντέλου και του firmware λέει VERIFIED. Η δήλωση της TV μόνη της δεν αρκεί.

---

## 2. Μοντέλο ασφαλείας

### 2.1 Ταυτότητα συσκευής
- **Κλειδί:** `KeyPairGenerator("EC", "AndroidKeyStore")`, P-256, `PURPOSE_SIGN`, `SHA256withECDSA`.
  - Μη εξαγώγιμο.
  - StrongBox αν υπάρχει, αλλιώς TEE, αλλιώς λογισμικό. Το επίπεδο καταγράφεται.
- **Ταυτότητα:** `deviceId = base32(SHA-256(SPKI))[0..16]`. Παράγεται από το δημόσιο κλειδί, άρα δεν πλαστογραφείται χωρίς το ιδιωτικό.
- **Attestation:** `setAttestationChallenge(nonce)`. Η αλυσίδα πιστοποιητικών στέλνεται και επαληθεύεται στον server.
  - Αποτελέσματα: `HARDWARE_VERIFIED` (TEE/StrongBox, chain έως Google root, σωστό challenge), `SOFTWARE` ή `NONE`.
  - **Περιορισμός (τεκμηριωμένος):** πολλές TV/box δεν δίνουν αξιόπιστο hardware attestation. Γι' αυτό η attestation **δεν** εξουσιοδοτεί τίποτα μόνη της. Η **ρίζα εμπιστοσύνης είναι η καταχώριση από το PMS**, και η attestation εμφανίζεται μόνο ως ένδειξη («υλικό επιβεβαιωμένο / όχι»).
- **Δέσμευση σε ξενοδοχείο:** κάθε υπογραφή καλύπτει `corali-tv2|<owner_id>|<origin>|<deviceId>|<purpose>|<nonce>|<ts>`. Μια υπογραφή για άλλο ξενοδοχείο, origin ή σκοπό απορρίπτεται.

### 2.2 Κοινός σύνδεσμος bootstrap
- Ένα **bootstrap secret ανά ξενοδοχείο** (256 bit). Το PMS κρατά μόνο το SHA-256 του. Αλλάζει από το PMS («Νέος σύνδεσμος εγκατάστασης»).
- Η εφαρμογή το παίρνει μία φορά, στην εγκατάσταση, από:
  - το URL λήψης (`booking.hotelcorali.gr/tvapp?b=…`, που ο εγκαταστάτης ανοίγει στο Downloader), ή
  - QR στην οθόνη του PMS.

  Δεν είναι κωδικός δωματίου και δεν αφορά τον επισκέπτη.
- **Κλεμμένος σύνδεσμος:** επιτρέπει **μόνο** τη δημιουργία αιτήματος PENDING. Δεν δίνει κανένα στοιχείο και καμία εντολή.
  - Όριο αιτημάτων: 20 PENDING ανά ξενοδοχείο, 10 ανά IP την ώρα. Τα PENDING λήγουν σε 24 h.
  - Το PMS δείχνει IP, μοντέλο και attestation.
  - Η αλλαγή του secret δεν επηρεάζει TV που είναι ήδη καταχωρισμένες.

### 2.3 Αποφυγή replay, πλαστογράφησης και αντιγραφής
- **Challenge:** 32 τυχαία bytes, μίας χρήσης, λήγει σε 60 s, δεμένο σε `deviceId` και σκοπό (`session` / `claim` / `report` / `command-ack`). Αποθηκεύεται μόνο το hash του και διαγράφεται με τη χρήση. Ανοχή ρολογιού: ±120 s.
- **Πλαστή καταχώριση:** χωρίς έγκριση στο PMS δεν υπάρχει πρόσβαση. Η έγκριση δείχνει ποιος, πότε και από πού.
- **Αντιγραφή ταυτότητας:** το ιδιωτικό κλειδί δεν βγαίνει από το Keystore. Η αντιγραφή των αρχείων της εφαρμογής δεν το μεταφέρει.
- **Reinstall / factory reset:** νέο κλειδί, άρα νέα συσκευή PENDING. Η παλιά μένει ACTIVE μέχρι να την αντικαταστήσει ή να την ανακαλέσει το προσωπικό. Το PMS το επισημαίνει: «ίδιο μοντέλο, ίδιο δίκτυο, πιθανή επανεγκατάσταση της TV 113».

### 2.4 Ανάκληση και αντικατάσταση
- **Ανάκληση:** `REVOKED`. Όλες οι συνεδρίες σβήνονται αμέσως, το `binding_version` του δωματίου αυξάνεται, και τα παλιά αποδεικτικά καθαρισμού δεν γίνονται πλέον δεκτά.
- **Αντικατάσταση:** καταχώριση νέας συσκευής στο ίδιο δωμάτιο. Η παλιά γίνεται **αυτόματα** `REPLACED`, με τα ίδια αποτελέσματα όπως η ανάκληση, σε μία συναλλαγή.
- **Τίποτα δεν διαγράφεται.** Οι εγγραφές μένουν για το ιστορικό.

### 2.5 Audit
Κάθε ενέργεια περνά από το `audited()`, με τα αντίστοιχα events:
- `tv_device.registered`, `approved`, `room_changed`, `replaced`, `revoked`·
- `tv_profile.verified`, `tv_profile.capability_revoked`·
- `tv_bootstrap.rotated`.

Υπάρχει επίσης ιστορικό ανά συσκευή (`tv_device_events`) για την οθόνη διαχείρισης.

### 2.6 Συμβατότητα
- **1.21** (συμμετρικό κλειδί): συνεχίζει όπως στη v206.
- **Αναβάθμιση 1.21 → 1.22:** η TV αποδεικνύει την **εγκεκριμένη** ταυτότητά της με το παλιό κλειδί και, στο ίδιο αίτημα, καταχωρεί το νέο δημόσιο κλειδί. Κρατά το δωμάτιο χωρίς νέα έγκριση, γιατί είναι η ίδια εγκεκριμένη εγκατάσταση.
- **≤ 1.20 / browser:** συνεχίζουν με τη ζεύξη της v206, χωρίς κωδικό στην οθόνη (§3.4).

---

## 3. Βάση δεδομένων

Όλες οι αλλαγές είναι **προσθήκες**, ασφαλείς για PostgreSQL 10: κανένα `ADD COLUMN … CHECK`· τα CHECK μόνο μέσα σε `CREATE TABLE`. Η v206 τις αγνοεί, οπότε το rollback δουλεύει.

```sql
-- 3.1 Συσκευές (1.22+)
CREATE TABLE IF NOT EXISTS tv_devices (
  id BIGSERIAL PRIMARY KEY,
  owner_id TEXT NOT NULL,
  device_id TEXT NOT NULL,                     -- base32(SHA-256(SPKI))[0..16]
  public_key_spki TEXT NOT NULL,               -- base64 DER, P-256
  status TEXT NOT NULL CHECK (status IN ('PENDING','ACTIVE','REPLACED','REVOKED','REJECTED','EXPIRED')),
  tv_screen_id BIGINT,                         -- δωμάτιο (μέσω της οθόνης του)· NULL όσο είναι PENDING
  binding_version BIGINT NOT NULL DEFAULT 0,
  manufacturer TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', device_name TEXT NOT NULL DEFAULT '',
  android_release TEXT NOT NULL DEFAULT '', sdk_int INTEGER, build_fingerprint TEXT NOT NULL DEFAULT '',
  app_version INTEGER, caps_json TEXT NOT NULL DEFAULT '{}',
  attestation TEXT NOT NULL DEFAULT 'NONE' CHECK (attestation IN ('NONE','SOFTWARE','HARDWARE_VERIFIED','INVALID')),
  key_security TEXT NOT NULL DEFAULT '' ,       -- STRONGBOX | TEE | SOFTWARE (δήλωση της TV)
  profile_id BIGINT, first_ip TEXT NOT NULL DEFAULT '', last_ip TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL, last_seen_at BIGINT NOT NULL, expires_at BIGINT,
  decided_at BIGINT, decided_by TEXT, replaced_by BIGINT, legacy_install_id TEXT,
  UNIQUE(owner_id, device_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS tv_devices_one_active ON tv_devices(owner_id, tv_screen_id) WHERE status='ACTIVE';

-- 3.2 Challenges (μίας χρήσης)
CREATE TABLE IF NOT EXISTS tv_device_challenges (
  nonce_hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL, device_id TEXT NOT NULL,
  purpose TEXT NOT NULL, expires_at BIGINT NOT NULL
);

-- 3.3 Bootstrap ανά ξενοδοχείο
CREATE TABLE IF NOT EXISTS tv_bootstrap (
  owner_id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, rotated_at BIGINT NOT NULL, rotated_by TEXT NOT NULL
);

-- 3.4 Προφίλ μοντέλων και επαληθεύσεις
CREATE TABLE IF NOT EXISTS tv_profiles (
  id BIGSERIAL PRIMARY KEY, owner_id TEXT NOT NULL,
  match_manufacturer TEXT NOT NULL, match_model TEXT NOT NULL,   -- κανονικοποιημένα (lowercase, χωρίς κενά)
  label TEXT NOT NULL, spec_json TEXT NOT NULL,                  -- §5
  approved_at BIGINT, approved_by TEXT, created_at BIGINT NOT NULL,
  UNIQUE(owner_id, match_manufacturer, match_model)
);
CREATE TABLE IF NOT EXISTS tv_profile_verifications (
  id BIGSERIAL PRIMARY KEY, owner_id TEXT NOT NULL, profile_id BIGINT NOT NULL,
  capability TEXT NOT NULL, build_fingerprint TEXT NOT NULL,     -- firmware στο οποίο αποδείχθηκε
  result TEXT NOT NULL CHECK (result IN ('PASS','FAIL','REVOKED')),
  method TEXT NOT NULL, evidence_json TEXT NOT NULL DEFAULT '{}',
  device_id TEXT, at BIGINT NOT NULL, by_user TEXT NOT NULL
);

-- 3.5 Ιστορικό συσκευής
CREATE TABLE IF NOT EXISTS tv_device_events (
  id BIGSERIAL PRIMARY KEY, owner_id TEXT NOT NULL, device_id TEXT NOT NULL,
  kind TEXT NOT NULL, detail_json TEXT NOT NULL DEFAULT '{}', at BIGINT NOT NULL, by_user TEXT
);

-- 3.6 Ζεύξη παλιάς TV χωρίς κωδικό (§3.4)
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS legacy_pair_armed_until BIGINT;
ALTER TABLE tv_screens ADD COLUMN IF NOT EXISTS legacy_pair_armed_by TEXT;
```

### 3.4 Παλιές TV (≤ 1.20) χωρίς κωδικό στην οθόνη
- Η οθόνη μιας παλιάς TV χωρίς ζεύξη δείχνει **μόνο λογότυπο**.
- Στο PMS: «Σύνδεση TV» στο δωμάτιο. Το δωμάτιο «οπλίζεται» για 10 λεπτά. Το **πρώτο** αίτημα της σελίδας του δωματίου μέσα σε αυτό το διάστημα γίνεται η ζευγμένη TV (cookie, όπως στη v206).
- Μετά λήγει, και κάθε άλλο αίτημα δεν παίρνει τίποτα.
- Το PMS δείχνει ποια συσκευή συνδέθηκε (ώρα, IP, εφαρμογή) και έχει κουμπί «Δεν ήταν αυτή — αποσύνδεση».
- **Γνωστός κίνδυνος:** όποιος έχει ήδη τον σύνδεσμο και τον ανοίξει μέσα στο 10λεπτο προλαβαίνει. Γι' αυτό το προσωπικό οπλίζει **μόνο** τη στιγμή που ανοίγει η TV. Η 1.22 το εξαλείφει.

---

## 4. API

Όλα σε `booking.hotelcorali.gr` (όπου ανοίγει η σελίδα της TV). JSON, `Cache-Control: no-store`. Σφάλματα: `{ ok:false, error:"CODE" }`.

| Μέθοδος / διαδρομή | Είσοδος | Έξοδος | Ασφάλεια |
|---|---|---|---|
| `POST /api/public/tv2/register` | `{ bootstrap, spki, device:{manufacturer,model,deviceName,androidRelease,sdkInt,buildFingerprint,appVersion,keySecurity}, caps:{…}, attestation:[certs…]?, sig }` (`sig` = υπογραφή του `register|bootstrapHash|spki|ts`) | `{ ok, deviceId, status:"PENDING"\|"ACTIVE" }` | bootstrap · απόδειξη κατοχής · όρια · ποτέ στοιχεία δωματίου |
| `GET /api/public/tv2/challenge?device=…&purpose=…` | — | `{ nonce, expiresAt }` | 30/λεπτό ανά συσκευή |
| `POST /api/public/tv2/session` | `{ deviceId, nonce, ts, sig }` | ACTIVE: `{ ok, room, screenUrl, bindingVersion, profile:{effective caps}, session, expiresAt }` · PENDING: `{ ok:false, error:"PENDING" }` | υπογραφή · nonce μίας χρήσης · ±120 s |
| `POST /api/public/tv2/report` | `{ deviceId, nonce, ts, sig, device, caps }` | `{ ok }` | αλλαγή firmware → οι δυνατότητες πέφτουν σε UNVERIFIED (§5.3) |
| `POST /api/public/tv2/upgrade` (1.21 → 1.22) | παλιά απόδειξη (installId + device key) + νέο `spki` + `sig` | `{ ok, deviceId, status:"ACTIVE" }` | μόνο για εγκεκριμένη εγκατάσταση 1.21 |
| Υπάρχοντα `/api/public/tv/<token>/…` | + συνεδρία tv2 | ίδια | `mayActAsTv` δέχεται συνεδρία tv2 |
| `GET /api/pms/tv-devices` | — | `{ pending[], devices[], profiles[], bootstrap:{rotatedAt} }` | `reservations.read` |
| `POST /api/pms/tv-devices` | `action`: `approve {deviceId, screenId}` · `reject` · `move {deviceId, screenId}` · `revoke` · `identify` · `rotate_bootstrap` · `arm_legacy {screenId}` · `disarm_legacy` | `{ ok, … }` | `integrations.write` · origin · audit |
| `POST /api/pms/tv-profiles` | `approve_profile` · `record_verification {profileId, capability, buildFingerprint, result, method, evidence}` · `revoke_capability` | `{ ok }` | `integrations.write` · audit |

«**Αναγνώριση**»: στέλνει στη συγκεκριμένη TV (PENDING) εντολή να αναβοσβήσει το λογότυπο για 10 s, χωρίς κείμενο ή κωδικό. Χρησιμεύει όταν στήνονται πολλές TV μαζί, ώστε ο εγκαταστάτης να ξέρει ποια είναι ποια.

---

## 5. Προδιαγραφή προφίλ TV

```json
{
  "label": "HORIZON 43HQ8590U/D",
  "match": { "manufacturer": "horizon", "model": "43hq8590u/d" },
  "volume": { "min": 5, "max": 60, "default_on": 20 },
  "capabilities": {
    "volume_control":   { "status": "SUPPORTED_VERIFIED",   "mechanism": "audiomanager" },
    "settings_lock":    { "status": "SUPPORTED_UNVERIFIED", "mechanism": "menulock" },
    "standby":          { "status": "SUPPORTED_VERIFIED",   "mechanism": "black_screen" },
    "wake":             { "status": "NEEDS_STAFF",          "mechanism": "ir" },
    "power_control":    { "status": "SUPPORTED_VERIFIED",   "mechanisms": ["ir","plug"] },
    "privacy_cleanup":  { "status": "SUPPORTED_VERIFIED",   "mechanism": "self_adb", "apps": ["com.google.android.youtube.tv","com.netflix.ninja"] },
    "apps":             ["youtube","netflix","prime","disney","ytmusic"]
  },
  "permissions": ["SYSTEM_ALERT_WINDOW","device_admin","adb_wireless"],
  "notes": "lockNow = device sleep (firmware)· wake μόνο με IR"
}
```

### 5.1 Καταστάσεις δυνατότητας
- **SUPPORTED_VERIFIED:** αποδείχθηκε σε αυτό το μοντέλο **και** σε αυτό το firmware (εγγραφή PASS), με έγκριση από admin.
- **SUPPORTED_BUT_UNVERIFIED:** υποστηρίζεται θεωρητικά ή μόνο κατά δήλωση της TV. **Δεν εκτελείται αυτόματα.**
- **UNSUPPORTED:** δεν υπάρχει.
- **NEEDS_STAFF:** μόνο χειροκίνητα, από το προσωπικό.

### 5.2 Ενεργή δυνατότητα συσκευής
Μια δυνατότητα είναι ενεργή σε μια συσκευή μόνο όταν ισχύουν **όλα**:
1. Το προφίλ λέει VERIFIED για **αυτό** το firmware (`build_fingerprint`).
2. Η TV αναφέρει ότι υποστηρίζει τη δυνατότητα και έχει την άδεια.
3. Η συσκευή είναι ACTIVE.

Αλλιώς η δυνατότητα είναι ανενεργή, και το PMS δείχνει γιατί.

### 5.3 Αλλαγή firmware και άγνωστα μοντέλα
- **Αλλαγή firmware:** όλες οι δυνατότητες γίνονται SUPPORTED_BUT_UNVERIFIED για αυτή τη συσκευή μέχρι νέα επαλήθευση. Το PMS ειδοποιεί.
- **Άγνωστο μοντέλο:** προφίλ «Γενικό (ασφαλές)», με μόνο καλωσόρισμα και μηνύματα. Ήχος μόνο ανάγνωση. Κανένα κλείδωμα, καθαρισμός, standby ή εντολή.

### 5.4 Αρχικά προφίλ
Η κατάσταση κάθε δυνατότητας **προκύπτει από τα υπάρχοντα αποδεικτικά**: pilot 112/113, docs `TV-MENU-LOCK-1.16`, `TV-POWER-v167`. Ό,τι δεν έχει αποδειχθεί ξεκινά ως UNVERIFIED.
- **Xiaomi TV A Pro 43"**
- **HORIZON 43HQ8590U/D**

### 5.5 Ετυμηγορία καθαρισμού
Το `privacy_cleanup` είναι VERIFIED μόνο αν ισχύουν όλα:
- PASS σε ελεγχόμενη δοκιμή στο μοντέλο και στο firmware·
- ρητή έγκριση του προφίλ από admin·
- ισχύουν και οι κανόνες της v206 (πλήρη αποδεικτικά → READY).

Αλλιώς ισχύει το NEEDS STAFF: ο χειροκίνητος έλεγχος και το «Ελέγχθηκε». **Ποτέ READY χωρίς αποδεικτικά.**

---

## 6. Οθόνη PMS «Τηλεοράσεις»

**Νέες TV σε αναμονή:** για κάθε μία φαίνονται μοντέλο, firmware, εφαρμογή, attestation, IP, ώρα και «πιθανή επανεγκατάσταση της …». Ενέργειες: **[Αναγνώριση]**, **[Δωμάτιο ▼]**, **[Καταχώριση]**, **[Απόρριψη]**.

**Ανά δωμάτιο:** συσκευή, κατάσταση σύνδεσης, ενεργό προφίλ, δυνατότητες με ετικέτα κατάστασης, firmware. Ενέργειες: **[Αλλαγή δωματίου]**, **[Αντικατάσταση]**, **[Αποσύνδεση]**.

**Προφίλ:** λίστα μοντέλων, δυνατότητες ανά firmware, **[Καταγραφή επαλήθευσης]**, **[Ανάκληση δυνατότητας]**.

**Ιστορικό:** audit ανά συσκευή.

**Ρυθμίσεις:** σύνδεσμος εγκατάστασης (QR) και **[Νέος σύνδεσμος εγκατάστασης]**.

---

## 7. Σχέδιο υλοποίησης

| # | Βήμα | Παραδοτέο |
|---|---|---|
| 1 | Σχήμα (§3) + core (καθαρές συναρτήσεις: επαλήθευση υπογραφής P-256/SPKI, κανόνες καταστάσεων, ενεργές δυνατότητες, ταίριασμα προφίλ) | `scripts/tv2-core.mjs` + unit tests |
| 2 | Βάση: register / challenge / session / report / approve / move / revoke / replace / upgrade | `scripts/tv2.mjs` + PGlite tests |
| 3 | API public + PMS, `mayActAsTv` + συνεδρία tv2 | routes + tests |
| 4 | Attestation (X.509 chain, challenge, έως Google root· χωρίς να εξουσιοδοτεί) | `scripts/tv2-attestation.mjs` + tests με δοκιμαστικά πιστοποιητικά |
| 5 | Προφίλ: αρχικά Xiaomi / HORIZON, ασφαλές γενικό, επαληθεύσεις, firmware | tests |
| 6 | Παλιά TV χωρίς κωδικό (§3.4) | tests |
| 7 | Οθόνη PMS «Τηλεοράσεις» | UI + i18n |
| 8 | Android 1.22: Keystore, register, challenge/session, report, upgrade από 1.21, «Αναγνώριση» | Java + unit tests (χωρίς συσκευή) |
| 9 | QA ροή F24 με πραγματικό HTTP και προσομοιωμένη TV (Node, ίδιο πρωτόκολλο) | `release-qa.mjs` |
| 10 | Build, red team από ανεξάρτητους sub-agents, διορθώσεις | αναφορά |
| 11 | Δοκιμή στο test environment (χωρίς πραγματικές TV) | αποτελέσματα |
| 12 | **Ξεχωριστή έγκριση** για δοκιμή στις δύο πραγματικές TV | — |

---

## 8. Πίνακας δοκιμών αποδοχής

| # | Σενάριο | Αναμενόμενο | Αυτόματο test |
|---|---|---|---|
| T01 | Πρώτη εγκατάσταση | PENDING, η TV δείχνει μόνο λογότυπο, καμία φόρμα | ✔ |
| T02 | Καταχώριση από PMS | ACTIVE στο δωμάτιο, συνεδρία, καλωσόρισμα· audit | ✔ |
| T03 | Άγνωστη συσκευή / μοντέλο | γενικό προφίλ, καμία εντολή/κλείδωμα/καθαρισμός | ✔ |
| T04 | Πλαστή εγγραφή (λάθος υπογραφή, ξένο SPKI, άλλο ξενοδοχείο) | απόρριψη | ✔ |
| T05 | Κλεμμένος κοινός σύνδεσμος | μόνο PENDING, όρια, καμία πρόσβαση· αλλαγή bootstrap | ✔ |
| T06 | Replay (ίδιο nonce, παλιό ts, άλλος σκοπός) | απόρριψη | ✔ |
| T07 | Αλλαγή δωματίου | νέο binding, οι παλιές συνεδρίες άκυρες, κανένα στοιχείο του παλιού δωματίου | ✔ |
| T08 | Αντικατάσταση TV | παλιά REPLACED, καμία πρόσβαση, νέα ACTIVE | ✔ |
| T09 | Reinstall / factory reset | νέα PENDING· η παλιά δεν αλλάζει μέχρι απόφαση· «πιθανή επανεγκατάσταση» | ✔ |
| T10 | Αλλαγή firmware | δυνατότητες → UNVERIFIED, ειδοποίηση | ✔ |
| T11 | Απώλεια / επαναφορά σύνδεσης | νέα συνεδρία με challenge, χωρίς νέα έγκριση | ✔ |
| T12 | Profile mismatch (η TV δηλώνει κάτι που δεν έχει επαληθευτεί) | ανενεργό | ✔ |
| T13 | Checkout privacy | READY μόνο με VERIFIED προφίλ + πλήρη αποδεικτικά· αλλιώς NEEDS STAFF | ✔ |
| T14 | Αναβάθμιση 1.21 → 1.22 | ίδιο δωμάτιο, χωρίς νέα έγκριση, μόνο με απόδειξη του παλιού κλειδιού | ✔ |
| T15 | Παλιά TV ≤ 1.20 | λογότυπο, χωρίς κωδικό· «Σύνδεση TV» στο PMS (10′)· εκτός παραθύρου τίποτα | ✔ |
| T16 | Ανάκληση | συνεδρίες σβήνονται αμέσως, όλα τα endpoints αρνούνται | ✔ |
| T17 | Regression Corali TV (καλωσόρισμα, μηνύματα, αιτήματα, βοηθός, ήχος, standby, εντολές, 1.20/1.21) | αμετάβλητα | ✔ |
| T18 | PG10 / rollback σε v206 | σχήμα μόνο προσθήκες· η v206 δουλεύει πάνω του | ✔ (πρόβα) |
| T19 | Πραγματικές TV (Xiaomi, HORIZON) | επαλήθευση προφίλ | **με ξεχωριστή έγκριση** |

---

## 9. Τι δεν αλλάζει
- Παραγωγή.
- Πραγματικές TV.
- `TV_APP_LATEST` = 1.20.
- Ενεργές πολιτικές TV.
- Η v206 στην παραγωγή.
