# Corali TV 1.21: TV 113 pilot, final checklist (PMS v206)

**Test device:** room 113, Xiaomi TV A Pro 43" (ELA5956EU), Google TV.

> **Production runs v204**, confirmed on the live health endpoints on 29/11/2026: PMS `corali-pms v204` and Booking `corali-booking v204`. It is not v205. For the TV this changes nothing: between v204 and v205 the TV-facing code (`app/api/public/tv/**`, `lib/tv*.ts`, the TV cores) differs only in a server-side staff-check rule in `lib/tv-privacy.ts`, with no API change. So everything written for production applies unchanged to production v204, including the 6-digit code fallback, which exists since v79.

**The pilot has two separate parts.** Run them in this order:

| | Part A: upgrade test | Part B: full acceptance |
|---|---|---|
| Server | **Production PMS v204** (unchanged) | **Isolated test PMS v206** (`TV-PILOT-TEST-ENV-v206.md`, after approval) |
| Proves | The 1.20 → 1.21 upgrade keeps hotel account, room link, Wi-Fi, sound policy, settings lock, Device Admin and Self-ADB; 1.21 keeps working as a legacy TV against v204 | Enrollment, room binding, guest-page security, two checkout cleanup cycles, staff recovery, all security scenarios |
| Does NOT prove | Anything of Phase 1 / 2 or the security fix: v204 has no enrollment, identity, device session or cleanup evidence. 1.21 runs **no automatic cleanup** against v204 | — |
| Room 113 | May stay in normal use | **Out of service in production** for the whole of Part B |

**Rules for both parts**
- Use test accounts only. Never use a real guest's account.
- Do not deploy or change production. `TV_APP_LATEST` stays 1.20, and only TV 113 is updated, by hand.
- Browser cleanup stays disabled.
- Power-outage, LPS / standby and Device Owner tests are excluded.
- The keystore and its password stay on the build machine. Never paste them in chat.

## 0. Build and sign (on the machine with the hotel keystore and Android build tools)

You need:
- JDK 17 or newer;
- Android build tools with `aapt2`, `d8` or `dx`, `zipalign` and `apksigner` (SDK build-tools 30+ or the Debian packages `aapt dalvik-exchange zipalign apksigner`);
- an API 30 `android.jar`;
- the hotel keystore.

```bash
git clone https://github.com/fmteam-ai/corali-pms.git && cd corali-pms && git checkout claude/hotel-pms-booking-engine-hw69hr
```
```bash
grep -E 'versionCode|versionName' android-tv/AndroidManifest.xml
```
Expect `versionCode="22"` and `versionName="1.21"`.

```bash
ANDROID_BUILD_TOOLS=/path/to/build-tools/30.0.3 ANDROID_JAR=/path/to/platforms/android-30/android.jar CORALI_TV_KEYSTORE=/path/to/corali-tv.jks bash -c 'read -rsp "Keystore password: " CORALI_TV_KEYSTORE_PASS; export CORALI_TV_KEYSTORE_PASS; echo; scripts/build-tv-app.sh'
```

The password is typed at the prompt, so it stays out of shell history and chat.

The script **refuses** to produce an APK unless both checks pass:
- the signing certificate SHA-256 is `CE:E3:7A:B0:0D:56:3E:52:1B:86:B2:F1:A6:7E:E5:DA:41:3E:4E:91:69:A9:19:06:CF:34:9B:B3:53:9B:DB:81` (CN=Corali TV, O=Hotel Corali), the same as 1.20;
- the APK's versionCode is 22.

It writes `public/downloads/corali-tv-1.21.apk` and `.sha256`. Record:

| Item | Value |
|---|---|
| APK SHA-256 | |
| versionName / versionCode | 1.21 / 22 |
| Certificate SHA-256 | CE:E3:…:DB:81 (must match) |

Do not copy the APK to the server's `/tvapp` link, and do not change `TV_APP_LATEST`.

---

# PART A: upgrade test against production PMS v204

## A1. Record the original configuration (TV 113 on Corali TV 1.20)

`TV113_IP` is the TV's address shown in Omada or under Settings → Network.

```bash
export TV113_IP=192.168.10.x
```
```bash
adb connect "$TV113_IP:5555"
```
```bash
adb -s "$TV113_IP:5555" shell dumpsys package gr.hotelcorali.tv | grep -E "versionCode|versionName|firstInstallTime|lastUpdateTime"
```
```bash
adb -s "$TV113_IP:5555" shell dumpsys account | grep -c "Account {"
```
```bash
adb -s "$TV113_IP:5555" shell dumpsys device_policy | grep -A2 "gr.hotelcorali.tv"
```
```bash
adb -s "$TV113_IP:5555" shell settings get global low_power_standby_enabled
```
```bash
adb -s "$TV113_IP:5555" shell dumpsys wifi | grep -m1 "mWifiInfo"
```

Also record:
- a photo of the Corali TV set-up screen (room, server, Self-ADB). After the upgrade (A3) it also shows «Σύνδεσμος: … · αποτύπωμα xxxxxxxx»: **write that fingerprint down**, it is the restoration reference;
- production PMS → Corali TV for room 113: sound policy, lock state, last check.

**Keep these records: they are the restoration reference.**

## A2. Upgrade to 1.21 (keeps all app data)

```bash
adb -s "$TV113_IP:5555" install -r public/downloads/corali-tv-1.21.apk
```

- `-r` updates in place. **Never `adb uninstall` first**: that deletes the room link, baseline, Device Admin and the Self-ADB key.
- A signature error means the APK was not signed with the hotel key. Stop, and do not uninstall.

```bash
adb -s "$TV113_IP:5555" shell dumpsys package gr.hotelcorali.tv | grep -E "versionCode|versionName"
```
Expect versionCode 22.

```bash
adb -s "$TV113_IP:5555" reboot
```

## A3. Upgrade evidence (against production v204; the server stays `https://booking.hotelcorali.gr`)

| Check | Expected | Result |
|---|---|---|
| Accounts count | same as A1 (hotel account kept) | |
| Device Admin | still active | |
| Set-up screen | same room and server, Self-ADB PASS; new lines «Σύνδεσμος: https://booking.hotelcorali.gr · αποτύπωμα xxxxxxxx» (record it) and «Εγκατάσταση: xxxxxxxx…» | |
| Wi-Fi, low_power_standby_enabled | same as A1 | |
| Production PMS → Corali TV, room 113 | online, app version 22, same sound policy and lock state | |
| Welcome page, reception message, volume / mute command, Lock / Unlock state shown | work as with 1.20 | |
| After a reboot | Corali TV comes back, welcome page shows | |
| Automatic cleanup | **none** against v204 (expected). If a departure happens in 113, staff check the TV and press «Ελέγχθηκε» | |

### A3 results so far (TV 113, 29/11/2026)

- **Installed** by the owner as an update over 1.20 (same certificate), from a temporary server download with the Downloader app. Nothing was uninstalled. The downloaded file's SHA-256 matched `61488c41…054d`.
- **Set-up screen (photo):** «Συνδεδεμένη με το δωμάτιο 113»; server `https://booking.hotelcorali.gr`; **link fingerprint `f712573e`** (the restoration reference for B1/B6); «Εγκατάσταση: b617ab6a… · δεν έχει επικοινωνήσει ακόμα». The last part is expected against production v204: that server does not return an identity state. The baseline is kept (saved 28/11/2026 14:28). Automatic start and screen-off permission are still granted.
- **Lock state:** the start-up log shows command 121 (28/11 22:05) unlocked settings, `s3a0h0p3g0e0 → s1a0h0p1g0e0`, with ADB PASS. Settings and Play Store are enabled, which is the unlock used for the install. **TV 113 must be locked again from the PMS** before the row «same lock state» can pass.
- **Re-locked** from production PMS on 29/11 at 13:09: the row shows **LOCKED** (13:09:38) and screen on, so the TV communicates with v204. The v204 PMS page has no version column. 1.21 is proven by the set-up screen, whose «Εγκατάσταση» line exists only in 1.21, and by the lock control, which needs app ≥ 19.
- **Volume and sound policy: PASS.** A volume set from the PMS executed: 28% at 13:29:14, then 9% at 13:29:50. The owner **heard the sound change** on the TV. The policy (8% at power-on, maximum 30%, enforced) reached the TV («πολιτική στην TV ✓»), and the remote cannot go above 30%. The first report that the volume stayed at 20% came from looking at the TV's on-screen level too early. It is withdrawn. One «+»/«−» step is 1 %, which cannot be heard.
- **TV message: PASS.** A «Δοκιμή» message from PMS → «Μηνύματα τηλεόρασης» appeared on TV 113 (29/11).
- **Power cut: TV stays in standby (pre-existing, out of scope).** After unplugging and plugging back in, the Xiaomi itself does not power on. The owner reports that the previous system (Horizon) behaved the same. The app cannot start while the TV is off, so this is power-outage behaviour, which is excluded from this phase, and not a 1.21 fault. **Power-on with the remote: PASS.** The welcome page opened by itself.
- **Part A result: PASS on every functional row** (room and link kept, LOCKED, volume and policy, message, start after power-on), on 29/11/2026. Not measured, because there is no adb on site: accounts count, Device Admin and Wi-Fi rows. The set-up screen still shows Self-ADB PASS and baseline kept, and the app works with its admin functions (lock).
- **Owner report (29/11):** the factory menu works, cleaning after check-out works, and the hotel account is protected. Factory menu from the PMS: **fails on this TV, and not because of 1.21.** At 13:47:05 it returned `FACTORY_MENU_NOT_AVAILABLE`. The button opens `com.expressluck.tvfactory` (a Realtek factory app), which is not on this Xiaomi; the capability report says «Εργοστασιακή εφαρμογή: not found». That code is unchanged from 1.20. Whatever factory menu the owner uses works through the TV itself, not through this button. Cleaning: **by design, 1.21 does not clean against v204/v205.** The production job carries no installation id, so 1.21 logs «not for this installation … nothing done» and reports `REFUSED_IDENTITY`, which v204 shows as a retry, `ADB_REFUSED_IDENTITY`. The owner then clarified that the cleaning had **never been tried on TV 113**: their report was about other TVs. On TV 113, cleaning is **not verified**. That belongs to Part B. Until v206, staff check TV 113 by hand after each departure and press «Ελέγχθηκε».
- **Cleanup still to confirm:** Downloader removed from TV 113, and `public_html/tv113` deleted from the server.

**Part A passes only if every row matches.** If any row fails, stop. Report the row, and do not connect TV 113 to the test PMS.

---

# PART B: full acceptance against the isolated test PMS v206

**Preconditions**
- Part A passed.
- The test environment was approved, installed and isolation-checked (`TV-PILOT-TEST-ENV-v206.md` §4.9).
- Room 113 is out of service in production.

## B1. Switch TV 113 to the test PMS, with a restoration drill first

1. On TV 113's Corali TV set-up screen, set the server to `https://booking-test.hotelcorali.gr`.
2. Enter the 6-digit code made in the **test** PMS for room 113.
3. **Restoration drill.** Open the set-up screen again and press «Επαναφορά προηγούμενης σύνδεσης: δωμάτιο 113 · https://booking.hotelcorali.gr». Check:
   - the set-up screen shows the server `https://booking.hotelcorali.gr` and **the same link fingerprint as recorded in A3**;
   - production PMS → Corali TV shows 113 online again within about a minute;
   - the welcome page shows production content.
4. Press the button again («… · https://booking-test.hotelcorali.gr»): the TV is back on the test PMS.

   **If step 3 fails, stop the pilot.** Restore with a production 6-digit code (v204 returns the same token) and report.
5. Check the set-up screen: «Εγκατάσταση: xxxxxxxx… · VERIFIED · σύνδεση 1».
6. Check test PMS → Corali TV → «Ταυτότητα TV»: room 113 shows the same 8 characters, binding 1, no mismatch.
7. Lock the settings (test PMS → Corali TV → Lock) and turn Bluetooth on.
8. Press «Αποθήκευση αρχικής κατάστασης» on the set-up screen. The test PMS shows «✓ για αυτή τη σύνδεση».

### B1 log (29/11/2026, evening)

1. The first attempts failed with «Λάθος ή ληγμένος κωδικός». The TV was still sending the code to production: the server field had not been changed.
   - Server-side checks showed the test endpoint was reachable. With curl's default User-Agent, ModSecurity answers 406; with a Dalvik User-Agent the endpoint answers `INVALID_CODE` as expected. ModSecurity is On for production too, and was left unchanged.
   - The test DB held a valid, unused code for 113.
2. **First connection by mistake to T999** (fingerprint `12e2ca61`), using T999's code. The restore button then correctly offered «δωμάτιο 113 · https://booking.hotelcorali.gr · f712573e».
3. **Then a second test code, for 113, was redeemed before the restore was pressed.** The TV is on **test 113** (fingerprint `1966a926`), and the restore button now offers **T999 (test)**.
   - **Finding (Corali TV 1.21):** `LinkHistory` keeps **one** previous link. Two switches in a row overwrite the production link, so the one-press restore to production is no longer available.
   - Production is unaffected. The documented fallback still applies: a 6-digit code from production PMS returns the room's existing token, so the fingerprint should again be `f712573e`.
   - The restoration drill is therefore run with that fallback.
   - **Proposed for v207 / 1.22**, not implemented now: keep the first non-test link pinned («αρχικός σύνδεσμος παραγωγής»), so it can't be overwritten by test switches.

4. **Restoration drill (fallback path): PASS on the TV side.** A 6-digit code from production PMS v204 was redeemed with server `https://booking.hotelcorali.gr`. The set-up screen then showed «Συνδεδεμένη με το δωμάτιο 113 · https://booking.hotelcorali.gr · αποτύπωμα **f712573e**», **identical to the A3 reference**, so production returned the same token. The restore button now offers test 113 (`1966a926`). Production PMS check: 113 shows «Οθόνη αναμμένη · τελευταίος έλεγχος 20:45:03 · Corali TV 1.21» and «Σελίδα ανοιχτή». **Restoration drill PASS.**

5. Switched back to the test PMS with the one-press restore. The set-up screen shows test 113 (`1966a926`), with the restore button offering production 113 · `f712573e`. Identity:
   - briefly «STALE_BINDING · σύνδεση 1»: the TV still held its binding from before the production round-trip;
   - after one heartbeat, **«Εγκατάσταση: b617ab6a… · VERIFIED · σύνδεση 1»**, the self-healing path as designed.

6. Test PMS «Ταυτότητα TV»: 113 · `b617ab6a…` · v22 · binding 1 (29/11 20:36). History: «113 · b617ab6a · ✓ επιβεβαιωμένη · REASSIGNED» (moved from T999); T999 has no verified installation.
7. Unlock from the test PMS executed 20:54:06 and lock executed 20:56:22 (LOCKED 20:56:28). Commands from the test PMS reach the TV. Bluetooth: always on with the Xiaomi Bluetooth remote.
8. Baseline saved on the TV while locked: «✓ 4 εφαρμογές, 1 λογαριασμοί, 2 προφίλ, 1 Bluetooth». The account is the hotel's, the BT device is the remote, and the 2 profiles are the TV's own. **B1 complete.**

## B2. Guest-page security on the real devices

| # | Test | Expected | Result |
|---|---|---|---|
| S1 | Open 113's test TV link on a phone / computer | hotel logo only: no guest name, Wi-Fi or messages | |
| S2 | Send a reception message; try to mark it read from the copied link (phone) | refused; only the TV marks it read | |
| S3 | Close Corali TV on the TV for 5 minutes, keep the copied link open on a phone | 113 is not shown «online» because of the phone | |
| S4 | Guest request / assistant from the phone | refused; from the TV it works and the request shows in the test PMS | |
| S5 | Room T999's link with 113's TV, and vice versa | no access to the other room | |
| S6 | «Αποδέσμευση» of 113 in the test PMS | TV and phone both lose the room page; a new code re-enrolls the TV | |
| S7 | Force-stop Corali TV; reboot the TV | welcome page comes back by itself; identity VERIFIED | |

### B2 / B3 log (29/11/2026, evening)
- Test booking CR-2026-9152D042 («Δοκιμή Επισκέπτης», 113, until 05/12).
- Check-in was first refused with `ROOM_NOT_READY`: the new test rooms are created `dirty` with no housekeeping task, and the rule worked as designed. Both test rooms were set to `clean` directly in the **test** DB only (`UPDATE rooms … owner_id='hotel-corali-test'`).
- **Check-in (B3 step 1, C1): PASS.** TV 113 shows «Δοκιμή, καλώς ήρθατε στο Hotel Corali!», room 113, stay Sun 29 Nov → Sat 5 Dec, check-out by 11:00, and the guest privacy notice («Πριν από την αναχώρησή σας, αποσυνδεθείτε από τους προσωπικούς σας λογαριασμούς…»).
- **B2 S1: PASS.** The copied link of test room 113, opened on a phone at 22:43 while the guest was checked in, showed **only the hotel logo**: no guest name, dates, messages or Wi-Fi.
- **B2 S2: PASS (phone side).** A reception message sent at 22:45 appeared on TV 113. The phone, refreshed while the message was on screen, still showed **only the logo**. «Read» marked by the TV: pending confirmation in the test PMS.
- **B2 S4: PASS (TV side).** A guest request sent from TV 113 («Επιπλέον πετσέτες», 22:47) appeared in the test PMS «Αιτήματα από TV», attributed to room 113 / Δοκιμή Επισκέπτης. The phone has no request UI: it sees only the logo, and the API refusals (401) are covered by `tests/tv-device-auth.test.ts`.
- **B2 S5: PASS.** The copied link of test room T999, opened on the phone, showed only the logo, with nothing from 113.
- **B2 S7: PASS (reboot part).** After a power cut and power-on with the remote, the welcome page came back by itself in about 40 s, with the guest checked in. Force-stop was not possible: Settings are locked, so App info is unreachable. That part is covered by the reboot, which restarts the app as well.
- **Maintenance unlock (B3 step 3a): unlock PASS.** On build h, with the guest checked in, the unlock was executed at 23:28:16 and the TV read back **UNLOCKED** at 23:28:28. The PMS shows «ξεκλείδωμα συντήρησης · αυτόματο κλείδωμα στις 23:43:16». During the unlock, Settings opened on the TV. **Automatic re-lock: PASS.** The PMS showed LOCKED, read back at 00:00:29, and the re-lock note was gone; the TV had been off or idle around 23:43, so the re-lock was delivered at its next check. UI nit: «Τελευταία εντολή» shows the re-lock with its *queued* time (23:28:16), not the time it ran.
- **First check-out (CR-2026-9152D042): no clearing ran. This was a configuration gap, not a TV fault.** On the fresh test PMS, check-out clearing is **off by default for every room**, and the executor defaults to `gateway`. No `tv_privacy_jobs` row was created. The PMS reported it correctly: «Αναχωρήσεις χωρίς εκκαθάριση της TV: 1». After check-out the TV showed the generic welcome, with no guest name, but the YouTube account «FM» stayed signed in.
  - Fix: Corali TV → «Δωμάτια με καθαρισμό στο check-out» → 113 enabled, executor «η ίδια η TV». The identity panel shows «Αρχική κατάσταση: ✓ για αυτή τη σύνδεση».
  - **Finding for production rollout and v207:** default the executor to the TV agent for rooms with an enrolled Corali TV ≥ 1.21, and make «clearing off» a visible warning on rooms with an enrolled TV.
  - Cycle 1 is repeated with a new test booking.
- **Cycle 1 (repeated, CR-2026-09D8B7D7): automatic clearing READY.** Check-out at 30/11 00:34; the PMS showed «✓ Έτοιμη για τον επόμενο επισκέπτη» at 00:35, about one minute later. YouTube, Netflix, Prime Video, Disney+ and YouTube Music were all «καθαρίστηκε»; no guest apps. Before check-out, the YouTube app was signed in with the account «FM». **On the TV, YouTube opens at its first-run screen** («Παρακολουθήστε τα πιο πρόσφατα βίντεο… Ξεκινήστε»): no account and no history. The guest sign-in was removed. **Cycle 1: PASS.** Cycle 2 is still to run.
- **Cycle 2 (CR-2026-3AD77133): NEEDS_STAFF for Bluetooth, PASS (never READY).**
  - Setup: YouTube was signed in («FM»). During the stay, a maintenance unlock («ακουστικά πελάτη») let the owner pair a phone, «Redmi Note 12 Pro», with the TV. Headphones and other devices did not pair with this Xiaomi.
  - Check-out at 01:04. The PMS showed «⏳ Εκκρεμεί εκκαθάριση προσωπικών δεδομένων · χρειάζεται ενέργεια προσωπικού · υπάρχει συσκευή Bluetooth επισκέπτη — Ρυθμίσεις → Τηλεχειριστήρια και αξεσουάρ → κατάργηση σύζευξης (όχι το τηλεχειριστήριο)».
  - Counts: temporary files ✓, guest accounts 0, guest profiles 0, guest Bluetooth 1, welcome ✓. All five streaming apps «καθαρίστηκε».
  - **Staff recovery: PASS.**
    - After an empty-room unlock, the pairing was removed on the TV. The retry at 01:09 ran **while Settings were still unlocked**: guest Bluetooth was 0, but the result was still NEEDS_STAFF («οι ρυθμίσεις της TV δεν είναι κλειδωμένες», «ρυθμίσεις του ξενοδοχείου … άλλαξαν»), so it was correctly never READY.
    - After Lock (LOCKED 01:14:09), the next run gave **«✓ Έτοιμη για τον επόμενο επισκέπτη» at 01:14**.
    - **Cycle 2: PASS.**
  - UI findings:
    - The highlighted (dark) Lock/Unlock button is always the opposite of the current state, and the owner pressed Unlock again by mistake once. Proposal: one state-aware button.
    - The PMS factory-menu button stays visible on this Xiaomi although it cannot work there (v207 model profiles).
  - **Owner requirement (30/11):** no staff check after check-out. Bluetooth / app / profile removal must become automatic (v207, see the design §6.1).
- **Unlock while the guest is checked in: refused** (`ROOM_OCCUPIED`), as designed. This is B3 step 3 in cycle 1, PASS (owner observation). At the time there was no override.
- **Owner decision (29/11/2026):** the administrator must be able to unlock with the guest in, from the PMS only. This was implemented as a **maintenance unlock**: owner / admin, one room, a written reason, automatic re-lock after 15 minutes. It is to be tested on TV 113 after the test PMS is upgraded (B3 step 3a).

### B4 / S6 log (30/11/2026)
- **«Αποδέσμευση» of 113 (test PMS):** the room then had no verified installation. The released TV kept checking in with its old installation, and the PMS raised **`DEVICE_IDENTITY_MISMATCH · INSTALLATION_REVOKED` (09:12)** with an «Ελέγχθηκε η TV» action. As designed, a released installation is treated as revoked, never silently re-accepted.
- **S6 TV side: PASS.** The released TV showed **only the hotel logo**: it lost the room page.
- **Re-enrolment with a new test code: PASS.** The set-up screen shows «b617ab6a… · VERIFIED · **σύνδεση 3**». The binding version went up, so the old baseline (binding 1) no longer counts. It was saved again while LOCKED: «Αρχική κατάσταση αποθηκευμένη: 30/11/2026 08:19» in TV clock time. Note: the TV's clock and time zone are off compared with Greek time, to be checked.

- **B6 restore to production (30/11 ~09:22):** one press of the restore button. Production PMS v204 → Corali TV → 113 shows «Οθόνη αναμμένη · τελευταίος έλεγχος 09:22:38 · Corali TV 1.21 · Σελίδα ανοιχτή». The set-up screen shows «Συνδεδεμένη με το δωμάτιο 113 · https://booking.hotelcorali.gr · αποτύπωμα **f712573e**», **identical to the A3 reference**. **B6: PASS.** Production also shows **LOCKED (09:24:41)**, screen on, and the room sound policy (8% at power-on, max 30%, enforced) «πολιτική στην TV ✓», all unchanged from before the pilot. Pending: resolving the maintenance notice.

### Paused 30/11/2026 01:20, to resume the next day
- TV 113 is on the **test PMS** (`1966a926`), VERIFIED binding 1, LOCKED. The baseline is valid. The restore button offers production 113 · `f712573e`.
- Production room 113 is **out of order** (maintenance notice by George, 29/11 20:22), so it is not sellable.
- Done: B1, B2 (S1, S2, S4, S5, S7), cycles 1 and 2, maintenance unlock and automatic re-lock.
- **Left:**
  1. B4 identity scenarios: release + re-enroll, and a mismatch.
  2. B6 restore to production with one press; check the fingerprint `f712573e` and that production sees 113 online.
  3. Resolve the production maintenance notice with a user other than George.
  4. Final report.
- **Then v207 / 1.22**, owner's priorities:
  1. Xiaomi Factory / Design Menu (MediaTek components from the owner);
  2. automatic Bluetooth unpair, guest-app uninstall and profile removal (no staff check after check-out);
  3. automatic lock at check-in and check-out;
  4. a state-aware Lock button;
  5. the executor defaulting to the TV agent;
  6. the pinned production link.

## B3. Checkout cycle. Run it TWICE (cycle 1 and cycle 2), test accounts only.

| # | Step | Expected | C1 | C2 |
|---|---|---|---|---|
| 1 | Check in the test guest in room 113 (test PMS) | TV shows welcome and guest notice | | |
| 2 | Sign in to YouTube and Netflix (test accounts); pair the test Bluetooth device; optionally add the test Google account and install a test store app | — | | |
| 3 | Try Unlock from the test PMS while the guest is checked in, and cancel the reason prompt | refused: `ROOM_OCCUPIED` | | |
| 3a | Unlock again and give a reason (maintenance unlock) | executed; Settings open; PMS shows «αυτόματο κλείδωμα στις …»; after 15 min LOCKED by itself; the audit history has the reason | | |
| 4 | Check out | the cleanup job starts within about 20 s | | |
| 5 | Streaming apps | cleared locally (signed out on the TV); welcome screen back | | |
| 6 | Test Bluetooth or Google account or protected-name app still present | `NEEDS_STAFF` with the reason (never READY) | | |
| 7 | Remove them by hand on the TV | READY within 5 minutes | | |
| 8 | Bluetooth switched off during a run | `BLUETOOTH_UNKNOWN`, never READY | | |
| 9 | Hotel Google account, Wi-Fi, volume policy, room link, settings lock, Device Admin | unchanged (compare with A1) | | |
| 10 | Room Turnover: TV step | done only after READY or «Ελέγχθηκε» | | |
| 11 | Check-in rule `warn` / `block` / `off` (Housekeeping → Ρυθμίσεις) | warning plus high alert / 409 / as before | | |
| 12 | New check-in before a pending cleanup runs (TV off, check in, TV on) | `BLOCKED_NEW_GUEST`, nothing cleared | | |

## B4. Identity scenarios and staff recovery (once, after cycle 1)

| Scenario | How | Expected |
|---|---|---|
| Duplicate installation | On a second test device (or after «Clear data» of Corali TV on 113), enter 113's test code | PENDING plus `DEVICE_IDENTITY_MISMATCH`; no cleanup; the verified installation keeps working. Reject or approve; after approval, save a new baseline |
| Incorrect room code | Enter T999's code on 113 while T999 has a checked-in test guest | move request (PENDING); 113 stays bound until staff decide |
| Stale binding | Approve or release in the test PMS | TV gets the new binding; baseline shows «παλιά»; next cleanup `BASELINE_OUTDATED` until a new baseline |
| Manual staff recovery | «Ελέγχθηκε» on a `NEEDS_STAFF` job; «Αποδέσμευση» then re-enroll with a new code | job settled and alert closed; after release the room is device-only until re-enrollment |

## B5. Browser identification (read-only, no cleanup)

```bash
adb -s "$TV113_IP:5555" shell cmd package query-activities -a android.intent.action.VIEW -d https://example.com
```
```bash
adb -s "$TV113_IP:5555" shell pm list packages | grep -iE "browser|chrome|webview|mediatek.browservice|xiaomi"
```

Browser cleanup is added only after a safe, reproducible pilot with a test account. `com.mediatek.browservice` stays protected.

## B6. Restore TV 113 to production (end of the pilot, or any time)

1. On TV 113's set-up screen, press «Επαναφορά προηγούμενης σύνδεσης: δωμάτιο 113 · https://booking.hotelcorali.gr». The original room, server and token come back exactly; no code is needed and nothing changes in production.
   - Fallback: a 6-digit code from production PMS v204 → Corali TV («Κωδικός εφαρμογής»). v204 returns the room's existing token, so the fingerprint is the same.
2. Compare with A1 / A3:
   - the same **link fingerprint**;
   - the same accounts count, Device Admin and Wi-Fi;
   - production PMS → Corali TV shows 113 online, with the same sound policy and lock state.
3. Reception puts room 113 back into service.

The TV stays on 1.21. Against v204 it behaves as verified in Part A.

## Evidence to send back

Strip any account names or e-mails from the evidence before sending it.

- §0 table.
- A1 / A3 outputs and tables.
- B2, B3 (cycles 1 and 2) and B4 tables.
- B5 outputs.
- Screenshots of the test PMS → Corali TV (identity panel, job history) after each cycle.
- The TV's start-up log: set-up screen → «Καταγραφή εκκίνησης».
- B1 restoration-drill result and B6 restore confirmation (fingerprints before and after).
