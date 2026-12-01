# Corali TV v207 / Android 1.22 — Zero-touch καταχώριση TV από το PMS

**Κατάσταση: ΣΧΕΔΙΑΣΜΟΣ, αναθεώρηση 2 (1/12/2026).** Έγκριση ιδιοκτήτη: μόνο ανάπτυξη και δοκιμές σε dev/test.

Ο σχεδιασμός **δεν** εγκρίνει:
- αλλαγή στην παραγωγή·
- εγκατάσταση APK σε πραγματικές TV·
- αλλαγή του `TV_APP_LATEST` (μένει 1.20)·
- ενεργοποίηση νέων πολιτικών TV.

**Αλλαγές της αναθεώρησης 2, σύμφωνα με το design review του ιδιοκτήτη:**

| # | Απαίτηση | Τι άλλαξε |
|---|---|---|
| R1 | Καμία ζεύξη «πρώτου αιτήματος» | Αφαιρέθηκε το παράθυρο 10′. Οι TV ≤ 1.20 κρατούν τη ζεύξη της v206 με κωδικό στη φυσική TV (§3.4) |
| R2 | Fail-closed δυνατότητες | Κάθε δυνατότητα χρειάζεται δικό της PASS για μοντέλο + firmware + μηχανισμό. Όλα τα αρχικά προφίλ ξεκινούν **ανενεργά** (§5) |
| R3 | Σκλήρυνση bootstrap | **Κανένα μυστικό σε URL.** Η καταχώριση γίνεται δεκτή μόνο μέσα σε **παράθυρο εγκατάστασης** που ανοίγει το προσωπικό από το PMS. Η έγκριση απαιτεί **οπτική συσχέτιση** με τη φυσική TV (§2.2, §2.7) |
| R4 | Πρόσθετες δοκιμές | T20–T31 (§8) |

---

## 1. Αρχιτεκτονική

```
 Εγκαταστάτης (PMS)                 TV (Corali TV 1.22)                         PMS / Booking (v207)
 ──────────────────                 ───────────────────                         ────────────────────
 «Νέα εγκατάσταση TV»                                                           install window: 30′, ≤ N συσκευές
  (ανοίγει παράθυρο)  ─────────────────────────────────────────────────────────▶ (audit)
                                    1ο άνοιγμα: κλειδί EC P-256
                                    στο Android Keystore (μη εξαγώγιμο)
                                    POST /api/public/tv2/register
                                     public key + μοντέλο/firmware/caps
                                     + attestation (αν υπάρχει) + υπογραφή  ─────▶ δεκτό ΜΟΝΟ μέσα στο παράθυρο
                                    οθόνη: μόνο λογότυπο                          tv_devices: PENDING
 «Νέες TV σε αναμονή»  ◀───────────────────────────────────────────────────────
 [Αναγνώριση] ───────────────────────────────────────────────────────────────▶ εντολή identify (υπογεγραμμένο ack)
                                    60″: οπτικό αποτύπωμα (3 σύμβολα/χρώματα
                                    από το κλειδί της TV) ◀───────────────────
 PMS δείχνει το ίδιο αποτύπωμα · «Ταιριάζει» + [Δωμάτιο ▼] [Καταχώριση] ─────▶ ACTIVE, δωμάτιο, binding (audit)
                                    challenge → υπογραφή → συνεδρία 24 h ─────▶ καλωσόρισμα / εντολές / καθαρισμός
```

**Αρχές:**
- Καμία πληκτρολόγηση στην TV.
- Κανένα μυστικό σε URL.
- Ο server δεν βλέπει ποτέ το ιδιωτικό κλειδί.
- Η αντιστοίχιση σε δωμάτιο γίνεται **μόνο** από εξουσιοδοτημένο χρήστη του PMS, **μετά** από οπτική συσχέτιση με τη φυσική TV.
- Πριν από την καταχώριση η TV δείχνει μόνο λογότυπο. Το αποτύπωμα εμφανίζεται μόνο όταν το ζητήσει το PMS και μόνο όσο η TV είναι PENDING. Αυτό συμβαίνει κατά την εγκατάσταση, χωρίς επισκέπτη.
- **Fail-closed:** ό,τι δεν έχει αποδειχθεί είναι ανενεργό.

---

## 2. Μοντέλο ασφαλείας

### 2.1 Ταυτότητα συσκευής
- **Κλειδί:** `KeyPairGenerator("EC","AndroidKeyStore")`, P-256, `PURPOSE_SIGN`, `SHA256withECDSA`, μη εξαγώγιμο. Χρησιμοποιείται StrongBox, αν δεν υπάρχει TEE, αλλιώς λογισμικό. Το επίπεδο καταγράφεται ως δήλωση της TV.
- **Ταυτότητα:** `deviceId = base32(SHA-256(SPKI))[0..16]`.
- **Attestation:** `setAttestationChallenge(nonce)`. Η αλυσίδα επαληθεύεται έως τη ρίζα Google και ελέγχονται το challenge και το `attestationSecurityLevel`. Αποτέλεσμα: `HARDWARE_VERIFIED` / `SOFTWARE` / `NONE` / `INVALID`.
  - **Τεκμηριωμένος περιορισμός:** η αυτοδηλωμένη ταυτότητα **δεν** ισοδυναμεί με πιστοποιημένη ταυτότητα υλικού. Πολλές TV/box δεν δίνουν αξιόπιστη attestation. Γι' αυτό η attestation **δεν εξουσιοδοτεί τίποτα**.
  - Η ρίζα εμπιστοσύνης είναι η **ελεγχόμενη αρχική καταχώριση**: παράθυρο εγκατάστασης, οπτική συσχέτιση, έγκριση από admin.
  - `INVALID` σημαίνει **άρνηση** καταχώρισης και εμφάνιση στο PMS.
- **Δέσμευση σε ξενοδοχείο:** κάθε υπογραφή καλύπτει `corali-tv2|<owner_id>|<origin>|<deviceId>|<purpose>|<nonce>|<ts>`. Η διεύθυνση του ξενοδοχείου είναι **ενσωματωμένη** στην εφαρμογή του ξενοδοχείου, όχι σε URL από τον χρήστη.

### 2.2 Bootstrap: κοινός σύνδεσμος χωρίς μυστικό
- **Ο κοινός σύνδεσμος** (`booking.hotelcorali.gr/tvapp`) είναι **μόνο** η λήψη της εφαρμογής. Δεν περιέχει μυστικό, άρα δεν υπάρχει τίποτα να διαρρεύσει σε URL, logs, referer ή ιστορικό browser.
- **Αντί για μυστικό:** `tv_install_windows`. Ο admin πατά «Νέα εγκατάσταση TV» στο PMS. Ανοίγει παράθυρο **30′** (ρυθμίζεται έως 120′) για **έως N** συσκευές, που ορίζει ο admin (προεπιλογή 2). Καταχωρίσεις εκτός ανοιχτού παραθύρου απορρίπτονται (`NO_INSTALL_WINDOW`) και δεν δημιουργούν τίποτα.
- **Ανάκληση:** «Κλείσιμο παραθύρου» από το PMS. Λήγει και μόνο του.
- **Όρια:**
  - ανά IP μετρούν μόνο οι **αποτυχημένες** αποδείξεις (όλες οι TV του ξενοδοχείου βγαίνουν από μία IP — υλοποίηση v207): 10 αποτυχημένες καταχωρίσεις / ώρα· challenges «register» έως 120 / λεπτό ανά IP· τα υπόλοιπα challenges μετρούν μόνο όταν είναι άκυρα ή για άγνωστη συσκευή·
  - γνωστός κίνδυνος: κάποιος μέσα στο δίκτυο του ξενοδοχείου μπορεί να γεμίσει ένα ανοιχτό παράθυρο με ψεύτικες συσκευές (δεν αποκτά πρόσβαση — χρειάζεται οπτική επιβεβαίωση)· το προσωπικό τις απορρίπτει ή κλείνει το παράθυρο·
  - N ανά παράθυρο·
  - 20 PENDING ανά ξενοδοχείο συνολικά·
  - τα PENDING λήγουν σε 24 h·
  - payload ≤ 16 KB·
  - attestation chain ≤ 6 πιστοποιητικά.
- **Logs:** κανένα request body, κλειδί, υπογραφή, nonce ή session δεν γράφεται σε log. Τα σφάλματα γράφουν μόνο κωδικό και `deviceId`. Unit test ελέγχει ότι τα routes δεν κάνουν `console.*` αυτά τα πεδία.
- **Συνεδρία:** cookie `HttpOnly; Secure; SameSite=Strict`, ποτέ σε URL.
- Όλα τα endpoints tv2 στέλνουν `Referrer-Policy: no-referrer` και `Cache-Control: no-store`.

### 2.3 Replay, πλαστογράφηση, αντιγραφή
- **Challenge:**
  - 32 bytes, μίας χρήσης, λήγει σε 60 s, δεμένο σε `deviceId` και σκοπό (`register` / `session` / `report` / `identify-ack` / `claim` / `upgrade`)·
  - αποθηκεύεται μόνο το hash του·
  - καταναλώνεται **ατομικά** με `DELETE … RETURNING`, οπότε δύο ταυτόχρονες χρήσεις → μία επιτυχία.
- **Ρολόι:** ανοχή ±120 s.
- **Η καταχώριση** χρειάζεται κι αυτή challenge (`register`). Η υπογραφή αποδεικνύει κατοχή του ιδιωτικού κλειδιού.
- **Αντιγραφή:** το ιδιωτικό κλειδί δεν βγαίνει από το Keystore.
- **Reinstall / factory reset:** νέο κλειδί, άρα νέα PENDING (μόνο μέσα σε παράθυρο εγκατάστασης). Η παλιά μένει ACTIVE μέχρι απόφαση του admin, που γίνεται με «Αντικατάσταση».

### 2.4 Ανάκληση και αντικατάσταση
- **Ανάκληση:** `REVOKED`. Στην ίδια συναλλαγή:
  - σβήνονται όλες οι συνεδρίες της συσκευής·
  - αυξάνεται το `binding_version` του δωματίου·
  - τα παλιά αποδεικτικά καθαρισμού δεν γίνονται πλέον δεκτά.
  
  Το επόμενο αίτημα με την παλιά συνεδρία παίρνει `401`.
- **Αντικατάσταση:** καταχώριση νέας συσκευής σε δωμάτιο που έχει ήδη συσκευή. Η παλιά γίνεται `REPLACED` με τα ίδια αποτελέσματα, σε μία συναλλαγή, με κλείδωμα της γραμμής του δωματίου.
- **Τίποτα δεν διαγράφεται.**

### 2.5 Audit
Όλα περνούν από το `audited()` και το `tv_device_events`:
- `install_window.opened/closed`·
- `device.registered/identified/approved/rejected/moved/replaced/revoked/firmware_changed`·
- `profile.verification_recorded/capability_revoked`.

### 2.6 Συμβατότητα
- **1.21:** συνεχίζει όπως στη v206.
- **1.21 → 1.22:** απόδειξη της **εγκεκριμένης** ταυτότητας 1.21 (installId + device key) **και** του νέου κλειδιού, στο ίδιο αίτημα. Κρατά το δωμάτιο. Δεν χρειάζεται παράθυρο εγκατάστασης, γιατί είναι η ίδια εγκεκριμένη εγκατάσταση.
- **≤ 1.20:** ζεύξη v206 (§3.4).

### 2.7 Αξιόπιστη συσχέτιση με τη φυσική TV (για την έγκριση)
Μοντέλο και IP **δεν** αρκούν. Διαδικασία:
1. Ο admin πατά **«Αναγνώριση»** στη συσκευή που περιμένει.
2. Το PMS στέλνει εντολή identify. Η TV την παίρνει μόνο με υπογεγραμμένο αίτημα.
3. Η TV δείχνει για 60″ ένα **οπτικό αποτύπωμα**: 3 μεγάλα σύμβολα με χρώματα, που παράγονται από το `SHA-256(SPKI)`. Δεν είναι κωδικός για πληκτρολόγηση.
4. Η TV στέλνει υπογεγραμμένο `identify-ack`.
5. Το PMS δείχνει το **ίδιο** αποτύπωμα, το οποίο υπολογίζει από το δημόσιο κλειδί.
6. Ο εγκαταστάτης, μπροστά στη φυσική TV, πατά **«Ταιριάζει»**. Μόνο τότε ενεργοποιείται η **Καταχώριση**.
7. Η έγκριση καταγράφει `correlation = VISUAL_MATCH`, χρήστη, ώρα και ack.

**Χωρίς ack ή χωρίς «Ταιριάζει», δεν γίνεται καταχώριση.**

Το αποτύπωμα δεν φαίνεται ποτέ σε TV που είναι ACTIVE (με επισκέπτη). Φαίνεται μόνο σε PENDING TV και μόνο κατόπιν εντολής.

---

## 3. Βάση δεδομένων

Όλες οι αλλαγές είναι **προσθήκες** και ασφαλείς για PG10. Κανένα `ADD COLUMN … CHECK`. Η v206 τις αγνοεί.

```sql
CREATE TABLE IF NOT EXISTS tv_install_windows (
  id BIGSERIAL PRIMARY KEY, owner_id TEXT NOT NULL,
  opened_at BIGINT NOT NULL, expires_at BIGINT NOT NULL, closed_at BIGINT,
  max_devices INTEGER NOT NULL, registered INTEGER NOT NULL DEFAULT 0, opened_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tv_devices (
  id BIGSERIAL PRIMARY KEY, owner_id TEXT NOT NULL,
  device_id TEXT NOT NULL, public_key_spki TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','ACTIVE','REPLACED','REVOKED','REJECTED','EXPIRED')),
  tv_screen_id BIGINT, binding_version BIGINT NOT NULL DEFAULT 0,
  manufacturer TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', device_name TEXT NOT NULL DEFAULT '',
  android_release TEXT NOT NULL DEFAULT '', sdk_int INTEGER, build_fingerprint TEXT NOT NULL DEFAULT '',
  app_version INTEGER, caps_json TEXT NOT NULL DEFAULT '{}',
  attestation TEXT NOT NULL DEFAULT 'NONE' CHECK (attestation IN ('NONE','SOFTWARE','HARDWARE_VERIFIED','INVALID')),
  attested_model TEXT, attested_fingerprint TEXT,          -- από την attestation, όταν υπάρχει
  key_security TEXT NOT NULL DEFAULT '', install_window_id BIGINT,
  identify_requested_at BIGINT, identify_ack_at BIGINT, correlation TEXT, correlated_by TEXT, correlated_at BIGINT,
  first_ip TEXT NOT NULL DEFAULT '', last_ip TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL, last_seen_at BIGINT NOT NULL, expires_at BIGINT,
  decided_at BIGINT, decided_by TEXT, replaced_by BIGINT, legacy_install_id TEXT,
  UNIQUE(owner_id, device_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS tv_devices_one_active ON tv_devices(owner_id, tv_screen_id) WHERE status='ACTIVE';
CREATE TABLE IF NOT EXISTS tv_device_challenges (
  nonce_hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL, device_id TEXT NOT NULL, purpose TEXT NOT NULL, expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS tv_device_sessions2 (
  id_hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL, device_id TEXT NOT NULL, tv_screen_id BIGINT NOT NULL,
  binding_version BIGINT NOT NULL, created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS tv_profiles (
  id BIGSERIAL PRIMARY KEY, owner_id TEXT NOT NULL,
  match_manufacturer TEXT NOT NULL, match_model TEXT NOT NULL, label TEXT NOT NULL,
  limits_json TEXT NOT NULL DEFAULT '{}',          -- μόνο όρια (ήχος κ.λπ.), ΟΧΙ ισχυρισμοί υποστήριξης
  created_at BIGINT NOT NULL, created_by TEXT NOT NULL,
  UNIQUE(owner_id, match_manufacturer, match_model)
);
CREATE TABLE IF NOT EXISTS tv_capability_evidence (
  id BIGSERIAL PRIMARY KEY, owner_id TEXT NOT NULL, profile_id BIGINT NOT NULL,
  capability TEXT NOT NULL, mechanism TEXT NOT NULL, build_fingerprint TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('PASS','FAIL','REVOKED')),
  method TEXT NOT NULL, evidence_json TEXT NOT NULL DEFAULT '{}', device_id TEXT,
  at BIGINT NOT NULL, by_user TEXT NOT NULL, approved_at BIGINT, approved_by TEXT
);
CREATE TABLE IF NOT EXISTS tv_device_events (
  id BIGSERIAL PRIMARY KEY, owner_id TEXT NOT NULL, device_id TEXT NOT NULL,
  kind TEXT NOT NULL, detail_json TEXT NOT NULL DEFAULT '{}', at BIGINT NOT NULL, by_user TEXT
);
```

### 3.4 Παλιές TV (≤ 1.20)
**Χωρίς αλλαγή από τη v206.** Η φυσική TV δείχνει 6ψήφιο κωδικό ζεύξης, και ο admin τον πληκτρολογεί στο PMS. Ο κωδικός δεν εμφανίζεται ποτέ στο PMS.
- Δεν υλοποιείται καμία ζεύξη τύπου «το πρώτο αίτημα μέσα σε παράθυρο».
- Αντιγραμμένος σύνδεσμος → λογότυπο + δικός του κωδικός, κανένα στοιχείο (T31).
- Ο κωδικός υπάρχει **μόνο** για TV ≤ 1.20. Η 1.22 δεν δείχνει ποτέ κωδικό.

---

## 4. API

Όλα τα endpoints βρίσκονται στο `booking.hotelcorali.gr`. Όλες οι απαντήσεις στέλνουν `Cache-Control: no-store` και `Referrer-Policy: no-referrer`. Τα σφάλματα έχουν τη μορφή `{ ok:false, error:"CODE" }`.

| Μέθοδος / διαδρομή | Είσοδος | Έξοδος | Ασφάλεια |
|---|---|---|---|
| `GET /api/public/tv2/challenge?device=…&purpose=…` | `device` = deviceId ή `spki-hash` (για register) | `{ nonce, expiresAt }` | 30/λεπτό ανά συσκευή/IP |
| `POST /api/public/tv2/register` | `{ spki, device:{manufacturer,model,deviceName,androidRelease,sdkInt,buildFingerprint,appVersion,keySecurity}, caps, attestation?, nonce, ts, sig }` | `{ ok, deviceId, status:"PENDING" }` | **μόνο σε ανοιχτό παράθυρο** · απόδειξη κατοχής · όρια · ποτέ στοιχεία δωματίου |
| `POST /api/public/tv2/session` | `{ deviceId, nonce, ts, sig }` | ACTIVE: `{ ok, screenUrl, bindingVersion, caps:{effective}, expiresAt }` + cookie · PENDING: `{ ok:false, error:"PENDING", identify:bool }` | υπογραφή · nonce μίας χρήσης · ±120 s |
| `POST /api/public/tv2/identify-ack` | `{ deviceId, nonce, ts, sig }` | `{ ok }` | μόνο PENDING με ενεργό αίτημα identify |
| `POST /api/public/tv2/report` | `{ deviceId, nonce, ts, sig, device, caps }` | `{ ok, caps:{effective} }` | αλλαγή firmware → αλλάζουν τα effective caps (§5.3) |
| `POST /api/public/tv2/upgrade` | `{ installId, deviceKey(1.21), spki, nonce, ts, sig }` | `{ ok, deviceId, status:"ACTIVE" }` | μόνο εγκεκριμένη εγκατάσταση 1.21 |
| υπάρχοντα `/api/public/tv/<token>/…` | + συνεδρία tv2 | ίδια | `mayActAsTv` δέχεται και συνεδρία tv2 |
| `GET /api/pms/tv-devices` | — | `{ window, pending[], devices[], profiles[] }` (με το αποτύπωμα ως σύμβολα) | `reservations.read` |
| `POST /api/pms/tv-devices` | `open_window {minutes,maxDevices}` · `close_window` · `identify {deviceId}` · `confirm_match {deviceId}` · `approve {deviceId,screenId}` · `reject` · `move` · `revoke` | `{ ok }` | `integrations.write` · origin · audit |
| `POST /api/pms/tv-profiles` | `create_profile` · `record_evidence {profileId,capability,mechanism,buildFingerprint,result,method,evidence}` · `approve_evidence {id}` · `revoke_capability` | `{ ok }` | `integrations.write` · audit · το evidence το εγκρίνει **άλλος** χρήστης από αυτόν που το κατέγραψε, όπως στη διπλή υπογραφή |

---

## 5. Προφίλ TV (fail-closed)

### 5.1 Τι περιέχει ένα προφίλ
Περιέχει **μόνο**:
- όρια, π.χ. ήχος (min / max / default)·
- ταίριασμα μοντέλου.

**Δεν** περιέχει κανέναν ισχυρισμό υποστήριξης. Η υποστήριξη προκύπτει **αποκλειστικά** από εγγραφές `tv_capability_evidence`.

### 5.2 Κατάσταση δυνατότητας
Η κατάσταση μιας δυνατότητας για μια **συσκευή** υπολογίζεται από (μοντέλο, `build_fingerprint` της συσκευής, δυνατότητα, μηχανισμός):

| Κατάσταση | Πότε |
|---|---|
| **SUPPORTED & VERIFIED** | υπάρχει PASS για **αυτό** το μοντέλο + **αυτό** το firmware + **αυτόν** τον μηχανισμό, εγκεκριμένο από δεύτερο admin, χωρίς μεταγενέστερο FAIL ή REVOKED, **και** η TV αναφέρει τον μηχανισμό με την απαιτούμενη άδεια |
| **SUPPORTED BUT UNVERIFIED** | η TV τη δηλώνει, ή υπάρχει PASS για **άλλο** firmware, αλλά όχι για το τρέχον |
| **UNSUPPORTED** | η TV δεν τη δηλώνει, ή υπάρχει FAIL |
| **NEEDS STAFF** | το προσωπικό την κάνει χειροκίνητα: η μόνη επιλογή για ό,τι δεν είναι VERIFIED και αφορά ιδιωτικότητα, κλείδωμα ή αφύπνιση |

**Μόνο το SUPPORTED & VERIFIED ενεργοποιεί αυτόματη λειτουργία.**

Δεν αρκούν:
- η δήλωση της TV·
- PASS άλλου firmware·
- τα έγγραφα του pilot.

### 5.3 Αλλαγή firmware
Αν το report δείξει νέο `build_fingerprint`:
- όλα τα effective caps της συσκευής πέφτουν αμέσως (UNVERIFIED)·
- ο καθαρισμός που είναι σε εξέλιξη δεν γίνεται δεκτός ως READY·
- καταγράφεται `device.firmware_changed` και εμφανίζεται ειδοποίηση.

Αν υπάρχει attestation με `attested_fingerprint`, η δήλωση της TV που διαφωνεί → `INVALID` + ειδοποίηση.

### 5.4 Αρχικά προφίλ
**Xiaomi TV A Pro 43"** και **HORIZON 43HQ8590U/D**:
- δημιουργούνται **μόνο με ταίριασμα και όρια**·
- **κανένα** evidence δεν εισάγεται αυτόματα, οπότε όλα ξεκινούν ως UNVERIFIED/NEEDS STAFF·
- το evidence καταγράφεται μετά από ελεγχόμενη δοκιμή σε πραγματική TV, που χρειάζεται ξεχωριστή έγκριση.

### 5.5 Καθαρισμός στο check-out
- **READY:** μόνο αν το `privacy_cleanup` είναι SUPPORTED & VERIFIED για τη συσκευή **και** ισχύουν όλοι οι κανόνες αποδεικτικών της v206.
- **Σε κάθε άλλη περίπτωση: NEEDS STAFF** (χειροκίνητος έλεγχος + «Ελέγχθηκε»).
- Ποτέ ψευδής ένδειξη επιτυχίας.

---

## 6. Οθόνη PMS «Τηλεοράσεις»
- **Εγκατάσταση:** [Νέα εγκατάσταση TV] (λεπτά, πλήθος) · ανοιχτό παράθυρο · [Κλείσιμο].
- **Σε αναμονή:**
  - στοιχεία: μοντέλο, firmware, εφαρμογή, attestation, IP, ώρα·
  - ειδοποιήσεις «πιθανή επανεγκατάσταση της …» και «⚠ η δήλωση διαφωνεί με την attestation»·
  - ενέργειες: [Αναγνώριση] → αποτύπωμα → [Ταιριάζει] → [Δωμάτιο ▼] [Καταχώριση] · [Απόρριψη].
- **Ανά δωμάτιο:**
  - στοιχεία: συσκευή, σύνδεση, προφίλ, δυνατότητες με την κατάστασή τους (§5.2) και τον λόγο, firmware·
  - ενέργειες: [Αλλαγή δωματίου] [Αντικατάσταση] [Αποσύνδεση].
- **Προφίλ:** για κάθε δυνατότητα, ανά firmware και μηχανισμό, το evidence (ποιος / πότε / μέθοδος / έγκριση). Ενέργειες: [Καταγραφή αποτελέσματος δοκιμής] [Έγκριση] [Ανάκληση].
- **Ιστορικό:** audit ανά συσκευή.

---

## 7. Σχέδιο υλοποίησης

| # | Βήμα |
|---|---|
| 1 | Σχήμα + `scripts/tv2-core.mjs`: P-256/SPKI επαλήθευση, μηνύματα υπογραφής, αποτύπωμα, καταστάσεις, effective caps (fail-closed) — unit tests |
| 2 | `scripts/tv2.mjs`: παράθυρα, challenges (ατομική κατανάλωση), register / identify / correlation / approve / move / replace / revoke / upgrade / report — PGlite tests |
| 3 | `scripts/tv2-attestation.mjs`: X.509 chain, challenge, security level, ρίζα Google — tests με δοκιμαστική αλυσίδα |
| 4 | API public + PMS · `mayActAsTv` + συνεδρία tv2 · headers · έλεγχος logs |
| 5 | Προφίλ + evidence με έγκριση από δεύτερο admin · αρχικά προφίλ χωρίς evidence |
| 6 | Οθόνη PMS «Τηλεοράσεις» |
| 7 | Android 1.22: Keystore, register, identify (αποτύπωμα), session, report, upgrade από 1.21 — unit tests χωρίς συσκευή |
| 8 | QA F24 (πραγματικό HTTP, προσομοιωμένη TV σε Node με το ίδιο πρωτόκολλο) |
| 9 | Build · ανεξάρτητο red team (sub-agents) · διορθώσεις |
| 10 | Test environment (χωρίς πραγματικές TV) |
| 11 | **Ξεχωριστή έγκριση:** πραγματικές TV / evidence προφίλ |

Η υλοποίηση της v207 **δεν αλλάζει** τη v206 της παραγωγής. Γίνεται σε ξεχωριστό branch: `claude/v207-tv-zero-touch`.

---

## 8. Πίνακας δοκιμών αποδοχής

| # | Σενάριο | Αναμενόμενο |
|---|---|---|
| T01 | Πρώτη εγκατάσταση (ανοιχτό παράθυρο) | PENDING · η TV δείχνει μόνο λογότυπο |
| T02 | Αναγνώριση → «Ταιριάζει» → καταχώριση | ACTIVE · συνεδρία · καλωσόρισμα · audit με correlation |
| T03 | Άγνωστο μοντέλο | όλα UNVERIFIED/NEEDS STAFF · καμία εντολή/κλείδωμα/καθαρισμός |
| T04 | Πλαστή εγγραφή (λάθος υπογραφή, ξένο SPKI, άλλο ξενοδοχείο/origin/σκοπός) | απόρριψη |
| T05 | Καταχώριση εκτός παραθύρου | `NO_INSTALL_WINDOW` · τίποτα δεν δημιουργείται |
| T06 | Replay (ίδιο nonce, παλιό ts, άλλος σκοπός, άλλη συσκευή) | απόρριψη |
| T07 | Αλλαγή δωματίου | νέο binding · οι παλιές συνεδρίες → 401 · κανένα στοιχείο του παλιού δωματίου |
| T08 | Αντικατάσταση TV | παλιά REPLACED → 401 παντού · νέα ACTIVE |
| T09 | Reinstall / factory reset | νέα PENDING (μόνο σε παράθυρο) · «πιθανή επανεγκατάσταση» · παλιά αμετάβλητη μέχρι απόφαση |
| T10 | Απώλεια/επαναφορά σύνδεσης | νέα συνεδρία με challenge, χωρίς νέα έγκριση |
| T11 | Profile mismatch (η TV δηλώνει κάτι μη επαληθευμένο) | ανενεργό |
| T12 | Checkout privacy | READY μόνο με VERIFIED + πλήρη αποδεικτικά · αλλιώς NEEDS STAFF |
| T13 | Αναβάθμιση 1.21 → 1.22 | ίδιο δωμάτιο · μόνο με απόδειξη του παλιού κλειδιού |
| T14 | Regression Corali TV (καλωσόρισμα, μηνύματα, αιτήματα, βοηθός, ήχος, standby, εντολές, 1.20/1.21) | αμετάβλητα |
| T15 | PG10 / rollback σε v206 | μόνο προσθήκες · η v206 δουλεύει πάνω στο σχήμα |
| **T20** | **Κλεμμένος κοινός σύνδεσμος / «bootstrap»** | δεν περιέχει μυστικό · χωρίς ανοιχτό παράθυρο τίποτα · με ανοιχτό: μόνο PENDING, όρια, καμία πρόσβαση χωρίς συσχέτιση |
| **T21** | **Κακόβουλη PENDING συσκευή** (εισβολέας μέσα σε ανοιχτό παράθυρο) | κανένα στοιχείο · χωρίς identify-ack + «Ταιριάζει» δεν εγκρίνεται · το αποτύπωμά της δεν ταιριάζει με τη φυσική TV · απόρριψη + audit |
| **T22** | **Πλαστή δήλωση μοντέλου/firmware** | προφίλ από τη δήλωση, αλλά καμία δυνατότητα χωρίς evidence για ακριβές firmware · διαφωνία με attestation → INVALID |
| **T23** | **Replay και ταυτόχρονα αιτήματα συνεδρίας** (ίδιο nonce παράλληλα) | ακριβώς μία επιτυχία |
| **T24** | **Ταυτόχρονη έγκριση δύο TV στο ίδιο δωμάτιο** | μία ACTIVE · η άλλη `ROOM_CHANGED`/αντικατάσταση μόνο ρητά · unique index |
| **T25** | **Ανάκληση με ενεργή συνεδρία** | το επόμενο αίτημα → 401 σε όλα τα endpoints · καμία εντολή/καθαρισμός |
| **T26** | **Αλλαγή firmware κατά τη λειτουργία** | effective caps πέφτουν αμέσως · καθαρισμός σε εξέλιξη δεν γίνεται READY · ειδοποίηση |
| **T27** | **Αποτυχία key attestation** (άκυρη αλυσίδα, λάθος challenge, software-only) | INVALID → άρνηση · SOFTWARE/NONE → επιτρέπεται μόνο με συσχέτιση, εμφανίζεται |
| **T28** | **VERIFIED προφίλ από διαφορετικό firmware** | UNVERIFIED |
| **T29** | **Evidence χωρίς έγκριση δεύτερου admin / από τον ίδιο χρήστη** | δεν μετράει |
| **T30** | **Διαρροές** (logs/URL/referer/history) | κανένα μυστικό σε URL · `no-referrer` · κανένα body/κλειδί/nonce/session σε log (test στον κώδικα) |
| **T31** | **Παλιά TV με αντιγραμμένο σύνδεσμο δωματίου** | λογότυπο + δικός της κωδικός, κανένα στοιχείο (ζεύξη v206) |
| T19 | Πραγματικές TV (Xiaomi, HORIZON) · evidence προφίλ | **με ξεχωριστή έγκριση** |

---

## 9. Τι δεν αλλάζει
- Παραγωγή (v206).
- Πραγματικές TV.
- `TV_APP_LATEST` = 1.20.
- Ενεργές πολιτικές TV.
