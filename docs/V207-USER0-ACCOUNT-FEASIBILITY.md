# Corali TV 1.28: Google accounts inside Android user 0, read-only feasibility

**Status:** read-only technical assessment. No installation, test or change on Xiaomi 113, HORIZON 112, production or the hotel network.
**Constraints kept:** no Device Owner / Profile Owner, no root, no factory reset, no clearing of Google Play Services data, no undocumented or destructive commands.

## 1. The problem

On Xiaomi 113 a guest can sign a personal Google account directly into **Android user 0** (the TV's main user).
1.28 removes a guest's Google TV *profile* (a separate Android user). That does **not** touch an account added inside user 0.
So the main check-out privacy requirement (the guest's Google account is gone) is **not met** by 1.28.

## 2. Removal: supported mechanisms, one by one

| # | Mechanism | Supported without DO/root/reset? | Account-specific? | Verdict |
|---|---|---|---|---|
| R1 | `AccountManager.removeAccount` / `removeAccountExplicitly` from the Corali app | **No.** Since Android 6 only the authenticator's owner (for `com.google` that is Google Play Services, signed by Google) may remove its accounts. | — | Not usable |
| R2 | `adb shell` / self-ADB account command | **No documented command.** `dumpsys account` is read-only. Nothing public removes one account from the shell. | — | Excluded (undocumented) |
| R3 | Clearing Google Play Services / Google account data (`pm clear`) | Removes **all** Google accounts, the hotel's included; destructive | No | **Forbidden** |
| R4 | `DevicePolicyManager` / `UserManager` restrictions (`DISALLOW_MODIFY_ACCOUNTS`, `setAccountManagementDisabled`) | Only for Device Owner / Profile Owner | — | **Forbidden** (DO/PO) |
| R5 | Factory reset / Google TV «Remove and reset device» | — | No | **Forbidden** |
| R6 | **Google TV's own Settings «Remove account» flow, driven by UI automation** (a shell-started instrumentation, `UiAutomation`; no root, no DO) | Yes (on the emulator) | **Yes**: chosen by exact e-mail, protected accounts by hash | **Research only.** Emulator-verified on Google TV API 34 (see `V207-ACCOUNT-UI-CLEANUP-REPORT.md`, run 47142100360, H4). **Never** run on Xiaomi 113. Not a production solution. |
| R7 | The guest signs the TV out from their own Google account (myaccount.google.com → Security → Your devices → Sign out) | Yes: Google's supported, account-specific route | Yes | Supported, but **manual by the guest**: not automatic; whether the account then disappears from the TV's list is **not verified** |

### R6 in more detail (why it is not a production answer yet)

- **Emulator results:**
  - With the hotel's Google account kept as the TV's main account, the guest's second account was removed through Google's own «Remove account? → Remove».
  - There was no reset and no offline mode. The hotel account was kept, the apps were unchanged and Settings were re-locked.
- **Not proven on Xiaomi 113:**
  - Xiaomi's firmware may use different screens, Greek labels or its own launcher.
  - It is not known whether the guest's account is a *second* account there.
  - If the guest's account is the **only** Google account, Google TV asks for **reset or offline mode**. Both are unacceptable, so the automation aborts by design.
- The labels are not among Settings' string resources. They must be pinned per firmware and language, and any change makes the automation abort.
- **Bottom line:** it is a *verified-in-emulator research mechanism*. Under this directive it may **not** be proposed as a production solution.

## 3. Prevention: stopping a guest from adding an account to user 0

| # | Mechanism | Supported? | Verdict |
|---|---|---|---|
| P1 | Settings lock (1.18–1.26: `pm disable-user` Settings for every user, LockWatch) | Yes, in place | Closes the **Settings** route only. The Google TV launcher (profile/account switcher, «Sign in» prompts) and Play Store sign-in remain. This is the reason the guest can still add an account. |
| P2 | Disabling the launcher or Google apps (`pm disable-user` of launcher/GMS/Play Store) | Technically possible | **Rejected**: breaks Google TV itself (home screen, apps, casting, updates). Not documented as safe. |
| P3 | Disabling single components of Google's apps | Not a documented, supported shell operation for other apps on user builds | Excluded (unverified) |
| P4 | `DISALLOW_MODIFY_ACCOUNTS` / account-type blocking | DO/PO only | **Forbidden** |
| P5 | Xiaomi hospitality / commercial mode | No such mode is documented for this consumer model (Factory/Design menus: «no parameter changes without documentation») | Not available |
| P6 | **Operational prevention:** the hotel's Google account is always present and is the main account, the welcome screen says «use Cast, do not sign in», and staff check at check-out | Supported | Recommended |

## 4. Conclusion

- **No supported, verified, safe mechanism exists on Xiaomi 113**, within the constraints, that removes **only** the guest's Google account from user 0 automatically, or prevents its addition.
- **`ACCOUNT_REMOVAL_UNSUPPORTED` stays.** A Google account not in the baseline keeps the room at **staff verification required**. The room is never marked VERIFIED_CLEAN.
- **Mandatory staff verification at check-out stays.** Staff use Settings → Accounts, unlocked by staff, and remove the guest's account by hand. For the guest, R7 is offered as a courtesy.
- **R6 (UI automation)** stays a research item. It could only become a candidate after:
  1. a separately approved, **read-only** exploration on one TV, with no account removed;
  2. pinning of that firmware's screens and labels;
  3. a separately approved pilot with disposable accounts only.

  Until then it is not offered as a solution.

## 5. Not done

No device was touched. No account, profile, package or setting was changed anywhere except throw-away CI emulators.
