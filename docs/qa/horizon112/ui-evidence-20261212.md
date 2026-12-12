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
