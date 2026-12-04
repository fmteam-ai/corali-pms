# Xiaomi 113: read-only UI evidence (2026-12-03), redacted summary

Source: `android-tv/test/xiaomi113-account-readonly.ps1 -WithUiDump`, run from the technician's PC. Nothing was pressed by the script.
Firmware: `Xiaomi/river/river:14/UKN1.240806.017/V816.0.26.6.4.7.URTMIXM:user/release-keys`, sdk 34, el-GR.
Emails and names are hashed (`acct#…`, `name#…`) in the dumps. The dumps themselves are not committed.

| Screen | Window | Finding |
|---|---|---|
| ui-01 | `launcherx/.home.HomeActivity` | Home screen, not Settings. **P5 remains open** and needs a new dump of the Settings home screen. |
| ui-02 | `com.android.tv.settings/.MainSettings` (two-panel) | 1 account row. Title = display name, `summary` = e-mail. Only the Settings package is on screen. |
| ui-03 | `com.android.tv.settings/.MainSettings` | `decor_title` / `decor_subtitle` = name / e-mail. The remove row is `android:id/title` **«Κατάργηση προφίλ»**, inside a clickable `LinearLayout`. |

## The remove row on this firmware
- The label is **«Κατάργηση προφίλ»**, not «Κατάργηση λογαριασμού». It comes from launcherx (string `0x7f140181`, en "Remove profile"), which supplies this pane to Settings.
- When the row is focused, Settings shows an inline preview:
  - `info_title` «Να καταργηθεί ο λογαριασμός;» (launcherx `0x7f140194`, "Remove account?").
  - `info_summary` «Με την κατάργηση αυτού του λογαριασμού θα διαγραφούν όλα τα σχετικά δεδομένα από τη συσκευή σας, …» (launcherx `0x7f1404ce`).
- The read-only script printed «!!! Whole-device wording». Its own word list is wider than the TV component's and includes the stem «διαγραφ», which matched «διαγραφούν» in the preview above.
  - That preview describes removing one account's data, not a reset.
  - The TV component's deny lists (`Selectors.DENY` / `DENY_LAUNCHER`) do not match it.
  - The script's warning is kept as is, because a stricter warning on the technician's side is the safer choice.
- The same firmware also has «Κατάργηση προφίλ εργασίας» (work profile). The generator matches only the exact label, so that row is never taken as the account's remove row.

## Generator result (v2, `selector-pack-proposal-20261203-v2.txt`)
**INCOMPLETE.** P1–P4, P6, P7 and P9 PASS. P5 is MISSING (no Settings-home dump). P8 is REVIEW.
- P7 now requires the observed remove word to be a firmware string in the TV's language.
- P8 has two launcher candidates: «Κατάργηση προφίλ» and «Κατάργηση». A person confirms one during the pilot with a disposable account. This tool never picks a destructive button.

## Pilot checks added by this evidence
- After removing the disposable account: the Android user list (0, 10) must be unchanged, and the hotel account must still be in user 0.
- On Google TV a «profile» can mean an Android user, so this is checked, not assumed.
- The confirmation must be the plain «Να καταργηθεί ο λογαριασμός;» dialog of a second account.
  - The main/only account's dialog (reset / offline / Basic Mode) is never pressed. The component returns BLOCKED_LAST_ACCOUNT.

## Pilot step 1 (disposable account added by the owner, 2026-12-03, read-only collection `pilot1`)
- Part A: users are still `0,10` and the current user is 0. User 0 has 2 `com.google` accounts (the hotel account + the disposable one). User 10 has 0.
  - On this firmware, Google TV's «Προσθήκη λογαριασμού» in the account chooser adds an account to user 0. It does **not** create a new Android user.
- ui-01 (now really the Settings home): the focused entry's label is repeated as the right pane's header (`decor_title`).
  - The TV component's `findUnique` would have stopped with ACCOUNTS_ENTRY_NOT_UNIQUE. That is fail-closed, but it would block every run.
  - Fix: pane headers (`decor_title`) are never counted as targets, and the generator's P5 does the same. Two real rows still count as ambiguous.
- ui-02 (list with 2 accounts): the script's «!!!» again came from the inline preview «…θα διαγραφούν…» of the focused account's pane.
  - The script now prints the matched text.
  - Redaction gap found: the row title (display name) and «… λογαριασμού <name>» stayed readable.
  - Fixed: display names are collected from the original dump (row content-desc parts, texts inside an e-mail row, texts next to an e-mail text) and replaced everywhere. E-mails are hashed first.
- Generator v3 result: **INCOMPLETE**. P1–P7 and P9 PASS. Only P8, the confirmation button of the live dialog, is still open.

## Pilot step 2: the live dialog (disposable account, `pilot2`–`pilot4`). Nothing was confirmed.
- **The active account** (the disposable one was the active Google TV account right after it was added):
  - Pressing its «Κατάργηση προφίλ» opened no dialog. The TV went back to the Home screen.
  - Read-only check afterwards: still 2 accounts in user 0, users 0 and 10 unchanged.
  - The component handles this fail-closed: Home has no dialog showing the target, so it returns ABORT L_CONFIRM_IDENTITY_NOT_SHOWN and nothing is pressed.
  - **Gap:** a guest's account is usually the active one at checkout. Before removing it, the component must first switch to the hotel account. The hotel account's pane offers «Εναλλαγή λογαριασμού». This step is not implemented yet and needs its own evidence and pilot.
- **A non-active second account** (the owner first switched to the hotel account in the chooser):
  - «Κατάργηση προφίλ» opens `launcherx/.accounts.sliceprovider.removal.AccountRemovalActivity`.
  - The dialog shows the account's name and e-mail, the title «Να καταργηθεί ο λογαριασμός;», and the message «Αυτή η ενέργεια θα καταργήσει τον λογαριασμό σας και δεν θα είστε πλέον συνδεδεμένοι στις υπηρεσίες Google σε αυτήν τη συσκευή.»
  - It has two buttons, **«Κατάργηση»** (focused by default) and «Ακύρωση». Their resource ids are obfuscated, so the button is matched by exact text only.
  - No whole-device wording appears. BACK closed the dialog.
- Generator v4 result: **READY_FOR_CODE_REVIEW**. P1–P9 all PASS. Pack: gRemove = «Κατάργηση προφίλ», lOk = «Κατάργηση».
  - This is a proposal only. It is not added to `Selectors.java`.
  - Still needed: code review, the «switch to the hotel account first» step, JVM and emulator tests, then a separately approved pilot that installs the test component on the 113 and removes **only** the disposable account.

## Active-account guard (2026-12-04)
- `Selectors.Pack.gSwitch`: the «Switch account» row label (launcherx `0x7f1406ed`, «Εναλλαγή λογαριασμού»). On this firmware the row appears only in a **non-active** account's pane.
- If a pack has `gSwitch` and the target's pane does not show that row, `AccountUiCleanup.gdrive` stops **before** pressing remove with `ABORT G_TARGET_IS_ACTIVE_ACCOUNT`.
  - Nothing is pressed.
  - This is not a UI mismatch, so the capability stays. The run is reported as FAILED and staff get the notice.
- The generator pins `gSwitch` from a non-active account's pane. Evidence v5 uses the pilot1 `ui-02` dump (the hotel account's pane while the disposable account was active) as `ui-04`.
  - If ui-03/04 are taken only on the active account, P7 is REVIEW and no pack line is produced.
- Generator v5 result: **READY_FOR_CODE_REVIEW**. The 12-argument pack line is in `selector-pack-proposal-20261204-v5.txt`.

## Independent review (2026-12-04) and the shipped pack
The reviewer found no blocking defect on any of the 6 points. Hardening applied:
1. **Positive dialog pins.** `Pack.lTitle` = «Να καταργηθεί ο λογαριασμός;» and `Pack.lActivity` = `.accounts.sliceprovider.removal.AccountRemovalActivity`.
   - Exactly one title node is required, and the resumed activity must match.
   - After the PMS round trip, the target's identity, the absence of any other account and the pins are all re-checked before the click.
2. **The guard is mandatory on real devices.** `devicePinsComplete()`: a Google TV pack for a non-emulator firmware must carry the switch row, the title and the activity. The JVM test fails otherwise.
   - The generator's P7 now also requires `ui-05-active-account-detail.xml`, i.e. the active account's pane without the switch row. This is the guard's premise. The evidence is the pilot2 `ui-03` dump.
3. **Strict pane.** `paneStrict` returns the account's own pane (`main_frame`) or null, and null means `ABORT G_DETAIL_PANE_NOT_SHOWN`. It never falls back to the whole window.
- Generator v6 result: **READY_FOR_CODE_REVIEW**.
  - The line is shipped **verbatim** in `Selectors.PACKS`, enforced by test X5.
  - It is selected only for this exact build in Greek with Google TV screens (AccountSelectorsTest).
  - It is inert unless the PMS account switch is ON for the room.
- Not changed (documented): the read-only script redacts names per screen. A display name on a screen without an e-mail, for example the Home profile chip, is not hashed. The manual check before sending stays.
