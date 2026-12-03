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
