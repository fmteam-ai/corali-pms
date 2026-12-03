#!/usr/bin/env bash
# v207 TEST ONLY (GitHub Actions Android TV emulator API 30, SELinux enforcing, NO network): the 1.28 STREAMED
# self-update. Never run against a real TV.
#
# What a TV does: the app opens its own adbd and sends «exec:cmd package install -r -S <size>» + the APK bytes. Here
# the SAME adbd service and device command (shell domain) are driven with «adb exec-in», which streams stdin over
# «exec:» exactly like the app. Checked (expected result in brackets):
#   T1 the 1.20–1.23 path install «pm install -r /sdcard/Android/data/…»    [refused: system_server / FUSE, as on 113]
#   T2 an interrupted stream (half the bytes, then EOF)                     [nothing installed, version unchanged]
#   T3 another certificate                                                  [INSTALL_FAILED_UPDATE_INCOMPATIBLE]
#   T4 a corrupt APK                                                        [INSTALL_PARSE_FAILED_*]
#   P  the SHIPPED AppUpdater.precheck on Android 11 (probe, test APKs as assets) [v30 ok · other key → APK_CERT_MISMATCH
#      · corrupt → APK_UNREADABLE · same version → APK_NOT_NEWER · certificates readable]
#   T5 the stream after those failures (recovery)                           [installed: 29 → 30; the app comes back BY
#                                                                            ITSELF (package-replaced), checked before any start]
#   T6 a lower versionCode                                                  [INSTALL_FAILED_VERSION_DOWNGRADE]
#   T7 the next update                                                      [31 → 31]
#   T8 the SHIPPED SelfAdbProbe.installStream (compiled for the JVM, HostStreamTest) against the emulator's REAL adbd,
#      which the emulator exposes on the runner's 127.0.0.1:5555 (same ADB wire protocol as on a TV), key = the runner's
#      trusted adb key                                                       [32 → 32, «Success» read by UpdateOutcome]
#   and after all of them: same uid / first-install time / data dir (Keystore keys are bound to the uid), settings
#   (global/secure/system), users, packages and accounts unchanged. App data hashes + a private marker only with root
#   (not on this user-build image: reported as INFO, not claimed).
#   bash android-tv/test/emulator-update-check.sh <dir with the test APKs> <report dir>
set -uo pipefail
IN="$1"; OUT="$2"; mkdir -p "$OUT"; R="$OUT/update.txt"; : > "$R"
fails=0
ok()   { echo "PASS  $*" | tee -a "$R"; }
bad()  { echo "FAIL  $*" | tee -a "$R"; fails=$((fails + 1)); }
info() { echo "INFO  $*" | tee -a "$R"; }
P=gr.hotelcorali.tv; PR=gr.hotelcorali.tv.probe; D="/sdcard/Android/data/$PR/files"
ver() { adb shell dumpsys package $P | tr -d '\r' | sed -n 's/.*versionCode=\([0-9]*\).*/\1/p' | head -1; }
pkgline() { adb shell dumpsys package $P | tr -d '\r' | grep -E "^ *(userId|firstInstallTime|dataDir|versionCode)=|^ *versionCode" | sed 's/^ *//' | grep -v lastUpdateTime | sort; }
size() { stat -c %s "$1"; }
stream() { adb exec-in cmd package install -r -S "$(size "$1")" < "$1"; }                     # the app's service
stream_text() { adb shell -T cmd package install -r -S "$(size "$1")" < "$1" 2>&1 | tr -d '\r'; } # same command, with Android's answer
has_root=0
root_on()  { adb root >/dev/null 2>&1 && adb wait-for-device && sleep 2 && [[ "$(adb shell id -u | tr -d '\r')" == 0 ]]; }
root_off() { adb unroot >/dev/null 2>&1; adb wait-for-device; sleep 2; }
snapshot() { # $1 = name
  local s="$OUT/snap-$1"; mkdir -p "$s"
  pkgline | grep -v versionCode > "$s/package.txt"
  for ns in global secure system; do adb shell settings list $ns | tr -d '\r' | sort > "$s/settings-$ns.txt"; done
  adb shell pm list users | tr -d '\r' > "$s/users.txt"
  adb shell pm list packages | tr -d '\r' | grep -v "package:$PR\$" | sort > "$s/packages.txt"
  adb shell dumpsys account | tr -d '\r' | grep -E "Accounts:|Account \{" > "$s/accounts.txt"
  if [[ $has_root == 1 ]] && root_on; then
    adb shell "cd /data/data/$P && find . -type f ! -path './cache/*' ! -path './code_cache/*' -exec sha256sum {} +" | tr -d '\r' | sort -k2 > "$s/data.txt"
    adb shell "ls /data/misc/keystore/user_0/ 2>/dev/null" | tr -d '\r' | grep "^$(adb shell stat -c %u /data/data/$P | tr -d '\r')_" | sort > "$s/keystore.txt"
    root_off
  fi
}

echo "emulator: $(adb shell getprop ro.build.fingerprint | tr -d '\r') · sdk $(adb shell getprop ro.build.version.sdk | tr -d '\r') · SELinux $(adb shell getenforce | tr -d '\r') · adb as uid $(adb shell id -u | tr -d '\r')" | tee -a "$R"
[[ "$(adb shell getenforce | tr -d '\r')" == Enforcing ]] && ok "SELinux enforcing (as on the TV)" || bad "SELinux is not enforcing — results would not hold for a TV"
[[ "$(ver)" == 29 ]] && ok "start: Corali TV 1.28 (versionCode 29) installed" || bad "start version: $(ver)"

# app data that must survive every update: a marker inside the app's private storage (root only)
if root_on; then
  has_root=1
  uid="$(adb shell stat -c %u /data/data/$P | tr -d '\r')"
  adb shell "mkdir -p /data/data/$P/files && echo corali-marker-$(date +%s) > /data/data/$P/files/update-test-marker && chown $uid:$uid /data/data/$P/files /data/data/$P/files/update-test-marker && restorecon -R /data/data/$P/files"
  root_off
  info "root available: app data hashes + Keystore entries are compared (marker written as uid $uid)"
else
  info "no root on this image: app data checked through uid / first-install time / data dir only"
fi
snapshot before
# without root: a marker in the app's own external storage (removed by Android only on uninstall / data clear)
E="/sdcard/Android/data/$P/files"
if [[ $has_root == 0 ]]; then
  echo "corali-marker" > "$OUT/ext-marker.txt"
  adb push "$OUT/ext-marker.txt" "$E/update-test-marker" >/dev/null 2>&1 && info "marker written in the app's external storage ($E)" \
    || { rm -f "$OUT/ext-marker.txt"; info "no root and no shell access to the app's storage on this image: app data contents are NOT compared here (physical test)"; }
fi

timeout 180 adb install -r "$IN/probe-TEST.apk" >/dev/null 2>&1 || bad "probe install"

# P — the shipped pre-check on real Android (before anything is installed)
adb logcat -c
timeout 60 adb shell am start -W -n $PR/gr.hotelcorali.tv.StreamProbeActivity --es mode precheck >/dev/null 2>&1
for i in $(seq 1 30); do adb logcat -d -s CoraliStream:I | grep -q "RESULT precheck" && break; sleep 2; done
pc="$(adb logcat -d -s CoraliStream:I | grep PRECHECK | sed 's/.*CoraliStream: //')"; echo "$pc" | sed 's/^/      /' | tee -a "$R"
pcl() { grep "PRECHECK $1 " <<< "$pc"; }
[[ "$(pcl v30.apk)" == *"certs=1 -> null" ]] && ok "P pre-check: the update (same key, +1) passes; Android 11 reads its certificate" || bad "P pre-check v30: $(pcl v30.apk)"
[[ "$(pcl v31-otherkey.apk)" == *"-> APK_CERT_MISMATCH" ]] && ok "P pre-check: another certificate → APK_CERT_MISMATCH (nothing streamed)" || bad "P pre-check other key: $(pcl v31-otherkey.apk)"
[[ "$(pcl corrupt.apk)" == *"-> APK_UNREADABLE" ]] && ok "P pre-check: corrupt file → APK_UNREADABLE" || bad "P pre-check corrupt: $(pcl corrupt.apk)"
[[ "$(pcl corali-tv-TEST-SIGNED.apk)" == *"-> APK_NOT_NEWER" ]] && ok "P pre-check: same version → APK_NOT_NEWER (no reinstall)" || bad "P pre-check same version: $(pcl corali-tv-TEST-SIGNED.apk)"
# T1 file: shared storage on FUSE, like the app's /storage/emulated/0/Android/data/… on the TV (on Android 11 the
# shell may not write into another app's Android/data, so the same FUSE context is used through Download)
F1=/sdcard/Download/corali-t1-v30.apk
adb push "$IN/v30.apk" "$F1" >/dev/null 2>&1 && [[ -n "$(adb shell ls "$F1" 2>/dev/null | tr -d '\r')" ]] && ok "T1 test file placed on FUSE shared storage ($F1)" || bad "T1 could not place $F1"
# T1 — the 1.20–1.23 mechanism (what failed on the Xiaomi 113)
t1="$(adb shell pm install -r "$F1" 2>&1 | tr -d '\r' | tr '\n' ' ')"
echo "      answer: $t1" | tee -a "$R"
if [[ "$(ver)" == 29 && "$t1" != *Success* ]]; then
  [[ "$t1" == *"no access to read file context"* ]] && ok "T1 old path install refused exactly as on the TV 113 (system_server / FUSE)" || ok "T1 old path install refused (other wording)"
else
  info "T1 the old path install worked on this emulator (the TV 113 refusal is not reproduced here); now $(ver)"
fi
base="$(ver)"

# T2 — interrupted stream: half the bytes, then the stream ends
n="$(size "$IN/v30.apk")"
head -c $((n / 2)) "$IN/v30.apk" | adb exec-in cmd package install -r -S "$n" >/dev/null 2>&1
sleep 3
[[ "$(ver)" == "$base" ]] && ok "T2 interrupted stream ($((n / 2))/$n bytes): nothing installed (still $base)" || bad "T2 interrupted stream changed the version to $(ver)"
[[ -n "$(adb shell pidof $P | tr -d '\r')" || "$base" != 29 ]] && ok "T2 app still running after the interrupted stream" || info "T2 app not running (was it running before? see emulator.txt)"

# T3 — another certificate
t3="$(stream_text "$IN/v31-otherkey.apk")"
[[ "$t3" == *INSTALL_FAILED_UPDATE_INCOMPATIBLE* && "$(ver)" == "$base" ]] && ok "T3 other certificate refused: INSTALL_FAILED_UPDATE_INCOMPATIBLE (still $base)" || bad "T3 other certificate: $t3 / $(ver)"

# T4 — corrupt APK (the first 50 000 bytes of a real one)
head -c 50000 "$IN/v31.apk" > "$OUT/corrupt.apk"
t4="$(stream_text "$OUT/corrupt.apk")"
[[ "$t4" == *Failure* && "$(ver)" == "$base" ]] && ok "T4 corrupt APK refused: $(grep -o 'INSTALL_[A-Z_]*' <<< "$t4" | head -1) (still $base)" || bad "T4 corrupt: $t4 / $(ver)"

# T5 — recovery: the real update after those failures, through the app's own service
adb logcat -c
stream "$IN/v30.apk" > "$OUT/t5.txt" 2>&1
sleep 10
[[ "$(ver)" == 30 ]] && ok "T5 streamed update after the failures: installed, versionCode 30" || bad "T5 streamed update: version $(ver) · $(cat "$OUT/t5.txt")"
# the app must come back by itself (MY_PACKAGE_REPLACED → the service), before anything starts it
for i in $(seq 1 15); do [[ -n "$(adb shell pidof $P | tr -d '\r')" ]] && break; sleep 2; done
[[ -n "$(adb shell pidof $P | tr -d '\r')" ]] && ok "T5 the updated app came back by itself (package-replaced), nothing started it" || bad "T5 the updated app did not come back by itself within 40 s"
adb shell am start -n $P/.MainActivity >/dev/null 2>&1; sleep 8
[[ -n "$(adb shell pidof $P | tr -d '\r')" ]] && ok "T5 updated app runs" || bad "T5 updated app not running"
adb logcat -d -b crash > "$OUT/crash-update.txt" 2>&1 || true
grep -q "$P" "$OUT/crash-update.txt" && bad "T5 crash after the update" || ok "T5 no crash after the update"

# T6 — downgrade
t6="$(stream_text "$IN/corali-tv-TEST-SIGNED.apk")"
[[ "$t6" == *INSTALL_FAILED_VERSION_DOWNGRADE* && "$(ver)" == 30 ]] && ok "T6 lower versionCode refused: INSTALL_FAILED_VERSION_DOWNGRADE (still 30)" || bad "T6 downgrade: $t6 / $(ver)"

# T7 — the next update
stream "$IN/v31.apk" > "$OUT/t7.txt" 2>&1; sleep 10
[[ "$(ver)" == 31 ]] && ok "T7 next streamed update: 30 → 31" || bad "T7: version $(ver) · $(cat "$OUT/t7.txt")"

# T8 — the shipped installStream against the emulator's real adbd (runner side, 127.0.0.1:5555), the runner's adb key
HK="$OUT/hostkey"; HC="$OUT/hostcls"; mkdir -p "$HK" "$HC"; SRC="$(cd "$(dirname "$0")/.." && pwd)"
if openssl pkcs8 -topk8 -nocrypt -in "$HOME/.android/adbkey" -outform DER -out "$HK/corali_self_adb.pk8" 2>/dev/null \
   && javac -nowarn -encoding UTF-8 -d "$HC" "$SRC/src/gr/hotelcorali/tv/PrivacyParse.java" "$SRC/src/gr/hotelcorali/tv/SelfAdbProbe.java" "$SRC/src/gr/hotelcorali/tv/UpdateOutcome.java" "$SRC/test/HostStreamTest.java" 2>"$OUT/t8-javac.txt"; then
  adb kill-server >/dev/null 2>&1; sleep 2
  t8="$(timeout 400 java -cp "$HC" gr.hotelcorali.tv.HostStreamTest "$HK" 5555 "$IN/v32.apk" 2>&1 | grep '^RESULT')"
  adb start-server >/dev/null 2>&1; timeout 120 adb wait-for-device; sleep 8
  echo "      shipped code: $t8" | tee -a "$R"
  [[ "$t8" == "RESULT PASS null trusted=true"*Success* ]] && ok "T8 the shipped SelfAdbProbe.installStream through the REAL adbd: Android answered Success (no prompt: trusted key)" || bad "T8 shipped installStream against the real adbd: ${t8:-no result}"
  [[ "$(ver)" == 32 ]] && ok "T8 installed by the shipped code: 31 → 32" || bad "T8 version after the shipped stream: $(ver)"
  rm -rf "$HK"
else
  bad "T8 could not prepare (adb key / javac): $(cat "$OUT/t8-javac.txt" 2>/dev/null | head -3)"
fi

# after everything: nothing else changed
snapshot after
# the running app rewrites its own preferences (boot log, last check) → app data: every file still there + the marker
# byte-identical; everything else must be identical
for s in before after; do [[ -f "$OUT/snap-$s/data.txt" ]] && { awk '{print $2}' "$OUT/snap-$s/data.txt" | LC_ALL=C sort > "$OUT/snap-$s/data-files.txt"; grep update-test-marker "$OUT/snap-$s/data.txt" > "$OUT/snap-$s/marker.txt"; }; done
if [[ -f "$OUT/snap-after/data-files.txt" ]]; then
  lost="$(comm -23 "$OUT/snap-before/data-files.txt" "$OUT/snap-after/data-files.txt")"
  [[ -z "$lost" ]] && ok "app data: all $(wc -l < "$OUT/snap-before/data-files.txt") files still there" || bad "app data files lost: $lost"
fi
for f in package.txt users.txt packages.txt accounts.txt settings-global.txt settings-secure.txt settings-system.txt marker.txt keystore.txt; do
  [[ -f "$OUT/snap-before/$f" ]] || continue
  if diff -u "$OUT/snap-before/$f" "$OUT/snap-after/$f" > "$OUT/diff-$f"; then ok "unchanged after 3 streamed updates (T5, T7, T8) + 5 refused (T1–T4, T6): ${f%.txt}"; else bad "changed: ${f%.txt} → $(head -c 600 "$OUT/diff-$f" | tr '\n' ' ')"; fi
done
[[ -f "$OUT/snap-after/marker.txt" ]] && { [[ -s "$OUT/snap-after/marker.txt" ]] && ok "app data kept: the marker in the app's private storage is byte-identical" || bad "marker file missing after the updates"; }
[[ -f "$OUT/snap-after/keystore.txt" ]] && info "Keystore entries of the app uid: $(wc -l < "$OUT/snap-after/keystore.txt") (same before and after: see diff above)"

if [[ -s "$OUT/ext-marker.txt" ]] && adb shell ls "$E/update-test-marker" >/dev/null 2>&1; then
  [[ "$(adb shell cat "$E/update-test-marker" | tr -d '\r')" == corali-marker ]] && ok "app storage kept: the marker in the app's external storage survived the updates" || bad "app storage marker changed"
fi
# 1.26 L — the per-user lock commands the app sends (the shell's uid 2000, as through the TV's own ADB) on a SECOND Android
# user created only for this test (the Xiaomi 113 has a user 10 whose Settings stayed enabled); removed afterwards.
LU="$(adb shell pm create-user corali-lock-test 2>/dev/null | tr -d '\r' | grep -o '[0-9]*$')"
if [[ -n "$LU" ]]; then
  info "L test user $LU created"
  if adb shell pm list packages --user "$LU" 2>/dev/null | tr -d '\r' | grep -qx "package:com.android.tv.settings"; then
    o="$(adb shell pm disable-user --user "$LU" com.android.tv.settings 2>&1 | tr -d '\r')"
    [[ "$o" == *"new state"* ]] && adb shell pm list packages -d --user "$LU" | tr -d '\r' | grep -qx "package:com.android.tv.settings" && ok "L lock of another Android user: disabled and read back per user ($o)" || bad "L per-user lock: $o"
    adb shell pm list packages -d --user 0 | tr -d '\r' | grep -qx "package:com.android.tv.settings" && bad "L user 0 changed by the per-user lock" || ok "L user 0 untouched by the per-user lock"
    o="$(adb shell pm enable --user "$LU" com.android.tv.settings 2>&1 | tr -d '\r')"
    [[ "$o" == *"new state"* ]] && ! adb shell pm list packages -d --user "$LU" | tr -d '\r' | grep -qx "package:com.android.tv.settings" && ok "L unlock of that user read back" || bad "L per-user unlock: $o"
  else
    info "L no TV Settings package for the new user on this emulator image — per-user lock not exercised"
  fi
  adb shell pm remove-user "$LU" >/dev/null 2>&1 && ok "L test user removed" || bad "L test user $LU could not be removed"
else
  info "L could not create a second user on this emulator — per-user lock not exercised"
fi
# 1.26 W — the SHIPPED LockWatch (the TV's own profile protection) through the emulator's real adbd, runner side:
#   W1 one watch run records the users · a second Android user is added (as a guest adding a Google TV profile would)
#   W2 the next watch run sees the new id list and locks EVERY user, read back L · W3 a run with nothing new only lists
#   the users (one command) · W4 restore (unlock all, remove the test user). Worst case open window = one watch period.
HK="$OUT/hostkey2"; HC="$OUT/hostcls2"; mkdir -p "$HK" "$HC"
if openssl pkcs8 -topk8 -nocrypt -in "$HOME/.android/adbkey" -outform DER -out "$HK/corali_self_adb.pk8" 2>/dev/null \
   && javac -nowarn --release 8 -encoding UTF-8 -d "$HC" "$SRC/src/gr/hotelcorali/tv/PrivacyParse.java" "$SRC/src/gr/hotelcorali/tv/SelfAdbProbe.java" "$SRC/src/gr/hotelcorali/tv/LockUsers.java" "$SRC/src/gr/hotelcorali/tv/LockWatch.java" "$SRC/test/HostLockWatchTest.java" 2>"$OUT/w-javac.txt"; then
  hw() { adb kill-server >/dev/null 2>&1; sleep 2; timeout 120 java -cp "$HC" gr.hotelcorali.tv.HostLockWatchTest "$HK" 5555 "$@" 2>&1 | grep -E '^(IDS|WATCH|UNLOCK)'; adb start-server >/dev/null 2>&1; timeout 120 adb wait-for-device; sleep 5; }
  w1="$(hw watch)"; echo "      W1 $w1" | tee -a "$R"
  ids1="$(echo "$w1" | sed -n 's/.* ids=\([^ ]*\).*/\1/p')"
  [[ "$w1" == *"code=L"* && "$w1" == *"error= "* ]] && ok "W1 the shipped watch locked every user and read back L (users $ids1)" || bad "W1 watch: $w1"
  WU="$(adb shell pm create-user corali-profile-test 2>/dev/null | tr -d '\r' | grep -o '[0-9]*$')"
  if [[ -n "$WU" ]]; then
    info "W new Android user $WU added (Settings open there)"
    # its «owner» had turned the Play Store off in that profile: an unlock must leave it off (W4)
    adb shell pm disable-user --user "$WU" com.android.vending >/dev/null 2>&1 && WV=1 || WV=0
    w2="$(hw watch "$ids1")"; echo "      W2 $w2" | tee -a "$R"
    [[ "$w2" == *"full=true"* && "$w2" == *"code=L"* && "$w2" == *"error= "* && "$w2" == *"UserInfo{$WU:"* ]] && ok "W2 the next watch run found the new user and locked it, read back L ($(echo "$w2" | grep -o 'ms=[0-9]*') for the run; window ≤ one 60 s period + the run)" || bad "W2 new user not locked: $w2"
    adb shell pm list packages -d --user "$WU" | tr -d '\r' | grep -qx "package:com.android.tv.settings" && ok "W2 Settings disabled in the new user (independent read)" || bad "W2 Settings still enabled in user $WU"
    ids2="$(echo "$w2" | sed -n 's/.* ids=\([^ ]*\).*/\1/p')"
    w3="$(hw watch "$ids2")"; echo "      W3 $w3" | tee -a "$R"
    [[ "$w3" == *"full=false"* ]] && ok "W3 nothing new: the watch only lists the users" || bad "W3: $w3"
  else
    info "W could not add a second user on this emulator — new-profile lock not exercised"
  fi
  w4="$(hw unlock)"; echo "      W4 $w4" | tee -a "$R"
  [[ "$w4" == *"code=U"* ]] && ok "W4 unlocked (read back U)" || bad "W4 restore: $w4"
  if [[ -n "$WU" ]]; then
    adb shell pm list packages -d --user "$WU" | tr -d '\r' | grep -qx "package:com.android.tv.settings" && bad "W4 Settings still disabled in user $WU" || ok "W4 Settings of user $WU enabled again (the app had locked them)"
    if [[ "$WV" == 1 ]]; then
      adb shell pm list packages -d --user "$WU" | tr -d '\r' | grep -qx "package:com.android.vending" && ok "W4 the Play Store of user $WU stays OFF as its owner set it — the unlock changed only what the app locked" || bad "W4 the unlock re-enabled a Play Store the app had not disabled"
    fi
  fi
  [[ -n "$WU" ]] && { adb shell pm remove-user "$WU" >/dev/null 2>&1 && ok "W test user removed" || bad "W test user $WU not removed"; }
  rm -rf "$HK"
else
  bad "W could not prepare (adb key / javac): $(head -3 "$OUT/w-javac.txt" 2>/dev/null)"
fi
# 1.28 G — the SHIPPED ProfileCleaner (guest-profile removal at check-out) through the emulator's real adbd, runner side.
#   This emulator allows ONE extra Android user at a time (fw.max_users), so every case uses a single test user U:
#   G1 switch off → DISABLED, nothing removed · G2 U in the baseline (it stands for a pre-existing hotel user such as the
#   Xiaomi 113's user 10) → NONE, untouched · G3 U created BEFORE the guest's stay (stay of 1 ms) → kept, UNPROVEN
#   (ownership = «created within the stay», read from Android 11's real «dumpsys user») · G4 switch on, U created within
#   the stay → removed, verified by an independent list, user 0 untouched · G5 a guest user in the FOREGROUND → back to
#   user 0 first, then removed · G6 nothing left → NONE · G7 a baseline without user 0 → nothing classified.
HK="$OUT/hostkey3"; HC="$OUT/hostcls3"; mkdir -p "$HK" "$HC"
if openssl pkcs8 -topk8 -nocrypt -in "$HOME/.android/adbkey" -outform DER -out "$HK/corali_self_adb.pk8" 2>/dev/null \
   && javac -nowarn --release 8 -encoding UTF-8 -d "$HC" "$SRC/src/gr/hotelcorali/tv/PrivacyParse.java" "$SRC/src/gr/hotelcorali/tv/SelfAdbProbe.java" "$SRC/src/gr/hotelcorali/tv/LockUsers.java" "$SRC/src/gr/hotelcorali/tv/LockWatch.java" "$SRC/src/gr/hotelcorali/tv/ProfileCleaner.java" "$SRC/test/HostProfileTest.java" 2>"$OUT/g-javac.txt"; then
  hp() { adb kill-server >/dev/null 2>&1; sleep 2; timeout 180 java -cp "$HC" gr.hotelcorali.tv.HostProfileTest "$HK" 5555 "$@" 2>&1 | grep -E '^(IDS|PROFILES)'; adb start-server >/dev/null 2>&1; timeout 120 adb wait-for-device; sleep 5; }
  users() { adb shell pm list users | tr -d '\r' | grep -o 'UserInfo{[0-9]*' | grep -o '[0-9]*' | sort -n | tr '\n' ' '; }
  has() { [[ -n "$1" && " $(users) " == *" $1 "* ]]; }
  mkuser() { local u=""; for i in 1 2 3 4 5; do u="$(adb shell pm create-user "$1" 2>/dev/null | tr -d '\r' | grep -o 'id [0-9]*' | grep -o '[0-9]*')"; [[ -n "$u" ]] && break; sleep 3; done; echo "$u"; }
  info "G max users $(adb shell getprop fw.max_users | tr -d '\r') · users now: $(users)"
  U="$(mkuser corali-guest-1)"
  if [[ -n "$U" ]]; then
    info "G test user $U created (users: $(users))"
    g1="$(hp run off 0)"; echo "      G1 $g1" | tee -a "$R"
    [[ "$g1" == *"PROFILES DISABLED detected=1 removed=0"* ]] && has "$U" && ok "G1 switch off: user $U classified as the guest's, NOT removed" || bad "G1 switch off: $g1 / users $(users)"
    g2="$(hp run on "0,$U")"; echo "      G2 $g2" | tee -a "$R"
    [[ "$g2" == *"PROFILES NONE detected=0"* ]] && has "$U" && ok "G2 a baseline user (as the 113's user 10) is never the guest's: untouched" || bad "G2: $g2 / users $(users)"
    g3="$(hp run on 0 1)"; echo "      G3 $g3" | tee -a "$R"
    [[ "$g3" == *"PROFILES UNPROVEN detected=1 removed=0"*"NOT_CREATED_IN_STAY"* ]] && has "$U" && ok "G3 a user created before the stay is NOT the guest's: kept (UNPROVEN, real dumpsys user read)" || bad "G3: $g3 / users $(users)"
    g4="$(hp run on 0)"; echo "      G4 $g4" | tee -a "$R"
    [[ "$g4" == *"PROFILES DONE detected=1 removed=1 failed=0 kept=0 remaining=0"* ]] && ok "G4 switch on, created within the stay: the shipped code removed user $U and verified it by a fresh list" || bad "G4 removal: $g4"
    ! has "$U" && ok "G4 independent read: user $U gone" || bad "G4 user $U still listed: $(users)"
    has 0 && ok "G4 user 0 untouched" || bad "G4 user 0 missing: $(users)"
  else
    bad "G could not create a test user: $(adb shell pm create-user corali-guest-1 2>&1 | tr -d '\r' | head -2)"
  fi
  sleep 3; U2="$(mkuser corali-guest-2)"
  if [[ -n "$U2" ]]; then
    adb shell am switch-user "$U2" >/dev/null 2>&1
    for i in $(seq 1 20); do [[ "$(adb shell am get-current-user | tr -d '\r')" == "$U2" ]] && break; sleep 2; done
    info "G5 guest user $U2 in the foreground: $(adb shell am get-current-user | tr -d '\r')"
    g7="$(hp run on "$U2")"; echo "      G7 $g7" | tee -a "$R"
    [[ "$g7" == *"PROFILES UNREADABLE"* || "$g7" == *"PROFILES NONE detected=0"* ]] && has "$U2" && ok "G7 a baseline without user 0 classifies nothing, removes nothing" || bad "G7: $g7 / users $(users)"
    g5="$(hp run on 0)"; echo "      G5 $g5" | tee -a "$R"
    [[ "$g5" == *"PROFILES DONE detected=1 removed=1"*"switched=true"* ]] && ! has "$U2" && ok "G5 foreground guest profile: back to the owner, then removed (verified)" || bad "G5: $g5 / users $(users)"
    [[ "$(adb shell am get-current-user | tr -d '\r')" == 0 ]] && ok "G5 the TV is on the owner (hotel) profile afterwards" || bad "G5 current user $(adb shell am get-current-user | tr -d '\r')"
    g6="$(hp run on 0)"; echo "      G6 $g6" | tee -a "$R"
    [[ "$g6" == *"PROFILES NONE detected=0"* ]] && ok "G6 nothing left to remove: NONE" || bad "G6: $g6"
  else
    bad "G5 could not create a second test user"
  fi
  # cleanup of anything a failed case left (test users only: never user 0)
  for x in $U $U2; do has "$x" && adb shell pm remove-user "$x" >/dev/null 2>&1; done
  rm -rf "$HK"
else
  bad "G could not prepare (adb key / javac): $(head -3 "$OUT/g-javac.txt" 2>/dev/null)"
fi
adb shell rm -f "$F1" >/dev/null 2>&1 || true
adb shell pm uninstall $PR >/dev/null 2>&1 || true
[[ $fails -eq 0 ]] && echo "UPDATE CHECK: PASS" | tee -a "$R" || echo "UPDATE CHECK: FAIL ($fails)" | tee -a "$R"
exit $((fails > 0))
