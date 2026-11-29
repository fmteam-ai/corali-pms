# Corali TV v206 — final acceptance report (PMS v206 / Corali TV 1.21)

## Production-readiness decision: **NOT VERIFIED — do not deploy, do not enable automatic TV updates**

The code, security fix and automated QA are complete. Three mandatory acceptance items cannot be produced in this environment and are still open (§1, §3):

1. **Signed 1.21 APK.**
   - It needs the hotel's signing key, which isn't available here.
   - The Android build tools are also unreachable from this session: `dl.google.com` is blocked and the Ubuntu mirrors answered 503 / 504.
2. **The 1.20 → 1.21 upgrade test.**
3. **Two TV 113 checkout cycles.**

Items 2 and 3 need the physical TV and the signed APK.

`TV_APP_LATEST` stays 1.20, so no TV is told to update. Nothing is deployed. `corali-web-installer-v206-access.txt` is never uploaded or committed.

## 1. Android 1.21 delivery

**Source**
- Corali TV **1.21, versionCode 22**, package `gr.hotelcorali.tv`.
- Compile-checked against the Android 11 framework (javac exit 0). The JVM tests (`ParseTest`) pass.

**Build and sign on your machine**, where the hotel keystore is. The script refuses any APK that is not signed with the hotel certificate or not versionCode 22, and prints the SHA-256.

```bash
ANDROID_JAR=/path/android-30.jar CORALI_TV_KEYSTORE=/path/corali-tv.jks CORALI_TV_KEYSTORE_PASS=… bash scripts/build-tv-app.sh
```

**Expected values**
- Output: `public/downloads/corali-tv-1.21.apk` plus `.sha256`.
- Signing certificate SHA-256 (CN=Corali TV, O=Hotel Corali): `CE:E3:7A:B0:0D:56:3E:52:1B:86:B2:F1:A6:7E:E5:DA:41:3E:4E:91:69:A9:19:06:CF:34:9B:B3:53:9B:DB:81`.
- `/tvapp` still serves the 1.20 file. Publish 1.21 only after approval.
- Never send the keystore or its password in chat.

**Install (pilot, TV 113 only)**
```bash
adb install -r public/downloads/corali-tv-1.21.apk
```
- `-r` keeps the app's data. Never uninstall first: that deletes the room link, baseline, Device Admin and Self-ADB key.
- Android refuses an APK with a different signature. That is the expected safe failure.

**Upgrade evidence (1.20 → 1.21) — NOT RUN.** Record each before / after:
- `dumpsys package gr.hotelcorali.tv | grep -E "versionCode|signatures"`
- Corali TV set-up screen: room, server and Self-ADB PASS.
- Device Admin still active.
- The hotel Google account is still present.
- Wi-Fi, volume policy and settings lock unchanged.
- Corali TV is still a 1.20-style legacy TV until enrolled: welcome page, messages, sound and commands work.

## 2. Rollout compatibility (verified in code and tests)

**Corali TV 1.20 TVs (today: all rooms, including HORIZON 112)**
- They keep the welcome page, messages, sound policy, screen commands and Lock / Unlock.
- This is the v205 behaviour, kept while a room has never had a verified TV.

**Automatic check-out cleanup is NOT available until a room's TV runs 1.21 and is enrolled.**
- Staff see three grouped warnings:
  - «η αυτόματη εκκαθάριση ΔΕΝ είναι διαθέσιμη μέχρι … Corali TV 1.21»;
  - «… εκκαθάριση σε αναμονή που ΔΕΝ μπορεί να εκτελεστεί»;
  - for any TV in use that is still unenrolled: «… η οθόνη καλωσορίσματος δίνεται ακόμη σε όποιον έχει τον σύνδεσμο».
- PMS → Corali TV marks each such room.

**READY and STAFF_CHECK**
- An unverified room is never shown as automatically READY. READY needs complete v2 evidence from the verified installation.
- A manual staff check shows as «ελέγχθηκε χειροκίνητα», never as automatic READY.
- Manual STAFF_CHECK («Ελέγχθηκε») is preserved for every unsuccessful, stuck or legacy departure.

## 3. TV 113 pilot — NOT RUN

The current checklist is `docs/TV-113-PILOT-v206.md`. Part A is the upgrade test against production v204 (passed 29/11). Part B is full acceptance against the isolated test PMS (`docs/TV-PILOT-TEST-ENV-v206.md`, awaiting approval). The list below is the earlier summary.

**Prerequisites**
- The signed 1.21 APK.
- PMS v206 on a test instance, or production only with your approval.
- TV 113 in an empty room.
- Test Google, YouTube and Netflix accounts only.

**Run each step in both cycles and note PASS / FAIL**

1. **Install and identity.** Upgrade 1.20 → 1.21 (§1), then reboot.
   - The set-up screen shows the installation id (8 characters), and Self-ADB PASS.
2. **Enrollment and binding.** Create a 6-digit code in PMS and enter it on the TV.
   - PMS → Corali TV → «Ταυτότητα TV» shows the same 8 characters and «σύνδεση 1», with no mismatch.
3. **Guest-page protection.** Open the room's TV link in a phone or computer browser.
   - Only the hotel logo shows: no guest name, Wi-Fi, messages or requests.
   - The TV itself shows everything.
   - Send a reception message: only the TV can mark it read.
4. **Baseline.** Turn Bluetooth on and lock the settings (Lock in PMS), then save the baseline on the TV.
   - PMS shows «✓ για αυτή τη σύνδεση».
5. **Guest use.** Check in a test guest.
   - Sign in to YouTube and Netflix with the test accounts.
   - Pair a test Bluetooth device.
   - Optionally add a test Google account and install a test store app.
   - Check out.
6. **Cleanup.**
   - Streaming apps are cleared locally, and the welcome screen is back.
   - A remaining test Bluetooth pairing, test Google account or protected-name store app gives `NEEDS_STAFF` with the reason. Remove it by hand: READY within 5 minutes.
   - With Bluetooth switched off: `BLUETOOTH_UNKNOWN`, never READY.
7. **Hotel account and settings.** The hotel Google account is still there. Wi-Fi, volume policy, room link and the settings lock are unchanged.
8. **Turnover status.** The Room Turnover TV step shows done only after READY or «Ελέγχθηκε».
9. **Duplicate installation.** On a second device, or after clearing Corali TV's data on 113, enter the same room's code.
   - It shows PENDING with a `DEVICE_IDENTITY_MISMATCH` alert, and no cleanup runs.
   - Reject it, or approve it, then save a new baseline.
10. **Incorrect room code.** Enter another, occupied room's code on 113.
    - A move request (PENDING). 113 stays bound until staff decide.
11. **Stale binding.** Approve or release in PMS, then check:
    - The TV gets the new binding.
    - The old baseline shows «παλιά».
    - The next cleanup is `BASELINE_OUTDATED` until a new baseline is saved.
12. **Occupied-room protection.**
    - With a guest checked in, a plain Unlock from PMS is refused (`ROOM_OCCUPIED`).
    - **Pilot amendment (owner, 29/11/2026): maintenance unlock.** Owner / admin can still unlock **one** occupied room with a written reason. The reason is kept with the request in the audit history. A MENU_LOCK is queued **15 minutes later** by itself (source `relock`, kept 24 h so a TV that is off still gets it); no other command cancels it, and the PMS shows «αυτόματο κλείδωμα στις …». The occupied-room warning and the checkout lock check stay as they are.
    - Checking a new guest in while a cleanup is pending gives `BLOCKED_NEW_GUEST`, and nothing is cleared.
13. **Manual staff recovery.** On a `NEEDS_STAFF` job, «Ελέγχθηκε» settles it and closes the alert. «Αποδέσμευση» (release binding) makes the room device-only until a TV is enrolled again.
14. **Restart and reboot.** Restart the app and reboot the TV. The welcome page comes back by itself (the device session renews), and cleanup still works.
15. **Check-in rule.** `warn` gives a warning plus a high-priority alert, `block` gives 409, and `off` behaves as before.

**Excluded:** power outage, LPS / standby and Device Owner.

## 4. Browser and protected packages

**Protected packages: identical lists in the app and the PMS**
- Exact entries: `gr.hotelcorali.tv`, `com.netflix.tokenmanager`, Google Mobile Services, Google Services Framework, the Play Store, TV Settings and the Google TV launcher.
- Prefixes: `gr.hotelcorali.`, `com.google.`, `com.android.`, `android`, `com.realtek.`, `com.expressluck.`, `com.mediatek.`, `com.amlogic.`, `com.xiaomi.`, `com.mitv.`.
- The comparison is enforced by a test.

**Allowlist**
- Cleared: YouTube, YouTube Music, Netflix, Prime Video and Disney+, only if installed.
- Never cleared: `com.netflix.tokenmanager` and `com.mediatek.browservice`.

**Browser: NOT identified yet. Browser cleanup is NOT added.**
- To identify the user-accessible browser on the Xiaomi, staff run this read-only command and report the output:
  ```bash
  adb shell cmd package query-activities -a android.intent.action.VIEW -d https://example.com
  ```
- Browser cleanup will be added only after a safe, reproducible pilot on TV 113 with a test account.

## 5. Automated results

- **Release QA:** 23/23 flows PASS on the packaged release with a real PostgreSQL, including F23: real HTTP requests to the packaged server for copied links, fake / expired / released sessions, room isolation, message acknowledgements, online status, guest requests and the assistant. Release hash `4465c5f63d8705df51ba7105901b633cb4b1f00717a70869a5288064ed475c50`; the archive, `.sha256`, QA report and installer all name it.
- **Tests:** 580/580, including the full v205 suite, 31 identity tests and 10 device-security tests.
- **Mandatory security tests** (`tests/tv-device-auth.test.ts`): copied link cannot impersonate the TV; unauthorized message read, requests, assistant and photos refused; no false online status; room A's credentials don't work in room B; revoked, released, superseded, reassigned and expired installations lose access; requests and assistant actions attributed to the installation; the TV keeps working after restart or reboot; checkout-cleanup protections intact. Several route checks verify the wiring in the source rather than over HTTP.
- **Other checks:** typecheck clean, lint 0 errors, Android compile OK.

## 6. Outstanding findings

| Severity | Finding | Status |
|---|---|---|
| Blocker (acceptance) | Signed 1.21 APK, upgrade evidence, two TV 113 cycles | Open: needs the hotel key and the TV |
| Blocker (acceptance) | Browser identification on the Xiaomi | Open: needs the command output above |
| Medium | Rooms never enrolled (all, until rollout) still serve their welcome page to anyone with the link, as in v205 | Documented. Staff warning shown. Closes per room at enrollment |
| Medium | HORIZON 112 and every 1.20 TV: no automatic cleanup until 1.21 plus enrollment | Documented. Manual «Ελέγχθηκε» |
| Low | Network check is network kind plus IPv4 gateway (Android hides the Wi-Fi name); saved guest Wi-Fi networks are not detected | Documented |
| Low | The TV link must not redirect to another host (the device cookie is set for the link's origin) | Check in the pilot (step 3) |
| Low | A database deadlock is possible on a concurrent approve / reassign of the same two rooms (PostgreSQL aborts one side) | Documented |

Four independent code reviews found no remaining P1. All P2 findings are fixed and tested. See `QA-v206.md`.

## 7. v205 compatibility

- **Database:** additive migration only, safe to re-run. Rolling back means reinstalling production v204, which ignores the new tables and columns.
- **API:** v205 and Android 1.20 API contracts are unchanged for rooms that were never enrolled.
- **PMS and staff workflows:**
  - The check-in rule warn (default) / block / off, STAFF_CHECK, the v205 alerts, housekeeping, room settings and TV controls are unchanged.
  - The only intended additions: identity-mismatch and rollout warnings, unlock refused in occupied rooms, and READY needing locked settings plus verified identity.
- **Gateway kit:** its shared privacy core stays byte-identical.

## Signed Corali TV 1.21 (verified)

- **Built and signed** on GitHub Actions run https://github.com/fmteam-ai/corali-pms/actions/runs/46252916413 (commit `7c061afe`), after the owner's approval. The original hotel keystore was found in the owner's Downloads and verified locally by its certificate SHA-256 before use. It lives only in the owner's files and in the approval-gated environment `corali-tv-signing`.
- **Package and version:** `gr.hotelcorali.tv`, versionName 1.21, versionCode 22.
- **Signature:** APK Signature Scheme v2 and v3 valid.
- **Certificate:** `CN=Corali TV, O=Hotel Corali, C=GR`, SHA-256 `cee37ab00d563e521b86b2f1a67ee5da413e4e9169a91906cf349bb3539bdb81`, the same as 1.20.
- **APK SHA-256:** `61488c41f2d1162f9304de7bdcd2ba0bb9be0eeedd5593f38950e2a67878054d`.
- **Installed on TV 113** (29/11/2026) as an update, no uninstall. Link fingerprint `f712573e` and room 113 kept. **Part A passed** on its functional rows on 29/11 (details in `docs/TV-113-PILOT-v206.md` A3). Re-locked from the PMS (LOCKED 13:09). Volume and the sound policy (max 30%) work on the TV.
- **Unchanged:** not published on `/tvapp`, and `TV_APP_LATEST` stays 1.20.
