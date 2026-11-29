# Corali TV — Phase 1 + Phase 2 delivery (PMS v206 / Corali TV 1.21)

**Verdict: NOT VERIFIED**

- The automated checks pass: release QA 22/22 flows, 569/569 tests, typecheck and lint clean, Android compile and JVM tests OK.
- Two mandatory items are still open:
  - the real-device acceptance on TV 113, which only you can run;
  - the signed 1.21 APK, which needs the hotel's signing key (not in this environment).
- Not deployed. Do not deploy to production before both are resolved and you approve.

## 1. Files changed (vs v205, commit 9b85b46 → 2ff873d)

**New**
- `scripts/tv-identity-core.mjs`: pure identity rules.
- `scripts/tv-identity.mjs`: registry, enrollment, approve / reject / release, alerts.
- `scripts/tv-agent-privacy.mjs`: claim / authorize / report with identity checks (moved from `lib/tv-privacy.ts`; the existing rules are unchanged).
- `.d.mts` declarations for the three files above.
- `tests/tv-identity.test.ts`: 22 tests (instructions 1–18 plus review fixes).

**PMS**
- `server/postgres-schema.sql`: additive migration.
- `lib/tv-privacy.ts`, `lib/tv.ts` (setup = enrollment), `lib/tv-messages.ts` (`screenRoom` also returns `screenId`).
- `lib/tv-commands.ts`: an unlock queued before a check-in is not delivered.
- TV routes: `app/api/public/tv/{setup, [token]/urgent, [token]/privacy, [token]/command}`.
- PMS routes: `app/api/pms/tv-privacy` (approve / reject / release / ack) and `app/api/pms/tv/sound` (unlock refused while occupied).
- `app/pms/tv/privacy-manager.tsx`: «Ταυτότητα TV» panel; «ready» shown only when the verdict confirms it.
- `app/pms/tv/sound-manager.tsx`.
- `app/tv/[token]/tv-screen.tsx` + `tv.css`: guest privacy notice.
- `scripts/reliability-core.mjs`: `DEVICE_IDENTITY_MISMATCH`, pending enrollment, rooms that cannot clear, unlocked TV in an occupied room.
- `scripts/tv-privacy-core.mjs` (+ identical gateway copy): unified protected list, evidence v2, JSON-null count fix.
- `scripts/tv-privacy-verdict-core.mjs`: v2 gaps.
- `scripts/release-qa.mjs`: new flow F22.
- Version files moved to v206.

**Android**
- `AndroidManifest.xml`: 1.21 / versionCode 22.
- `Prefs.java`: installation id, binding.
- `SetupActivity.java`: enrollment; shows the installation id.
- `WakeService.java`: `iid` / `bv` / `bb`, identity answer, command results carry the id.
- `PrivacyAgent.java`: run cross-check, baseline binding, authorize, tri-state reads, protected state, no profile removal.
- `SelfAdbProbe.java`: protected list, `pm remove-user` removed.
- `test/ParseTest.java`, `README.md`.

**Tests**
- `tests/tv-privacy-phase0.test.ts`: two v205 assertions follow moved code or the intended app version (no check weakened, see §5).

## 2. Migration and rollback

**Migration: additive only, re-run safe.**
- New table `tv_installations`.
- New columns:
  - `tv_screens`: `install_id`, `binding_version`, `bound_at`, `identity_mismatch_*`, `privacy_baseline_binding`;
  - `tv_privacy_jobs`: `install_id`, `binding_version`, `authorized_at_ms`;
  - `tv_installations`: `requested_screen_id`.
- New partial unique index `tv_screens(owner_id, install_id)`.
- No existing data is changed or deleted.

**Rollback**
- PMS: reinstall the v205 package (the installer backs up PostgreSQL first). v205 ignores the new table and columns; no down-migration is needed.
- TVs: nothing to roll back while `TV_APP_LATEST` stays 1.20, because no TV is updated.
- Once 1.21 is on a TV, rollback is a roll-forward APK, as in the earlier rollback plan. A downgrade with `-d` is not assumed to work.

## 3. APK

**Source:** Corali TV **1.21, versionCode 22** (package `gr.hotelcorali.tv`).

**Compile-checked** against the Android 11 framework jar; the JVM tests pass.

**Not built or signed here.** The hotel keystore (CN=Corali TV, O=Hotel Corali, SHA-256 CE:E3:7A:…:DB:81) is not available, and Google's Android build tools are blocked here.
- Android accepts an update only with the same signature.
- To build it, provide the keystore through a secure form, never in chat, or build it on your machine with the same key.

**No TV is told to update:** `TV_APP_LATEST` is still 1.20.

## 4. PMS package (cPanel)

Upload: `corali-pms-cpanel-v206-root.tar.gz` + `.sha256` + `corali-web-installer-v206.php`.

**Do NOT upload `corali-web-installer-v206-access.txt`.** Open it locally only.

- Release hash: `66902842ef40805fa43302e97ea473a763904c1b6d5084a5daa70239efa253c8`. The archive, `.sha256`, QA report and installer all name the same hash.
- Also delivered: QA evidence, diagnostics, watchdog (unchanged: no `fly deploy` needed) and the source archive `corali-pms-source-v206.tar.gz`.

## 5. Automated results

**Release QA:** 22/22 flows PASS on the packaged release with a real PostgreSQL.
- New flow F22: enrollment, a verified-only claim → authorize → report → READY (v2), and a second installation → high-priority `DEVICE_IDENTITY_MISMATCH` with no clearing.

**Tests:** 569/569. That is 547 from v205 plus the 22 identity tests:

| # | Scenario | Tested in |
|---|---|---|
| 1 | Enrollment | 1 |
| 2 | Duplicate installation / same token | 2 |
| 3 | Wrong identity | 3 |
| 4 | Wrong room | 4 |
| 5 | Reassignment | 5 |
| 6 | Reinstall needs enrollment | 6 |
| 7 | Protected exclusions, plus the Java ↔ JS list comparison | 7 |
| 8 | Hotel account | 8 |
| 9 | Unknown Bluetooth | 9 |
| 10 | Unknown accounts / profiles | 10 |
| 11 | Success evidence | 11 |
| 12 | Incomplete / contradictory evidence | 12 |
| 13 | New check-in while the clearing is pending | 13 |
| 14 | Manual staff verification | 14 |
| 15 | Legacy compatibility | 15 |
| 16 | Concurrent / repeated jobs | 16 |
| 17 | Invalid / expired / foreign claims | 17 |
| 18 | v205 check-in rule, alerts and unlock rule unchanged | 18 |
| — | Review fixes | 19–22 |

**Other checks:** typecheck and lint clean (0 errors); Android `javac` OK; `ParseTest` ALL OK.

**Two v205 assertions were updated, not weakened:**
- "1.20 untouched in Phase 0" now asserts the source is 1.21 while `TV_APP_LATEST` stays 1.20.
- Two source checks now read the file the TV-agent code moved to (the same SQL is asserted).
- Every other v205 test is unchanged.

## 6. TV 113 acceptance — NOT RUN (to be done by you, at least 2 repetitions)

Prerequisites:
- the signed 1.21 APK;
- a test guest account (never a real guest's);
- TV 113 in an empty room;
- PMS v206 installed on a test or production instance, with your approval.

Run each step twice and note PASS / FAIL:

1. **Install and Self-ADB.** Install 1.21 over 1.20 (same signature). Reboot. On the set-up screen, Self-ADB shows PASS. Note the installation id (first 8 characters).
2. **Enrollment.** In PMS, create a 6-digit code for 113 and enter it on the TV. In PMS → Corali TV → «Ταυτότητα TV», 113 shows the same 8 characters, «σύνδεση 1», with no mismatch.
3. **Baseline.** Turn Bluetooth on and lock the settings. Press «Αποθήκευση αρχικής κατάστασης». PMS shows «✓ για αυτή τη σύνδεση».
4. **Guest use.** Check a test guest in. Sign in to YouTube and Netflix with the test accounts. Pair a test Bluetooth device. Optionally add a test Google account. Check out.
5. **Cleanup.** The job runs in about 20 s. The streaming apps show signed out locally. The welcome screen is back. Then:
   - With a Bluetooth pairing or Google account left: the job shows `NEEDS_STAFF` (GUEST_BLUETOOTH / GUEST_GOOGLE_ACCOUNT). Remove them by hand; within 5 minutes it should become READY.
   - With Bluetooth off during the run: `NEEDS_STAFF · BLUETOOTH_UNKNOWN`, never READY.
6. **Hotel account and settings.** The hotel Google account is still present. Wi-Fi, volume policy, room link and settings lock are unchanged. Compare with the baseline and the PMS sound panel.
7. **Inventories.** Every installed app of the hotel, Google and Xiaomi is still there. Only the guest's test-installed app was cleared, and none was removed without approval.
8. **Staff verification.** On a NEEDS_STAFF job, «Ελέγχθηκε» settles it and the alert closes.
9. **Check-in rule.**
   - `warn`: a check-in before READY goes ahead, with a warning and a high-priority alert.
   - `block`: the check-in is refused with 409 until READY or «Ελέγχθηκε».
   - `off`: as before.
10. **No stale job effect.** Check out, then check a new guest in before the TV runs the job (TV off or offline). Turn the TV on. The job becomes `BLOCKED_NEW_GUEST` and nothing is cleared for the new guest.
11. **Unlock while occupied.** With a guest checked in, Unlock from PMS is refused (`ROOM_OCCUPIED`).
12. **Mismatch (optional).** Clear Corali TV's app data on 113, or reinstall it. The new id appears as PENDING with a mismatch alert, and no clearing runs. Approve it, then save a new baseline.

Excluded as instructed: power-outage tests, LPS / standby, Device Owner and factory reset. HORIZON 112 stays on 1.20 and is unchanged.

## 7. Security and backward-compatibility review

**Three independent review rounds by separate agents, code only, no P1.**
- Round 1: six P2 findings, all fixed and tested. Mismatching command results; move requests; staff-code enrollment capped; staff release of a binding plus the TV showing its id; fragile protected-settings comparison; a rollout warning for rooms that cannot clear.
- Round 2: no P2. Its P3 findings are fixed or documented in `QA-v206.md`.
- Round 3 (full v205 → v206): six P2 findings; five fixed and tested (protected-prefix guest apps, READY requires LOCKED, no-Bluetooth-hardware TVs, server baseline check before clearing, behaviour tests), one documented as a limitation needing your decision (guest web pages, above). P3 findings fixed or documented.

**Authentication** is still the screen token. The installation id is an identifier, not a secret, and is not stored as one.
- Only the verified installation, holding the current binding, can claim a run. The claim is re-checked in SQL, `authorize` and the report re-read the binding inside the transaction, and READY requires an `authorize` on the same lease.
- A mismatch gets no command, policy, heartbeat screen-state update or clearing, and its command results are refused (409).
- **Limitation (not identity-checked, unchanged since v205):** the guest web pages of the TV link (`/tv/<token>` and its `seen`, `request`, `cancel`, `instay`, `assistant`, `message-image` calls). Whoever has the link sees the welcome page, including the room's Wi-Fi password as before. They can also mark a reception message as read and keep «last seen» fresh. These pages never clear anything, send commands or affect READY. Closing this needs the app to pass its id to the page (a future change, needs your decision).
- Nothing is revoked or deleted automatically.
- Account names and Bluetooth addresses never leave the TV (hashes and counts only).

**Older apps (≤ 1.20)** keep the welcome screen, messages, sound, commands and lock (`LEGACY`) but **no automatic clearing**. On an enrolled TV an old client is a mismatch, so it cannot bypass the checks.

**Gateway kit:** its shared core is byte-identical to the PMS copy. The gateway now protects the same broader list (more conservative).

## 8. Remaining risks

- **HORIZON 112 loses automatic clearing after deploy** until it runs 1.21, is enrolled and has a new baseline. Staff settle its departures with «Ελέγχθηκε». The PMS shows a warning: «… ΔΕΝ μπορεί να εκτελεστεί». Recommended order: install the 1.21 APK, enroll, save the baseline, then deploy v206 (or accept the manual period).
- **Wi-Fi is checked by network kind plus IPv4 gateway**, not by Wi-Fi name: Android 10+ hides the name from the app. A TV with no IPv4 gateway can never be READY.
- **Stricter rules mean more NEEDS_STAFF early on.** Bluetooth must be on (a TV without Bluetooth hardware is fine). The settings must be **locked** both to save the baseline and for READY. A guest-installed app with a protected name (e.g. a store `com.google.*` app) is never cleared automatically → NEEDS_STAFF until staff remove it.
- **Local clearing is not a provider-side sign-out.** The guest notice asks guests to sign out themselves. Removing Google accounts, Android profiles and Bluetooth pairings is left to staff (not automated, as instructed).
- **Still unverified on real devices:**
  - whether `pm clear` really signs the guest out locally in each app on Xiaomi;
  - Disney+ and YouTube Music;
  - `com.mediatek.browservice` (protected, not cleared, not tested as a browser).
- **Documented minor items:** a possible database deadlock on concurrent approve / reassign of the same two rooms (PostgreSQL aborts one side); an acknowledged mismatch alert reappears while the other installation keeps checking in.
