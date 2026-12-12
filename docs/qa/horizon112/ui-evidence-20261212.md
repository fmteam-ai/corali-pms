# HORIZON 112: read-only UI evidence (2026-12-12), redacted summary

Source: `android-tv/test/horizon112-account-readonly.ps1` (SHA-256 `ee472af5…`, built on the owner's PC from the 113 script, identical to the repo), run from the owner's PC. Nothing was pressed by the script. Screens opened by hand with the remote, after «Ξεκλείδωμα» from pms-test; relocked afterwards.
Firmware: `HORIZON/HORIZON_4K_RATV3/cottongreen:14/UKRC.260302.020/15128738:user/release-keys`, Expressluck, sdk 34, el-GR. Settings two-panel, launcherx present (Google TV). Users 0,10 (current 0). User 0: 1 `com.google` account (hotel, PMS registry #a7aa42; script hash acct#27b291d8 / name#1fad3e78). Account-cleanup component not installed.

| Screen | Window | Finding |
|---|---|---|
| ui-01 | `com.android.tv.settings/.MainSettings` (two-panel) | Settings home. The entry is **«Λογαριασμοί και προφίλ»** (Xiaomi 113: different label; the pack reads `accounts_category_title` from the firmware, so the word is not pinned by hand). Right pane header `decor_title` repeats it (header, not a target — same as 113). Sections «ΛΟΓΑΡΙΑΣΜΟΙ GOOGLE TV» / «ΛΟΓΑΡΙΑΣΜΟΙ ΠΑΙΔΙΩΝ». |
| ui-02 | same | 1 account row (title = name#, summary = acct#), «Προσθήκη λογαριασμού», «Προσθήκη παιδιού». Only the Settings package on screen. |
| ui-03 | same | Hotel account pane (`decor_title`/`decor_subtitle` = name#/acct#). Rows: Google Home, Πληρωμή και Αγορές, Κλείδωμα προφίλ (OFF), Λειτουργία Μόνο εφαρμογές (OFF), **«Κατάργηση προφίλ»** (focused). Inline preview `info_title` «Να καταργηθεί ο λογαριασμός;», `info_summary` «Με την κατάργηση αυτού του λογαριασμού θα διαγραφούν όλα τα σχετικά δεδομένα από τη συσκευή σας, συμπεριλαμβανομένων των συσχετισμένων λογαριασμών παιδιών.» |

## Comparison with the Xiaomi 113 pack
- Remove row label **«Κατάργηση προφίλ»** and preview title **«Να καταργηθεί ο λογαριασμός;»**: identical to the shipped 113 pack (launcherx strings).
- The script's «!!! WHOLE-DEVICE WORDING» on ui-03 came from the stem «διαγραφ» in the preview («…θα διαγραφούν…»): one account's data, not a reset — same as on the 113. The TV component's DENY lists do not match it. The warning is kept (stricter on the technician side).
- No «Εναλλαγή λογαριασμού» row in the hotel pane: expected, the hotel account is the only/active account (on the 113 the row appears only in a NON-active account's pane).

## Still needed before a pack line (same gates as the 113, `devicePinsComplete()`)
1. Disposable account («Mytest») added by the owner: ui-04 = hotel account's pane while the disposable one is active (must show «Εναλλαγή λογαριασμού»), ui-05 = the active (disposable) account's pane (must NOT show it).
2. Owner switches to the hotel account; live dialog of the disposable account's «Κατάργηση προφίλ» dumped (title, buttons, resumed launcher activity); closed with BACK, nothing confirmed.
3. Generator → proposal → independent review → pack in `Selectors.PACKS` for this exact fingerprint → JVM tests → hotel-signed component build (owner approval) → install on 112 → supervised trial → owner approval.

## Disposable account, live dialog (2026-12-12 evening)
- ui-04 / ui-05 (labels swapped by timing: the owner had already switched back to the hotel account): the **hotel (active)** pane has NO «Εναλλαγή λογαριασμού»; the **Mytest (non-active)** pane shows **«Εναλλαγή λογαριασμού»** (summary «Για διαχείριση των ρυθμίσεων του λογαριασμού …») above «Κατάργηση προφίλ». Same as the 113 → gSwitch evidence and the active-account premise are both present.
- ui-06: taken before the dialog was open (Settings pane, remove row focused, inline preview only).
- First OK on Mytest's «Κατάργηση προφίλ»: a dialog flashed and the TV went to Home; read-only check right after: `0/com.google=2`, users 0,10 — nothing removed.
- Second OK, filmed by the owner (video, frames reviewed, not committed — e-mails visible): the dialog opened — title **«Να καταργηθεί ο λογαριασμός;»**, text «Αυτή η ενέργεια θα καταργήσει τον λογαριασμό σας και δεν θα είστε πλέον συνδεδεμένοι στις υπηρεσίες Google σε αυτή τη συσκευή.», buttons **«Κατάργηση»** (focused by default) and «Ακύρωση» — identical to the 113. About 0.5 s later the dialog closed by itself, the row became «Mytest (αποσυνδεδεμένος)» with a spinner on «Κατάργηση προφίλ», and Mytest disappeared from the list. **The disposable account was removed by the physical OK** (most likely the same key press reaching the default-focused «Κατάργηση»), not by any script. The hotel account stayed in the list. To verify read-only: account count, users, hotel acct hash.
- Lesson for the procedure: on this firmware the confirmation's default button is «Κατάργηση»; a held/double OK can confirm. Future live-dialog evidence must be taken with a single short press, or read from the system log (Displayed …) instead of a UI dump.

## After the removal (read-only, `horizon112-ro-after`)
- `0/com.google = 1`, the remaining account is **acct#27b291d8 = the hotel account** (same hash as ui-02/03). User 10: 0 accounts. Users `0,10`, current 0 — unchanged. Component not installed.
- System log (`adb logcat -d ActivityTaskManager:I`, read-only, owner's PC), 20:51:04: `START u0 {cmp=com.google.android.apps.tv.launcherx/.accounts.sliceprovider.removal.AccountRemovalActivity (has extras)} … from uid 10040 (realCallingUid=1000)` → `Displayed …/.accounts.sliceprovider.removal.AccountRemovalActivity for user 0: +253ms`. **lActivity = `.accounts.sliceprovider.removal.AccountRemovalActivity`**, identical to the 113 pack.
- Also in the log: on entering Settings (20:49:53) the launcher started `.profile.core.AccountVerificationActivity` (`ACTIVE_ACCOUNT_REAUTH`) — noted for the component (a re-auth screen may appear when Settings opens; it must be treated as «unknown screen → stop»).

## Pins observed on this firmware vs the shipped 113 pack
| Pin | HORIZON 112 | Xiaomi 113 pack |
|---|---|---|
| gRemove (remove row) | «Κατάργηση προφίλ» | «Κατάργηση προφίλ» |
| gSwitch (non-active pane) | «Εναλλαγή λογαριασμού» | «Εναλλαγή λογαριασμού» |
| lTitle (dialog title) | «Να καταργηθεί ο λογαριασμός;» (video) | same |
| lOk (confirm button) | «Κατάργηση», focused by default (video) | «Κατάργηση» |
| lActivity | `.accounts.sliceprovider.removal.AccountRemovalActivity` (log) | same |
| Settings entry | «Λογαριασμοί και προφίλ» (read from `accounts_category_title` on the TV) | read from the firmware |

Open before a pack line: the redacted XML dumps + firmware strings (`-WithApkPull`) for the generator (P7: the words must be firmware strings in el), generator run, independent review, JVM tests, signed component build (owner approval), install, supervised trial with a new disposable sign-in, owner approval.

## Selector packs (12/12/2026) — Greek AND English, chosen automatically by the TV's language

| Pack | Source | Words (remove row · button · switch row · dialog title) |
|---|---|---|
| `horizon-HORIZON4KRATV3-34-15128738-el` | observed: UI dumps 01/02/04/05 + dialog on owner video + system log (P1–P9 PASS) | Κατάργηση προφίλ · Κατάργηση · Εναλλαγή λογαριασμού · Να καταργηθεί ο λογαριασμός; |
| `horizon-HORIZON4KRATV3-34-15128738-en` | derived: same firmware resources in English (`--derive-lang en`) | Remove profile · Remove · Switch account · Remove account? |
| `xiaomi-river-34-4.7.URTMIXM-en` | derived from the 113's firmware string tables of 03/12 (its «el» line re-derives identical to the shipped one) | Remove profile · Remove · Switch account · Remove account? |

- The owner confirmed on screen the English labels «Accounts & Profiles» and «Remove profile».
- Evidence files mapped for the generator: our ui-05 (Mytest, NON-active, has «Εναλλαγή λογαριασμού») → `ui-03-account-detail.xml`; our ui-04 (hotel, active, no switch row) → `ui-05-active-account-detail.xml`; dialog → `ui-06-confirm-observed.txt` (the dialog closed before a dump could be taken).
- Deny list made stricter for English: «and format», «& format», «format as» (firmware: «Delete and format as device storage»); «format» alone is not used because «information» contains it.
- **Language not captured** (e.g. German) on a known firmware → `ABORT LANGUAGE_NOT_PACKED <lang>`: nothing pressed, staff notice, **capability NOT revoked** (before: UNSUPPORTED_UI revoked it for the firmware).
- The English packs are **not yet observed on screen**: the supervised pilot confirms them once with the TV in English (disposable account only).
- Proposals stored verbatim: `docs/qa/horizon112/selector-pack-proposal-20261212-{el,en}.txt`, `docs/qa/xiaomi113/selector-pack-proposal-20261212-en.txt`; test X5 requires Selectors.java to carry exactly these four lines (with the 113 v6).

## Supervised trial 1 — Greek (12/12/2026, CR-2026-28B64B46, check-out 22:18, result 22:19)

- Component c2 installed by adb at 21:56. The first two installs were rejected by Play Protect (verdict 3, dialog → REJECT); the third, with someone at the TV, succeeded. No security setting was changed.
- Room switch: account removal ON, profile removal OFF. Registry: #3806f6 (Mytest) marked GUEST by the owner (2FA), #a7aa42 hotel.
- **Google accounts of the guest: 1 found · 1 removed · 0 left (removed and verified). Hotel account: present.** Profiles 0, Bluetooth 0, streaming cleared, Ambient as baseline, welcome ✓.
- Overall PARTIAL CLEAN, not because of the account:
  - `com.wbd.stream` (Max), firstInstallTime 20:36:58 — installed by Google Play when Mytest first signed in (account app restore). A real guest's sign-in will do the same; the check-out panel offers «Αφαίρεση».
  - a «com.google.*» app flagged as guest-installed: read-only lastUpdateTime shows only updates of preinstalled Google apps today; the one inside the Mytest window is `com.google.android.play.games` 22:02:57. These are system-app updates, not removable guest data.
- Finding: signing in a guest Google account triggers Play auto-install of that account's apps; the cleanup detects them (baseline diff) and staff remove them from the panel.

## Supervised trial 2 — English (12/12/2026, CR-2026-2CE8E58B, check-out 22:45, result 22:46)

- TV in English, Mytest (#3806f6) re-classified GUEST, hotel #a7aa42. The previous check-out's retry was stopped by the new check-in («σταμάτησε: νέος επισκέπτης», BLOCKED_NEW_GUEST) — the guard against touching a new guest works on the real TV.
- **Result: Google accounts 1 found · 0 removed · 1 left — `ABORT G_SWITCH_UNEXPECTED_SCREEN`.** Nothing pressed after the switch row; hotel account present; capability not revoked (code is not a UI mismatch).
- Cause: after «Switch account» the account pane shows the launcher preview under «Remove profile»: «Removing this account will delete all the related data from your device including associated kids accounts.» (resource 0x7f1404ce). «delete all» is in the Settings deny list. The Greek preview («…θα διαγραφούν όλα τα σχετικά δεδομένα…») was never denied, so trial 1 passed.
- Fix (component versionCode 3): `Selectors.ACCOUNT_DATA_PREVIEWS` takes out ONLY that exact sentence before the deny check. The sibling previews «…will require you to reset your device…» / «…signed-out offline mode…» and any other «delete all» stay refused. JVM AccountSelectorsTest 90/90; the generator mirrors it (P9 PASS, en pack unchanged).
- Lesson: a derived pack also needs the over-deny check (an «en» word on the panes the run reads must not be denied) — confirmed here on screen, which is why the English trial was required.
- Signed component c3 (versionCode 3, commit 110ee5f): sign run 49024822336, hand-off run 49026916730; `corali-accountcleanup-c3.apk` SHA-256 `5bab279a9f0ab18c91cde8580ea134770a4efe29485138e8fdf6f391873def91`, cert cee37ab0…db81 (hotel key). Sent to the owner for `adb install -r` on 112.

## Trial 3 — English, c3 installed (12/12/2026, CR-2026-906B515F, check-out 23:25)

- Not a test of c3: the TV log shows `accounts CAPABILITY_REVOKED` for job 10 from 22:56 (earlier lines rotated out) and for job 11 at 23:25 — the component was never started. Mytest and the hotel account untouched.
- Cause: a retry of the failed trial-2 job (CR-2026-2CE8E58B) aborted on the account pane with the same English preview, this time through the pane check (`ABORT G_SWITCH_PANE_DENYLIST` — contains DENYLIST → `gtvUiMismatch` → revoke on this firmware). That path also calls `Selectors.denied`, so c3 covers it.
- Re-enable path (by design, no shortcut): staff save the baseline again on a guest-free, locked TV (`setPrivacyBaseline` clears `account_ui_revoked`). Then re-add Mytest and repeat the English check-out.

## Trial 4 — English, c3, baseline re-saved 23:32 (CR-2026-EC816196, check-out 23:43)

- Component log: pack `horizon-…-en` chosen; labels resolved; «target is the active account → switch to the protected account first»; then `ABORT G_SWITCH_UNEXPECTED_SCREEN` (STILL_PRESENT, relock RESTORED, hotel account present). The 0x7f1404ce exemption did not clear it → a second whole-device phrase is on the post-switch screen.
- Leading hypothesis (to be confirmed by a read-only dump of the hotel pane in English): with two accounts the now-active hotel account's «Remove profile» preview is 0x7f14065c «Removing this account will require you to reset your device to default settings.» («reset» → denied). That is a description of removing the HOTEL account, which the component never presses.
- **Safety finding:** the Greek form of the same sentence, «…θα πρέπει να επαναφέρετε τη συσκευή…», is NOT caught by the Greek stem «επαναφορ» (επαναφέρ- ≠ επαναφορ-). The Greek deny list must add «επαναφέρ» (stricter). Also 0x7f14065b «Remove and reset device» / «Κατάργηση και επαναφορά συσκευής» is caught (reset / επαναφορ).
- **Confirmed by read-only dump `ui-08-hotel-pane-en` (owner, 12/12 ~23:55):** the only whole-device match on the hotel account's pane is «Rate movies & shows, **Swipe** left or right…» — the deny word «wipe» inside «Swipe». No «reset» preview on that pane.
- Fix (component versionCode 4): a deny word that starts with a Latin letter must start a word (`Selectors.containsWord`; mirrored in the generator). «Wipe the device», «Factory-reset», «Resetting…», «Remove and reset device» stay denied. Greek stem gap closed: «επαναφέρ»/«επαναφερ» added to DENY and DENY_LAUNCHER. JVM AccountSelectorsTest 95/95; node 47/47; tsc clean.
- Signed component c4 (versionCode 4, commit 2bf6a0b): sign run 49031276187, hand-off run 49031445025; `corali-accountcleanup-c4.apk` SHA-256 `1a2e4f88b18855d0cac9284d207411a88c01bda458d2a493b153fd2090b51916`, cert cee37ab0…db81.
- 12/12 23:55–00:05: the owner removed Mytest by hand (Settings), so the 23:59 run found 0 guest accounts and flagged «hotel account missing» against the 23:32 baseline (taken with Mytest present). The owner saved a new baseline at 00:00:18 (7 apps, 1 account = hotel acct#27b291d8, 2 profiles); the 00:05 run: accounts NONE, no issue. Read-only A8 at ~00:10: user 0 has only acct#27b291d8 (hotel). c4 installed (`accountcleanup installed: True`). Next: re-add Mytest, classify GUEST, supervised English check-out with c4.
- Lesson for staff guidance: save the baseline only with the guest account removed (the TV refuses an unlocked TV but cannot know an account is a guest's).
- 13/12 00:16: «Save baseline» was pressed again with Mytest on the TV (`baseline saved: … 2 accounts`), so job 13 (00:16:48) saw no guest account (`accounts NONE`). Mytest is now part of the baseline (and may be registered HOTEL). **Paused by the owner until tomorrow.** Resume: remove Mytest by hand → lock → Save baseline (must say 1 account) → re-add Mytest → classify #3806f6 GUEST → supervised English check-out with c4.
