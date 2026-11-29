# Corali TV 1.21: TV 113 pilot, final checklist (PMS v206)

**Test device:** room 113, Xiaomi TV A Pro 43" (ELA5956EU), Google TV.

**Rules for the pilot**
- Use test accounts only: a test Google account, test YouTube / Netflix accounts and a test Bluetooth device. Never use a real guest's account.
- No production deployment. The pilot runs against a PMS v206 test instance, or production only with your separate approval.
- No automatic TV updates: `TV_APP_LATEST` stays 1.20, and only TV 113 is updated, by hand.
- Browser cleanup stays disabled.
- Power-outage, LPS / standby and Device Owner tests are excluded.
- The keystore and its password stay on your machine. Never paste them in chat.

## 0. Build and sign (on the machine with the hotel keystore and Android build tools)

You need:
- JDK 17 or newer;
- Android build tools with `aapt2`, `d8` or `dx`, `zipalign` and `apksigner` (Android SDK build-tools 30+ or the Debian packages `aapt dalvik-exchange zipalign apksigner`);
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

It writes `public/downloads/corali-tv-1.21.apk` and `corali-tv-1.21.apk.sha256`. Record:

| Item | Value |
|---|---|
| APK SHA-256 | |
| versionName / versionCode | 1.21 / 22 |
| Certificate SHA-256 | CE:E3:…:DB:81 (must match) |

Do not copy the APK to the server's `/tvapp` link, and do not change `TV_APP_LATEST`.

## 1. Before the upgrade (TV 113 on Corali TV 1.20)

Connect from a computer on the hotel network. `TV113_IP` is the TV's address shown in Omada or under Settings → Network.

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

Record:
- versionCode 21;
- the number of accounts;
- whether Device Admin is active;
- in PMS → Corali TV for room 113: link, Self-ADB, sound policy and lock state;
- that the welcome page works.

## 2. Upgrade to 1.21 (keeps all app data)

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
adb -s "$TV113_IP:5555" shell am start -n gr.hotelcorali.tv/.MainActivity
```
```bash
adb -s "$TV113_IP:5555" reboot
```

**Upgrade evidence**, after the reboot:

| Check | Result |
|---|---|
| Same number of accounts as before (hotel account kept) | |
| Device Admin still active | |
| Room link, server and Self-ADB PASS on the set-up screen | |
| Wi-Fi, volume policy and lock unchanged | |
| Welcome page works. Before enrollment the room is still a «legacy, unverified» room: PMS → Corali TV shows «χωρίς επιβεβαιωμένη TV» | |
| No automatic cleanup before enrollment | |

## 3. Enrollment

1. In PMS → Corali TV, create the 6-digit code for 113 and enter it on the TV set-up screen.
2. Check the set-up screen: «Εγκατάσταση: xxxxxxxx… · VERIFIED · σύνδεση 1».
3. Check PMS → Corali TV → «Ταυτότητα TV»: room 113 shows the same 8 characters, binding 1, no mismatch.
4. Lock the settings (PMS → Corali TV → Lock) and turn Bluetooth on.
5. Press «Αποθήκευση αρχικής κατάστασης» on the set-up screen. PMS shows «✓ για αυτή τη σύνδεση».
6. Guest-page protection: open the 113 TV link on a phone. Expect the hotel logo only, with no name, Wi-Fi or messages. The TV shows everything.

## 4. Checkout cycle. Run it TWICE (cycle A and cycle B), test accounts only.

| # | Step | Expected | A | B |
|---|---|---|---|---|
| 1 | Check in the test guest in room 113 | TV shows welcome and guest notice | | |
| 2 | Sign in to YouTube and Netflix (test accounts); pair the test Bluetooth device; optionally add the test Google account and install a test store app | — | | |
| 3 | Send a reception message to 113; read it on the TV | only the TV can mark it read | | |
| 4 | Guest request from the TV (e.g. towels) | appears in PMS with the installation recorded | | |
| 5 | Try Unlock from PMS while the guest is checked in | refused: `ROOM_OCCUPIED` | | |
| 6 | Check out | the cleanup job starts within about 20 s | | |
| 7 | Streaming apps | cleared locally (signed out on the TV); welcome screen back | | |
| 8 | Test Bluetooth or Google account still present | `NEEDS_STAFF` with the reason (never READY) | | |
| 9 | Remove them by hand on the TV | READY within 5 minutes (or staff «Ελέγχθηκε») | | |
| 10 | With Bluetooth switched off during a run | `BLUETOOTH_UNKNOWN`, never READY | | |
| 11 | Hotel Google account, Wi-Fi, volume policy, room link, lock | unchanged | | |
| 12 | Room Turnover: TV step | done only after READY or «Ελέγχθηκε» | | |
| 13 | Check-in rule `warn` / `block` / `off` (Housekeeping → Ρυθμίσεις) | warning plus high alert / 409 / as before | | |
| 14 | New check-in before a pending cleanup runs (TV switched off, check in, TV on) | `BLOCKED_NEW_GUEST`, nothing cleared | | |

## 5. Identity scenarios (once, after cycle A)

| Scenario | How | Expected |
|---|---|---|
| Duplicate installation | On a second test device (or after «Clear data» of Corali TV on 113), enter 113's code | PENDING plus `DEVICE_IDENTITY_MISMATCH`; no cleanup; the old installation keeps working. Reject or approve; after approval, save a new baseline |
| Incorrect room code | Enter an occupied room's code on 113 | move request (PENDING); 113 stays bound until staff decide |
| Stale binding | Approve or release in PMS | TV gets the new binding; baseline shows «παλιά»; next cleanup `BASELINE_OUTDATED` until a new baseline |
| Manual staff recovery | «Ελέγχθηκε» on a `NEEDS_STAFF` job; «Αποδέσμευση» then re-enroll with a new code | job settled and alert closed; after release the room is device-only (link shows only the logo) until re-enrollment |
| Restart / reboot | Force-stop the app; reboot the TV | welcome page back by itself (device session renews); identity VERIFIED |

## 6. Browser identification (read-only, no cleanup)

```bash
adb -s "$TV113_IP:5555" shell cmd package query-activities -a android.intent.action.VIEW -d https://example.com
```
```bash
adb -s "$TV113_IP:5555" shell pm list packages | grep -iE "browser|chrome|webview|mediatek.browservice|xiaomi"
```

Send both outputs. Browser cleanup is added only after a safe, reproducible pilot with a test account. `com.mediatek.browservice` stays protected until then.

## 7. Evidence to send back

Strip any account names or e-mails from the evidence before sending it.

- §0 table: APK SHA-256 and certificate.
- §1 and §2 outputs before and after the upgrade.
- §4 tables for cycles A and B.
- §5 results.
- §6 outputs.
- Screenshots of PMS → Corali TV (identity panel, job history) after each cycle.
- The TV's start-up log: set-up screen → «Καταγραφή εκκίνησης».
