# Corali TV: automatic model detection and per-model capabilities (design, for approval)

**Status: architecture APPROVED by the owner (29/11/2026), with the conditions below.** Nothing is implemented yet. Nothing is deployed or changed on any TV or production system.

### Approval conditions (binding)
1. Complete the PMS v206 / Corali TV 1.21 acceptance (TV 113 Part B) **before** integrating the model-profile system.
2. Implement in **PMS v207 / Corali TV 1.22**.
3. One Android app and one PMS interface for both models.
4. Read-only detection first. Then validate the real model and firmware values on both TVs.
5. Hotel-wide policies, room overrides, model capabilities, desired settings and verified applied settings are kept **separate** (§1.6).
5a. Pilot: staff-approved application. Final system: controlled automatic application of approved policies after verified enrollment, with drift detection and safe rollback (§1.6).
5b. Xiaomi Factory / Design Menu become SUPPORTED only after confirmation on the actual TV firmware. HORIZON Hotel Mode stays forbidden.
6. **Desired** settings are stored separately from **verified applied** settings (§1.6).
7. The v206 identity, enrollment, privacy cleanup and guest-page security are preserved.
8. Manufacturer-specific commands need VERIFIED identity **and** staff authorization.
9. Factory and Design Menu never change settings automatically.
10. Confirm the actual production PMS version before preparing migrations. *Confirmed 29/11/2026 on the live endpoints: PMS **v204** and Booking **v204**. Migrations must therefore be additive from v204 (v205 and v206 were never deployed). Re-check immediately before writing the v207 migrations, since migrations must be additive from that version.*
11. All existing regression tests re-run, plus the new acceptance flow F24.
12. No production deployment or TV configuration change without the owner's approval.

13. *(Owner, 30/11/2026, after PILOT PASS — PRODUCTION HOLD of v206)* **No new automation may delete data or change factory settings without proven safety and a manual override.** Every automatic step of the v207 cleanup (Bluetooth unpair, guest-app removal, profile removal) and every Factory / Design Menu action needs: a test that proves it touches only guest data / the guest's device, a dry-run or staff-approved mode first, a recorded result, and a staff control that can stop or undo it.

**Still excluded:** power outage, LPS / standby, Device Owner. **Goal:** every hotel TV is recognized and configured automatically; reception staff never pick a model by hand.

**Scope:** two models, one Android app, one PMS panel.
- **XIAOMI_ELA5956EU:** Xiaomi TV A Pro 43", MediaTek. Pilot room **113**.
- **HORIZON_43HQ8590UD:** HORIZON 43HQ8590U/D, Expressluck / Realtek. Pilot room **112**.

**Excluded, unchanged:** power outage, LPS / standby and Device Owner.

---

## 0. Versioning and sequencing (decision needed)

Any change to the Android app needs a new signed APK with a higher versionCode. The signed 1.21 (versionCode 22, SHA-256 `61488c41…054d`) cannot carry this work. Proposal:

| | Now | This work |
|---|---|---|
| PMS | v206 (pilot, not deployed; production runs v204) | **v207**, built on v206 |
| Corali TV | 1.21 / 22 (on TV 113) | **1.22 / 23**, signed by the same GitHub workflow and the same hotel key |

This keeps the v206 / 1.21 pilot evidence valid. The v206 Part B pilot can still run as planned. Or, if you prefer, Part B runs once on v207 / 1.22 and covers both, which saves a pilot round but restarts QA on a larger change.

Recommended order:
1. **Phase 1, read-only probe.** 1.22 collects and reports the device facts. The PMS stores and shows them. Nothing new is executed.
2. **Pilot the probe on 112 and 113.** This records the real Build values and the real factory-component resolution. Section 2 explains why the profiles cannot be finalised without them.
3. **Phase 2.** Profiles, capability gating, and the Xiaomi Factory / Design Menu actions, using the verified values.
4. **Phase 3.** Non-destructive pilot on 112 and 113. Then the v206 Part B checkout cycles, if they have not run yet.

---

## 1. Implementation design and exact files

### 1.1 Android (`android-tv/`)

| File | Change |
|---|---|
| `src/.../DeviceProbe.java` **(new)** | Read-only collection; details below |
| `src/.../ModelProfile.java` **(new)** | Device-side copy of the two profiles: exact component names and per-model safe methods. Used only to **refuse**, never to unlock something the server did not ask for. |
| `src/.../WakeService.java` | Sends the probe at the triggers below. New commands: `DEVICE_PROBE`, `OPEN_SERVICE_MENU` (value `factory` / `design`). `OPEN_FACTORY_MENU` from an older PMS keeps today's behaviour (Expressluck component only). |
| `src/.../MenuLock.java` | `openServiceMenu(menu)`: resolve the profile component, then launch, then verify the result. `hotel_enable` / `hotel_menu_key_lock` read with `Settings.Global.getString`, so a missing key reports *absent*. Today `getInt(...,0)` reads a missing key as 0, which on the Xiaomi says nothing. |
| `src/.../SelfAdbProbe.java` | **Allowlist (exact strings only):** `am start -n mediatek.factorymenu.ui/mediatek.tvsetting.factory.ui.factorymenu.FactoryMenuActivity`, the same for `.designmenu.DesignMenuActivity`, `getprop` (read), and `cmd package resolve-activity --components -n <exact allowlisted component>` (read). **Protected prefixes:** add `mediatek.`, because the MediaTek factory package has no `com.` and is **not protected today**. |
| `AndroidManifest.xml` | versionCode 23 / 1.22. `<queries>` adds `mediatek.factorymenu.ui`, `com.realtek.tv110factorytools` and `com.xiaomi.mitv.*` packages as found. On API 30+ an app cannot see a package it does not declare. |
| `src/.../SetupActivity.java` | One line: «Μοντέλο: XIAOMI_ELA5956EU · firmware …». |
| `tests/` | `DeviceProbeTest` (parsing, hashing, no identifiers); `ModelProfileTest` (exact-match rules). |

**What `DeviceProbe` collects**

*Build and platform:*
- `Build.MANUFACTURER`, `BRAND`, `MODEL`, `DEVICE`, `PRODUCT`, `HARDWARE`, `BOARD`;
- `SOC_MANUFACTURER` / `SOC_MODEL` (API 31+);
- `SDK_INT`, `FINGERPRINT`, `DISPLAY`, `VERSION.INCREMENTAL`, `SECURITY_PATCH`;
- `ro.product.vendor.model` through `getprop`.

*Packages and components:*
- **Vendor packages:** presence and version of an **allowlist** only: the Expressluck, Realtek, MediaTek and Xiaomi packages and Settings. It never sends the full app list.
- **Factory components:** for each allowlisted component, whether it exists, is enabled and is exported, and the permission it requires. This uses `PackageManager.getActivityInfo`. Activities the app cannot see are confirmed through Self-ADB `cmd package resolve-activity` (read).

*Device state:*
- Self-ADB state (PASS / NOT_ALLOWED / CLOSED / …);
- versionCode;
- today's `caps` (volume / mute / fixed);
- MenuLock raw state;
- Device Admin.

**Not collected:** serial number, MAC address, ANDROID_ID, IMEI, accounts, any guest data. The installation id stays the **only** device identity.

**When it is sent:**
- first start and enrollment (setup code);
- every start-up;
- when the app versionCode changes;
- when `FINGERPRINT` changes (stored as a hash in Prefs);
- when the binding changes;
- the `DEVICE_PROBE` command;
- once a day.

**Channel:** `POST /api/public/tv/<token>/device-report` with the v206 identity headers (`X-Corali-Install`, `X-Corali-Device-Key`). Size limit 16 KB.

### 1.2 PMS (server)

| File | Change |
|---|---|
| `scripts/tv-model-core.mjs` + `.d.mts` **(new, pure)** | `PROFILES`, `GENERIC`, `detectProfile(report)`, `firmwareStatus(profile, report)`, `capabilityMatrix(profile, report, evidence)`, `commandAllowed(profile, matrix, command, value)`, `recheckNeeded(prev, next)` |
| `scripts/tv-command-core.mjs` | `OPEN_SERVICE_MENU`, `DEVICE_PROBE`; `ALL_COMMANDS`; `reportStatus` for the service-menu read-back |
| `lib/tv-model.ts` **(new)** | Stores reports, keeps the evidence history and queues the recheck |
| `lib/tv-commands.ts` | `queueCommand` refuses with `UNSUPPORTED_ON_MODEL` when `commandAllowed` is false. Since v206 it also needs identity VERIFIED for vendor commands. |
| `app/api/public/tv/[token]/device-report/route.ts` **(new)** | Device-authenticated (`tvIdentity`). MISMATCH / revoked: nothing stored, 409. |
| `app/api/pms/tv/sound/route.ts` | `service_menu` action (`factory` / `design`) and `probe` action. Needs permission `tv.maintenance`, room not occupied, and `audited`. |
| `lib/security/permissions.ts` | New permission `tv.maintenance`: owner by default, grantable to a named technician user. |
| `server/postgres-schema.sql` | Additive (below) |
| `scripts/reliability-core.mjs` | Warnings: `tv-model-unknown`, `tv-firmware-changed`, `tv-capability-lost` (grouped, like the v206 identity warnings) |
| `app/pms/tv/sound-manager.tsx`, `privacy-manager.tsx` | «Συσκευή» panel (section 1.4) |
| `lib/pms-i18n.ts` | EL / EN labels |
| `scripts/package-cpanel.sh`, `scripts/verify-package.sh` | New modules added to the package lists |
| `scripts/release-qa.mjs` | Flow F24 (section 4) |

**Schema (additive only):**
- `tv_installations` gets: `device_profile TEXT`, `device_report_json TEXT`, `firmware_hash TEXT`, `device_report_at BIGINT`. Stored **per installation**, so a TV moved to another room carries its report and a new installation starts empty.
- New table `tv_capability_evidence`:

  | Column | Content |
  |---|---|
  | `owner_id`, `room_id`, `install_id` | where |
  | `capability` | which capability |
  | `status` | SUPPORTED / NOT_SUPPORTED / UNVERIFIED / ERROR |
  | `source` | `probe` / `command` / `technician` |
  | `firmware_hash`, `app_version` | what it was verified on |
  | `detail`, `at` | what happened and when |

  Append-only; the current state is the latest row per (installation, capability, firmware_hash).
- Policy and applied-settings tables: §1.6.

### 1.3 Profiles (`tv-model-core.mjs`)

```text
profile = {
  id, match: { manufacturer, model:[exact], device?:[exact] },   // ALL must match; brand alone never matches
  firmware: { verified:[fingerprint hashes], policy:"unverified-until-checked" },
  commands: { <COMMAND>: { method, verify, minApp } },          // only these may be queued
  serviceMenus: { factory?: component, design?: component },
  notSupported: [ ... ],                                         // refused with a reason
  forbidden: [ "HOTEL_MODE_ON", ... ]                            // never offered, never sent
}
```

**Matching rules:**
- Exact `MANUFACTURER` plus exact `MODEL` (plus `DEVICE` where the pilot shows `MODEL` is ambiguous).
- A brand string alone **never** selects a profile.
- No match → **GENERIC**, which keeps the generic Android functions today's PMS already offers (heartbeat, welcome page, STREAM_MUSIC volume, Self-ADB lock, v206 identity and cleanup protocol) and **no** vendor component. It raises the warning `tv-model-unknown`.
- **Firmware:** a fingerprint not in `verified` keeps the profile, but every **vendor-specific** capability becomes UNVERIFIED until a technician confirms it once on that firmware (section 1.5). Generic capabilities are not affected.

### 1.4 PMS panel: one «Συσκευή» block per room, the same for both models

**Header line:**
`Xiaomi TV A Pro 43 (XIAOMI_ELA5956EU) · firmware <DISPLAY> (verified / new) · app 1.22 · Εγκατάσταση b617ab6a… · VERIFIED · σύνδεση 3`

**Capability chips**, one per capability in section 2: green SUPPORTED, grey NOT_SUPPORTED, amber UNVERIFIED, red ERROR. Each opens its evidence (source, firmware, date).

**Also shown:**
- **Applied policy:** «Πολιτική ξενοδοχείου (Xiaomi) rev 4 + εξαίρεση δωματίου: μέγιστο 30%».
- **Last commands** with their *verified* result, as today.
- **Technician actions**, shown only when the matrix says SUPPORTED and the user has `tv.maintenance`: «Factory Menu», «Design Menu», «Έλεγχος δυνατοτήτων» (DEVICE_PROBE).
- **Checkout privacy status:** the v206 identity / verdict line, unchanged.

### 1.5 Commands report the real outcome

| Command | Outcome rule |
|---|---|
| `OPEN_SERVICE_MENU` | EXECUTED only if, about 3 s later, the resumed activity (read-only `dumpsys activity activities`, already allowlisted) **is the requested component**. Launch refused → FAILED with the reason. Welcome page not in front → UNVERIFIED. |
| `DEVICE_PROBE` | EXECUTED when a fresh report arrives with this command's id |
| Volume / mute | Unchanged (read-back of STREAM_MUSIC, verified audibly on 113 on 29/11) |
| Lock / Unlock | Unchanged (`menuLockVerdict`). On XIAOMI, `hotel_*` keys absent → *n/a*, not 0. |

**Technician confirmation:** after opening a service menu, the PMS asks «Άνοιξε σωστά;» (ναι / όχι). The answer is stored as `source=technician` evidence for that firmware. This is how a new firmware is marked verified again. It is never automatic.

**Recheck:** after an app update, a firmware change or a reassignment (binding change), the PMS:
- queues `DEVICE_PROBE`;
- marks vendor capabilities UNVERIFIED for the new (installation, firmware);
- shows a warning.

**It never changes a room setting by itself.** Policies are re-sent as they are. If a capability is lost (for example Self-ADB), the related button is disabled with the reason.

### 1.6 Policy layers and desired vs applied settings (approval conditions 5–6)

Four separate things, each in its own place.

**1. Hotel-wide policy:** `tv_hotel_policy (owner_id, policy_json, rev)`. What the hotel wants on every TV: default and maximum volume, Settings locked, welcome page.

**2. Model capabilities:** `PROFILES` in code, plus `tv_capability_evidence`. What each model *can* do, and how. This holds no settings.

**3. Room override:** `tv_room_overrides (owner_id, room_id, policy_json, rev)`. Only the keys a room changes, for example a maximum of 30% in room 113. The existing room sound policy becomes this row; migration copies it unchanged.

**4. Desired vs applied:**
- **Desired** is computed, never typed by reception: `desired = hotel ⊕ room override`, then filtered by the capability matrix. A setting the model cannot do is shown as «δεν υποστηρίζεται σε αυτό το μοντέλο», not sent.
- **Applied** is stored in `tv_applied_settings (owner_id, room_id, install_id, key, value, verified_at, source_command_id, firmware_hash)`. It is written **only** from a TV read-back: volume and cap from the sound report, lock state from `menuLockVerdict`. It is never written from what was sent.
- **Drift:** `desired ≠ applied` shows «σε αναμονή» while a command is in flight. After that it shows «απόκλιση» and raises a warning. A change to desired settings is applied only when staff press «Εφαρμογή», never by itself, so existing rooms are never changed silently.

**Pilot vs final system (owner clarification, 29/11):**
- **During the pilot:** every policy application is staff-approved («Εφαρμογή»).
- **Final system:** a policy version that staff have **approved once** is applied **automatically** to a TV, but only after **verified enrollment** (identity VERIFIED, current binding, profile detected, firmware verified for the affected capabilities). This covers a new TV, a reassigned TV, an updated app or a changed firmware. It works like this:
  - **Gate:** only keys the capability matrix marks SUPPORTED; never factory or vendor settings; never while a command for the same key is in flight.
  - **Drift detection:** applied ≠ desired for longer than a grace period → one automatic re-apply. If that fails, a warning and no retry loop.
  - **Safe rollback:** each application records the previous verified applied values. If the read-back fails, or the TV leaves VERIFIED, it reverts to those values and raises an alert. Staff can roll a room or a model back to the previous approved policy version with one action. Every automatic step is audited.

Reception never chooses a model. The profile comes from the device report, and the desired settings follow from it automatically.

---

## 2. Capability matrix (verified evidence only)

Each cell is the status the PMS would show **today**, from recorded evidence. Sources: the pilot and research docs in `docs/` and `docs/TV-113-PILOT-v206.md`.

**Important gap:** neither TV has recorded Build values (manufacturer / model / fingerprint). The repo never mentions `mediatek.factorymenu.ui` or `com.realtek.tv110factorytools`. Both profiles' `match` and the MediaTek components therefore start **UNVERIFIED**. Phase 1 exists to fill these in.

| Capability | HORIZON 43HQ8590U/D (112) | Xiaomi ELA5956EU (113) |
|---|---|---|
| Online / offline | **SUPPORTED** (20 s check, v158). Goes offline minutes after screen-off (firmware suspend). | **SUPPORTED** (29/11, 1.21) |
| Welcome after power-on with remote | SUPPORTED | **SUPPORTED** (29/11) |
| Start after power cut | NOT_SUPPORTED (firmware keeps standby; out of scope) | NOT_SUPPORTED (same; out of scope) |
| Screen OFF | SUPPORTED: lockNow (Device Admin) = device sleep (v158) | UNVERIFIED (never tested) |
| Screen ON | NOT_SUPPORTED once suspended (v158). Remote, Cast and CEC only. | UNVERIFIED |
| Volume / mute | **SUPPORTED** (v159 / v160) | **SUPPORTED** (29/11, heard on the TV) |
| Max volume (software) | **SUPPORTED** (clamp, v160) | **SUPPORTED** (max 30% enforced, 29/11) |
| Settings Lock / Unlock | **SUPPORTED**: Self-ADB `pm disable-user` Settings + Play Store (PASS 19/11, 1.18) | **SUPPORTED**: unlock 28/11, lock 29/11 13:09 (1.21) |
| Factory Menu | UNVERIFIED: component `com.expressluck.tvfactory/.FactoryMenuActivity` exported, no permission (v163). No recorded PMS-button result. | UNVERIFIED: the PMS button opens the Expressluck component → FAILED `FACTORY_MENU_NOT_AVAILABLE` (29/11). The MediaTek component you tested by `am start` is not yet recorded or resolved by the app. |
| Design Menu | NOT_SUPPORTED (no known component) | UNVERIFIED: `mediatek.factorymenu.ui/…designmenu.DesignMenuActivity` |
| Factory Hotel Mode | **FORBIDDEN**: with Hotel Mode On, every boot uninstalls all third-party apps, **including Corali TV** (decompile, v168). Read-only `hotel_*` values only. | NOT_SUPPORTED (no Hotel Mode known) |
| `com.realtek.tv110factorytools` | UNVERIFIED (investigate read-only: package, activities, permissions) | n/a |
| Network diagnostics | UNVERIFIED (implemented, no recorded run) | UNVERIFIED (never run) |
| App self-update (PMS) | UNVERIFIED (1.20 AppUpdater, Self-ADB `pm install -r`; never confirmed) | UNVERIFIED |
| Self-ADB | **SUPPORTED** (also after a power cut, v162) | **SUPPORTED** (set-up screen, lock) |
| Enrollment / room binding (v206) | UNVERIFIED (TV still on 1.20 → LEGACY) | UNVERIFIED (1.21 installed; needs PMS v206, Part B) |
| Guest-page security (v206) | UNVERIFIED (Part B) | UNVERIFIED (Part B) |
| Automatic checkout cleanup | Partial: **YouTube only** PASS 19/11 (1.15). Since v206 the TV is LEGACY → STAFF_CHECK. | UNVERIFIED (never tried; Part B) |
| Manual STAFF_CHECK | SUPPORTED (staff «Ελέγχθηκε») | SUPPORTED (same PMS function) |
| Hotel account protection | SUPPORTED by design (an app cannot remove another app's account; protected list); account count verified in cleanup runs | UNVERIFIED on 113 (Part B). Owner report concerns other TVs. |

---

## 3. Security and backward compatibility

### Security
1. **Device reports are untrusted input.** They can only *restrict* what the PMS offers. A report claiming a model never unlocks a destructive step:
   - cleanup still needs the v206 claim → authorize → report protocol, VERIFIED identity and the current binding;
   - vendor commands need **all of**: profile match, firmware verified (or technician-confirmed), component present on the device, identity VERIFIED, `tv.maintenance`, room not occupied, and an audit entry.
2. **Factory and Design menus can change settings that can break the TV.** On HORIZON, Hotel Mode would uninstall Corali TV.
   - The PMS only **opens** the menu. A person on site makes any change. No setting is ever written automatically.
   - Opening is refused while the room is occupied, like Unlock in v206, so a guest never sees it.
   - The PMS shows a warning: «Μην ενεργοποιήσετε Hotel Mode».
3. **Self-ADB allowlist grows by exact strings only.** There are no patterns for `am start`, so no arbitrary component can be launched.
4. **No new identifiers.** The installation id stays the only device identity; no serial, MAC or ANDROID_ID. The fingerprint is a model / firmware string, not per-device, and is stored hashed for change detection plus as text for display.
5. **No new exposure.** Room tokens, device keys and setup codes never appear in reports, the UI or logs. The device-report endpoint has the v206 failed-only rate limit.
6. **Protected packages gain `mediatek.`.** It is currently missing.

### Backward compatibility

| Combination | Behaviour |
|---|---|
| PMS v207 + app 1.20 / 1.21 (no probe) | Profile **LEGACY**: today's capability labels and commands exactly as now. No new command is offered. Example: HORIZON 112 on 1.20 keeps its Factory Menu button and lock. |
| PMS v204 / v205 / v206 + app 1.22 | `device-report` returns 404 and is ignored. The app keeps 1.21 behaviour. `OPEN_FACTORY_MENU` keeps the Expressluck-only path. Never a MediaTek launch from an old PMS. |
| v206 identity / device session / evidence v2 / STAFF_CHECK | Unchanged; covered by the existing tests |
| Existing room sound / lock settings | Untouched. Model policies apply only when staff press «Εφαρμογή». |

---

## 4. Regression-test plan

**Automated (PGlite + node --test), new file `tests/tv-model.test.ts`:**
1. Xiaomi report → `XIAOMI_ELA5956EU`. HORIZON report → `HORIZON_43HQ8590UD`.
2. Brand-only, wrong model or unknown manufacturer → GENERIC. No vendor command is offered or accepted.
3. Fingerprint change → vendor capabilities UNVERIFIED, recheck queued, warning raised, room settings unchanged (row diff before / after).
4. Package removed, or component not exported → that capability NOT_SUPPORTED with its reason; the button is disabled.
5. Unsupported command (Design Menu on HORIZON, Hotel Mode anywhere) → `UNSUPPORTED_ON_MODEL`, nothing queued.
6. Device report from the wrong room, a revoked, superseded or released installation, or a bad device key → 409, nothing stored.
7. Service menu: refused while occupied, without `tv.maintenance`, or with identity not VERIFIED; audited when allowed.
8. Read-back: a different resumed activity → FAILED / UNVERIFIED, never EXECUTED.
9. Report hygiene: no full package list, no identifiers, 16 KB limit.
10. LEGACY (versionCode < 23) → today's command set, byte-for-byte the same as v206 (snapshot test).
11. Protected packages: `mediatek.factorymenu.ui` protected; still the same byte-identical copy in `tools/tv-privacy-gateway/shared/privacy-core.mjs`.

**Existing suites must stay green:** all v205 / v206 suites (≈ 580 tests), including `tv-identity`, `tv-device-auth`, `tv-privacy-phase0`, `package-imports`, `on-conflict` and `release-version`.

**Release QA:** `release-qa.mjs` gains F24, «device report → profile → capability matrix → refused unsupported command → allowed command read-back», over real HTTP and PostgreSQL. All 24 flows must PASS.

**Android:** `ParseTest`, `LinkHistoryTest`, the new `DeviceProbeTest` and `ModelProfileTest`, plus the CI build check.

**Pilot (non-destructive, test PMS only, 112 and 113 separately):**
- Phase 1 probe: record the Build values and component resolution. Confirm nothing changed on the TV: lock state, sound policy, account count on the set-up screen.
- Phase 3, per TV: open Factory Menu, then Design Menu (Xiaomi), and close them **without changing anything**. Confirm the PMS shows EXECUTED only when the menu really opened. Unsupported buttons are absent. Lock, volume, welcome and message still work.
- Production TVs and the production PMS are not touched.

---

## 5. Remaining limitations

1. **The profiles cannot be finalised yet.** No Build values are recorded for either TV, and the MediaTek and `tv110factorytools` components are unverified in this project. Phase 1 has to run first.
2. **The MediaTek activities may not be launchable by the app.** If they are not exported, or need a signature permission, the app cannot start them directly. Self-ADB `am start` (shell) works only if the shell user is allowed to start them. Your earlier `am start` test suggests it is, but the project has no record of it. If neither works, the capability is NOT_SUPPORTED and the menu stays a remote-control procedure.
3. **HORIZON keeps its firmware limits:** offline in standby, no remote Screen ON, no start after a power cut. Hotel Mode stays forbidden. These need the vendor firmware (`docs/HORIZON-FIRMWARE-REQUEST.md`).
4. **Screen ON / OFF on the Xiaomi is untested.** It stays UNVERIFIED until the pilot.
5. **Cleanup, enrollment and guest-page security on both models depend on v206 Part B**, which has not run.
6. **HORIZON 112 runs 1.20.** It gets the probe only after it is upgraded to 1.22, the same way TV 113 was upgraded, with your approval. Until then it is LEGACY.
7. **The software max volume is best-effort.** The remote can briefly exceed it until the app clamps it back.
8. **A new firmware version always needs one technician confirmation** before vendor buttons return. That is deliberate.

---

## 6. Requirements raised during the v206 pilot (for v207 / 1.22, not implemented)

1. **Temporary maintenance unlock while a guest is in the room.**
   - Today `ROOM_OCCUPIED` refuses any unlock, so staff cannot help with Bluetooth headphones, language or picture settings until check-out.
   - Proposal: owner/admin only; a mandatory reason; automatic re-lock after 10–15 minutes, verified by read-back; audited.
   - The checkout evidence still catches anything the guest added.
   - *Owner's decision pending.*
2. **Local emergency unlock on the TV.**
   - A TV that is offline and locked cannot be reached by any PMS command, so Settings, including Wi-Fi, are unreachable. The only fallbacks are an Ethernet cable or a computer with adb.
   - Proposal: a button on the Corali TV set-up screen, protected by a staff code that the PMS issues in advance (one-time, per room). It enables Settings for a limited time, logs the action and reports it when the TV is back online.
3. **Pinned production link.**
   - `LinkHistory` keeps one previous link. Two test switches in a row lose the one-press restore to production; it happened on 29/11, and the fallback was a production 6-digit code.
   - Proposal: keep the first non-test link pinned as «αρχικός σύνδεσμος», separately from the one-step history.

### 6.1 Owner requirement (30/11/2026): no staff check of TVs after check-out

> «Δεν θέλω ένας υπάλληλος να ελέγχει τις τηλεοράσεις μετά το checkout· όλα πρέπει να γίνονται από το PMS.»

Target for v207 / 1.22: every guest item is removed **automatically**, each step verified by read-back and audited. Hotel items in the baseline are never touched (the remote, the hotel account, the hotel apps).

| Guest item | v206 (today) | v207 target | How (to verify on each model first) |
|---|---|---|---|
| Streaming sign-ins (YouTube, Netflix, …) | automatic (PASS on 113, 30/11) | unchanged | `pm clear` |
| Apps the guest installed | data cleared; uninstall needs approval | **automatic uninstall** of non-baseline apps | `pm uninstall --user 0` through Self-ADB, then re-list |
| Bluetooth pairings | counted → staff | **automatic unpair** of non-baseline devices | code run with the shell identity through Self-ADB (BLUETOOTH_PRIVILEGED), then re-read the bonded list. Unverified on Xiaomi / HORIZON firmware |
| Extra Android profiles | counted → staff | **automatic removal** of non-baseline users (never user 0) | `pm remove-user` through Self-ADB (the v162 path, disabled in v206) |
| Google account added to the TV itself | counted → staff | **prevented**: Settings stay locked, so a guest cannot add one. If one still appears (e.g. added during a maintenance unlock) → automatic removal only with Device Owner; otherwise a PMS alert | Device Owner is excluded from this phase and needs the owner's separate decision |
| Settings lock | manual Lock; maintenance re-lock after 15 min | plus **automatic lock at check-in and at check-out** | MENU_LOCK queued by the PMS |

Where a step cannot be proven automatically, the PMS still never shows READY. It then raises an alert instead of relying on a routine staff check.

