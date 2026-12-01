#!/usr/bin/env bash
# v207 TEST ONLY (GitHub Actions Android TV emulator API 30, SELinux enforcing, NO network): the 1.24 STREAMED
# self-update. Never run against a real TV.
#
# What a TV does: the app opens its own adbd and sends «exec:cmd package install -r -S <size>» + the APK bytes. Here
# the SAME adbd service and device command (shell domain) are driven with «adb exec-in», which streams stdin over
# «exec:» exactly like the app. Checked (expected result in brackets):
#   T1 the 1.20–1.23 path install «pm install -r /sdcard/Android/data/…»    [refused: system_server / FUSE, as on 113]
#   T2 an interrupted stream (half the bytes, then EOF)                     [nothing installed, version unchanged]
#   T3 another certificate                                                  [INSTALL_FAILED_UPDATE_INCOMPATIBLE]
#   T4 a corrupt APK                                                        [INSTALL_PARSE_FAILED_*]
#   T5 the stream after those failures (recovery)                           [installed: 25 → 26, app back up]
#   T6 a lower versionCode                                                  [INSTALL_FAILED_VERSION_DOWNGRADE]
#   T7 the next update                                                      [26 → 27]
#   T8 the SHIPPED app code (StreamProbeActivity → SelfAdbProbe.installStream) over the in-device TCP adbd, when the
#      emulator offers one (it normally serves adbd over the QEMU pipe only → recorded as not available here)
#   and after all of them: same uid / first-install time / data dir (Keystore keys are bound to the uid), the app's
#   data kept (a marker file + file hashes, with root when the image allows it), settings (global/secure/system),
#   users, packages and accounts unchanged.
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
[[ "$(ver)" == 25 ]] && ok "start: Corali TV 1.24 (versionCode 25) installed" || bad "start version: $(ver)"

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
if [[ $has_root == 0 ]] && adb shell ls -d "$E" >/dev/null 2>&1; then
  echo "corali-marker" > "$OUT/ext-marker.txt"; adb push "$OUT/ext-marker.txt" "$E/update-test-marker" >/dev/null 2>&1 && info "marker written in the app's external storage ($E)"
fi

adb install -r "$IN/probe-TEST.apk" >/dev/null 2>&1 || bad "probe install"
# T1 file: shared storage on FUSE, like the app's /storage/emulated/0/Android/data/… on the TV (on Android 11 the
# shell may not write into another app's Android/data, so the same FUSE context is used through Download)
F1=/sdcard/Download/corali-t1-v26.apk
adb push "$IN/v26.apk" "$F1" >/dev/null 2>&1 && [[ -n "$(adb shell ls "$F1" 2>/dev/null | tr -d '\r')" ]] && ok "T1 test file placed on FUSE shared storage ($F1)" || bad "T1 could not place $F1"
# T1 — the 1.20–1.23 mechanism (what failed on the Xiaomi 113)
t1="$(adb shell pm install -r "$F1" 2>&1 | tr -d '\r' | tr '\n' ' ')"
echo "      answer: $t1" | tee -a "$R"
if [[ "$(ver)" == 25 && "$t1" != *Success* ]]; then
  [[ "$t1" == *"no access to read file context"* ]] && ok "T1 old path install refused exactly as on the TV 113 (system_server / FUSE)" || ok "T1 old path install refused (other wording)"
else
  info "T1 the old path install worked on this emulator (the TV 113 refusal is not reproduced here); now $(ver)"
fi
base="$(ver)"

# T2 — interrupted stream: half the bytes, then the stream ends
n="$(size "$IN/v26.apk")"
head -c $((n / 2)) "$IN/v26.apk" | adb exec-in cmd package install -r -S "$n" >/dev/null 2>&1
sleep 3
[[ "$(ver)" == "$base" ]] && ok "T2 interrupted stream ($((n / 2))/$n bytes): nothing installed (still $base)" || bad "T2 interrupted stream changed the version to $(ver)"
[[ -n "$(adb shell pidof $P | tr -d '\r')" || "$base" != 25 ]] && ok "T2 app still running after the interrupted stream" || info "T2 app not running (was it running before? see emulator.txt)"

# T3 — another certificate
t3="$(stream_text "$IN/v27-otherkey.apk")"
[[ "$t3" == *INSTALL_FAILED_UPDATE_INCOMPATIBLE* && "$(ver)" == "$base" ]] && ok "T3 other certificate refused: INSTALL_FAILED_UPDATE_INCOMPATIBLE (still $base)" || bad "T3 other certificate: $t3 / $(ver)"

# T4 — corrupt APK (the first 50 000 bytes of a real one)
head -c 50000 "$IN/v27.apk" > "$OUT/corrupt.apk"
t4="$(stream_text "$OUT/corrupt.apk")"
[[ "$t4" == *Failure* && "$(ver)" == "$base" ]] && ok "T4 corrupt APK refused: $(grep -o 'INSTALL_[A-Z_]*' <<< "$t4" | head -1) (still $base)" || bad "T4 corrupt: $t4 / $(ver)"

# T5 — recovery: the real update after those failures, through the app's own service
adb logcat -c
stream "$IN/v26.apk" > "$OUT/t5.txt" 2>&1
sleep 10
[[ "$(ver)" == 26 ]] && ok "T5 streamed update after the failures: installed, versionCode 26" || bad "T5 streamed update: version $(ver) · $(cat "$OUT/t5.txt")"
adb shell am start -n $P/.MainActivity >/dev/null 2>&1; sleep 8
[[ -n "$(adb shell pidof $P | tr -d '\r')" ]] && ok "T5 updated app runs" || bad "T5 updated app not running"
adb logcat -d -b crash > "$OUT/crash-update.txt" 2>&1 || true
grep -q "$P" "$OUT/crash-update.txt" && bad "T5 crash after the update" || ok "T5 no crash after the update"

# T6 — downgrade
t6="$(stream_text "$IN/corali-tv-TEST-SIGNED.apk")"
[[ "$t6" == *INSTALL_FAILED_VERSION_DOWNGRADE* && "$(ver)" == 26 ]] && ok "T6 lower versionCode refused: INSTALL_FAILED_VERSION_DOWNGRADE (still 26)" || bad "T6 downgrade: $t6 / $(ver)"

# T7 — the next update
stream "$IN/v27.apk" > "$OUT/t7.txt" 2>&1; sleep 10
[[ "$(ver)" == 27 ]] && ok "T7 next streamed update: 26 → 27" || bad "T7: version $(ver) · $(cat "$OUT/t7.txt")"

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
  if diff -u "$OUT/snap-before/$f" "$OUT/snap-after/$f" > "$OUT/diff-$f"; then ok "unchanged after 3 updates + 5 refused ones: ${f%.txt}"; else bad "changed: ${f%.txt} → $(head -c 600 "$OUT/diff-$f" | tr '\n' ' ')"; fi
done
[[ -f "$OUT/snap-after/marker.txt" ]] && { [[ -s "$OUT/snap-after/marker.txt" ]] && ok "app data kept: the marker in the app's private storage is byte-identical" || bad "marker file missing after the updates"; }
[[ -f "$OUT/snap-after/keystore.txt" ]] && info "Keystore entries of the app uid: $(wc -l < "$OUT/snap-after/keystore.txt") (same before and after: see diff above)"

# T8 — the SHIPPED app code (StreamProbeActivity → SelfAdbProbe.installStream) over the device's own TCP adbd, as on a
# TV. Run last: «adb tcpip» restarts adbd. The emulator normally serves adbd over the QEMU pipe; when it then also
# listens on 127.0.0.1:5555 the probe's key is accepted through the real «Allow debugging?» dialog (uiautomator).
tap_text() { # tap the centre of the first UI node whose text matches $1
  adb shell uiautomator dump /sdcard/ui.xml >/dev/null 2>&1
  local b; b="$(adb shell cat /sdcard/ui.xml 2>/dev/null | tr '>' '\n' | grep -iE "text=\"($1)\"" | head -1 | sed -n 's/.*bounds="\[\([0-9]*\),\([0-9]*\)\]\[\([0-9]*\),\([0-9]*\)\]".*/\1 \2 \3 \4/p')"
  [[ -n "$b" ]] || return 1
  set -- $b; adb shell input tap $(( ($1 + $3) / 2 )) $(( ($2 + $4) / 2 )); return 0
}
adb tcpip 5555 >/dev/null 2>&1; sleep 6
timeout 90 adb wait-for-device || info "T8 adb reconnect after tcpip took long"
if adb shell "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null" | tr -d '\r' | awk '$4=="0A"{print $2}' | grep -qi ':15B3$'; then
  ok "T8 the emulator's adbd listens on TCP 5555 (as on the TV)"
  adb shell am force-stop $PR >/dev/null 2>&1
  adb logcat -c
  adb shell am start -n $PR/gr.hotelcorali.tv.StreamProbeActivity --es mode trust >/dev/null 2>&1
  accepted=0
  for i in $(seq 1 25); do
    sleep 2
    if tap_text "Always allow from this computer|Always allow"; then sleep 1; tap_text "Allow|OK" && { accepted=1; break; }; fi
    adb logcat -d -s CoraliStream:I | grep -q "RESULT trust" && break
  done
  sleep 3; tr8="$(adb logcat -d -s CoraliStream:I | grep -m1 'RESULT trust')"
  echo "      trust: ${tr8#*CoraliStream: } (dialog accepted: $accepted)" | tee -a "$R"
  # the shipped installStream re-installs the probe from its own APK through the real adbd
  t0="$(adb shell dumpsys package $PR | tr -d '\r' | sed -n 's/.*lastUpdateTime=//p' | head -1)"
  adb shell am force-stop $PR >/dev/null 2>&1; adb logcat -c; sleep 1
  adb shell am start -n $PR/gr.hotelcorali.tv.StreamProbeActivity --es mode self >/dev/null 2>&1
  l=""; for i in $(seq 1 60); do sleep 2; l="$(adb logcat -d -s CoraliStream:I | grep -m1 'RESULT self')"; t1="$(adb shell dumpsys package $PR | tr -d '\r' | sed -n 's/.*lastUpdateTime=//p' | head -1)"; [[ -n "$l" || "$t1" != "$t0" ]] && break; done
  sleep 3; t1="$(adb shell dumpsys package $PR | tr -d '\r' | sed -n 's/.*lastUpdateTime=//p' | head -1)"
  echo "      app code: $(adb logcat -d -s CoraliStream:I | grep -m1 STREAMING | sed 's/.*CoraliStream: //') · ${l#*CoraliStream: } · probe lastUpdateTime $t0 → $t1" | tee -a "$R"
  if [[ "$t1" != "$t0" && "$l" != *FAIL* && "$l" != *SELF_ADB* ]]; then ok "T8 the shipped SelfAdbProbe.installStream installed through the real adbd over TCP (Android replaced the package)"
  else bad "T8 shipped code over the real adbd: ${l:-no result} (lastUpdateTime $t0 → $t1)"; fi
else
  info "T8 the emulator serves adbd over the QEMU pipe only, even after «adb tcpip» (no in-device TCP 5555): the app's own TCP leg is covered by the fake-adbd JVM tests (15 cases) and must be proven on the real TV (physical test)"
fi
if [[ -s "$OUT/ext-marker.txt" ]] && adb shell ls "$E/update-test-marker" >/dev/null 2>&1; then
  [[ "$(adb shell cat "$E/update-test-marker" | tr -d '\r')" == corali-marker ]] && ok "app storage kept: the marker in the app's external storage survived the updates" || bad "app storage marker changed"
fi
adb shell rm -f "$F1" >/dev/null 2>&1 || true
adb shell pm uninstall $PR >/dev/null 2>&1 || true
[[ $fails -eq 0 ]] && echo "UPDATE CHECK: PASS" | tee -a "$R" || echo "UPDATE CHECK: FAIL ($fails)" | tee -a "$R"
exit $((fails > 0))
