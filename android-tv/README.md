# Corali TV — Android TV / Google TV app

Shows a room's Corali TV welcome screen (`/tv/<token>` on the booking site) full screen and opens it by itself when the
TV starts or wakes from standby.

- **Install:** on the TV, Downloader app → `booking.hotelcorali.gr/tvapp` (served from `public/downloads/corali-tv.apk`).
- **Connect to a room:** PMS → Corali TV → "App code" (6 digits, one use, 30 minutes) → type it on the TV.
  The app calls `POST /api/public/tv/setup` and keeps the returned screen link.
- **Auto-start:** Android 10+ needs "Display over other apps" for the app (button on the set-up screen). Without it,
  Projectivy Launcher can launch Corali TV at start-up.
- **Set-up screen again:** hold Back for 3 seconds. A short Back goes to the TV's home screen. Since 1.30 (versionCode 31,
  security review 14/12/2026 + independent review) a TV that already has a room opens it only (a) for 10′ after PMS →
  Corali TV → room card → «Άνοιγμα ρύθμισης TV (10′)» (owner only, password + 2FA, reason; command `SETUP_WINDOW`,
  max 15′; kept on the monotonic clock of the boot it was opened in — setting the date back never reopens it, a reboot
  ends it, a passed window is cleared), or (b) in the offline recovery: the running app saw, in this boot, ≥ 30′ (≥ 10 checks, gaps ≤ 3′) of
  checks of its server that failed while the TV's network was up — either all unreachable (timeout, 3xx, 5xx) or all
  refused (4xx / `{ok:false}`, e.g. a legacy TV whose link was renewed), counted separately, never added together
  (`Outage`: monotonic clock; standby, reboot, screen-on, a successful check or network down start it again). Otherwise a toast says «Η ρύθμιση ανοίγει από το PMS». The screen
  re-checks the gate (on resume, at the end of the window, every 15″) and closes when it is closed; a connect ends the
  window. What each mode allows (`TvGuard.allowed`): (a) everything; (b) only a new PMS code and
  the information — no restore, baseline, wake setting, Android Settings screens or ADB check. A TV that was bound to
  a room before (`ever_bound`: set on every bind, never cleared; a TV updated from 1.29 is migrated at its first start from
  any trace of a binding — link, previous link, stored server / room, screen id, binding version, baseline, tv2 session) and has lost its link (revoked / replaced by the PMS — its previous link is forgotten too) is REVOKED:
  it opens without a PMS window but allows only the same as the recovery (a new code + information). Only a TV that
  was NEVER bound (fresh install) opens freely for a new code and the installation permissions (overlay, device admin,
  battery, ADB check, wake setting) — still never «Restore previous link» or «Save baseline».
  3rd independent review (14/12/2026): the window ENDS when staff leave the set-up screen (Back, «Back to the screen»,
  Home / another app — not a rotation, not the Android Settings screens the set-up screen opens itself), when the PMS
  sends «✕ Κλείσιμο ρύθμισης TV» (`SETUP_WINDOW` value 0, owner only, no 2FA — closing only reduces rights; audited),
  automatically at check-in if a window was opened in the last 20′, and at every boot. A window sent to an OCCUPIED room
  (confirmed) is a maintenance window (value 100 + minutes): only a new code on the bound host, basic information, the
  ADB check and the wake setting — never «Restore previous link», Android Settings screens, «Save baseline», the
  start-up log or the installation id (the guest may be in front of the TV). A TV without
  `Settings.Global.BOOT_COUNT` reports `NO_BOOT_COUNT` (FAILED) instead of a window it can never open. The start-up log
  and the installation-id prefix show only in a plain PMS window (the id prefix also on a fresh install). Opening an
  Android Settings screen from a plain window starts a 5-minute cap: the window ends at most 5 minutes later, even if
  staff come back sooner (a later detour never extends it); the cap is written only once that screen really opened. «Network up» for
  the recovery needs a VALIDATED network; a 429 or a 403 without the server's JSON counts as unreachable. A redeem keeps
  only a link on the host the code was redeemed at.
- **Hotel servers only (1.30):** links, set-up codes, commands, updates and reports go only to `https://` without a port
  on `booking.hotelcorali.gr` or `booking-test.hotelcorali.gr` (`TvGuard.ALLOWED_HOSTS`). A TV bound to any other host
  stops taking its commands and shows the set-up screen. Restoring the previous link refuses a foreign one. Both hosts
  stay on the list (the same signed APK serves the test TVs), but SWITCHING host needs a PMS window: the TV keeps the
  host of its last successful binding (`bound_host`, never cleared by a revocation); in the offline recovery and when
  REVOKED a new code is accepted only for that host (the server field is locked to it; checked before the request and
  again before the link is saved). A fresh TV or a PMS window may choose either host. The set-up request is signed
  with the TV's device session only when it goes to the TV's own server.
- **Page bridge (1.30):** the Apps / voice functions reach the page over a private `MessagePort`
  (`PageBridge`, `WebView.postWebMessage` to the hotel origin's main frame only) instead of the global
  `window.CoraliTVApp` / `window.CoraliTVVoice`, which were visible to every frame (YouTube iframe included). The page
  (`app/tv/[token]/tv-bridge.ts`) still uses those globals with a 1.29 app. The security boundary is the hotel origin
  (`TvGuard`) + the main frame: an iframe or another origin never gets the port. `AppBridge.open` also refuses a
  package the page did not list in its last `installed()` question, but that is only a consistency check, not a
  control — the same page chooses the list.

## Build

No Gradle or Google SDK manager needed (see `scripts/build-tv-app.sh`):

```
apt install aapt dalvik-exchange zipalign apksigner      # provides /usr/lib/android-sdk/build-tools/debian
ANDROID_JAR=/path/to/android-30/android.jar \
CORALI_TV_KEYSTORE=/path/to/corali-tv.jks CORALI_TV_KEYSTORE_PASS=… \
scripts/build-tv-app.sh
```

1.21 (versionCode 22, PMS v206 — built for approval, not rolled out: `TV_APP_LATEST` stays 1.20): installation identity — a random UUID created once in private storage (`Prefs.installId()`), sent with the setup code (`installId`, `version`), on every check (`iid`, `bv`, `bb`) and with every clearing request; the PMS answers `identity {state, bindingVersion, screenId}`. Only a VERIFIED installation runs the check-out clearing; the run must name this installation / binding / room; the baseline must be of the same binding (saved only when verified, Bluetooth must be on); the TV asks `{op:"authorize"}` right before the first `pm clear`. Unreadable accounts / profiles / Bluetooth / guest-app list are reported as unknown (never 0); `pm remove-user` is no longer allowed (profiles, accounts and pairings are counted, removed by staff); protected list = `SelfAdbProbe.PROTECTED_PREFIXES` / `PROTECTED_EXACT`, identical to `scripts/tv-privacy-core.mjs` (adds `com.xiaomi.*`, `com.mitv.*`, `com.netflix.tokenmanager`). After installing 1.21 on a TV: enter a new 6-digit code from PMS (or approve the installation in PMS → Corali TV → Ταυτότητα TV), then save a new baseline. A reinstall / «clear data» = a new installation (new enrollment and baseline). Signed builds: GitHub Actions «Corali TV APK» (job «sign», environment corali-tv-signing, owner approval; the hotel keystore lives only in that environment's encrypted secrets and with the hotel — docs/TV-APK-SIGNING-WINDOWS.md). Current pilot: 1.19 (versionCode 20) — the start-up log on the set-up screen keeps only the last 24 hours (each line carries its time in ms; older and undated lines are dropped). 1.10 (versionCode 11) — every check also sends `prev=<rev of the sound policy held>`, so the PMS confirms policy changes and v160 resets only when the TV has the new policy. 1.9 (versionCode 10) — sound (v159): `VolumeController` (AudioManager STREAM_MUSIC) runs `SET_VOLUME` / `VOLUME_UP` / `VOLUME_DOWN` / `MUTE` / `UNMUTE` and reports the level read back; every check sends `vol`, `mute`, `fixed`, `clamped` and every 10 min `caps` (factory Hotel Mode settings READ only, never written); the room's sound policy from the check answer is kept and applied: power-on volume at screen-on / start, maximum (software, best effort) on every volume change and every 20 s. 1.8 (versionCode 9) — PMS screen commands with confirmation (v158): every check sends `?s=<screen on>&v=<versionCode>&a=<screen-off permission>`; a command (`SCREEN_ON` / `SCREEN_OFF` / `SHOW_WELCOME`, run once per id) is reported back to `POST /api/public/tv/<token>/command` with the screen state measured afterwards (`PowerManager.isInteractive()`), so the PMS shows EXECUTED only when the screen really changed. Log tag `CoraliTV` (`adb logcat -s CoraliTV`). Keep `WakeService.VERSION_CODE` equal to `android:versionCode`. 1.7 (versionCode 8) — screen on / off from the PMS with the TV left powered: a foreground service holds a partial wake lock + Wi-Fi lock, checks `/api/public/tv/<token>/urgent` every 20 s and acts when the automatic decision (arrival / check-in → on, check-out → off) or a manual PMS command changes; off = `DevicePolicyManager.lockNow()` (device admin, force-lock only: "Allow turning the screen off" on the set-up screen). The remote's Power key cannot be intercepted by an app; 1.6 (versionCode 7) — the TV screen lights up by itself when the TV gets power (smart plug on at arrival / check-in), 08:00–23:00 on the TV clock (needs "Turn screen on" / "Display over other apps" allowed for Corali TV); 1.5 added Assistant tab voice (window.CoraliTVVoice: speech recognition through the remote's microphone, answers read aloud); 1.4 added the Apps tab bridge (window.CoraliTVApp). Raise `android:versionCode` in `AndroidManifest.xml` for every new build. Updates must be signed with the same
keystore (kept by the hotel, never in this repository), otherwise Android will not install them over the old app.
