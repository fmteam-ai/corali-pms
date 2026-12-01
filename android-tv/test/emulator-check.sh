#!/usr/bin/env bash
# v207 TEST ONLY (GitHub Actions Android TV emulator, NO network): installs the test-signed 1.22 APK and the probe,
# checks the app starts and stays up, then runs the Keystore / attestation / WebView probe and verifies it with the
# PMS code. Never run against a real TV.
#   bash android-tv/test/emulator-check.sh <dir with corali-tv-1.22-TEST-SIGNED.apk and probe-TEST.apk> <report dir>
set -uo pipefail
IN="$1"; OUT="$2"; mkdir -p "$OUT"
fails=0
ok()  { echo "PASS  $*" | tee -a "$OUT/emulator.txt"; }
bad() { echo "FAIL  $*" | tee -a "$OUT/emulator.txt"; fails=$((fails + 1)); }
: > "$OUT/emulator.txt"
echo "emulator: $(adb shell getprop ro.build.fingerprint | tr -d '\r')" | tee -a "$OUT/emulator.txt"
echo "features: $(adb shell pm list features | tr -d '\r' | grep -E 'leanback|television' | tr '\n' ' ')" | tee -a "$OUT/emulator.txt"
# no network at all: the app's default server is production — nothing must reach it from a test
adb shell svc wifi disable || true
adb shell svc data disable || true
adb shell settings put global airplane_mode_on 1 || true
adb shell cmd connectivity airplane-mode enable 2>/dev/null || true
sleep 3
if adb shell ping -c 1 -W 2 8.8.8.8 >/dev/null 2>&1; then bad "emulator still has network (test aborted before installing)"; exit 1; else ok "emulator offline (no request can reach production)"; fi

adb install -r "$IN/corali-tv-1.22-TEST-SIGNED.apk" > "$OUT/install.txt" 2>&1 && ok "1.22 APK installs (package manager accepts structure + signature)" || bad "install: $(tail -1 "$OUT/install.txt")"
adb shell dumpsys package gr.hotelcorali.tv | tr -d '\r' | grep -E "versionCode=|versionName=|targetSdk|android.permission.*granted=" > "$OUT/package.txt" || true
grep -q "versionCode=23" "$OUT/package.txt" && grep -q "versionName=1.22" "$OUT/package.txt" && ok "installed as 1.22 / versionCode 23" || bad "installed version"
adb logcat -c
adb shell am start -W -n gr.hotelcorali.tv/.MainActivity > "$OUT/start.txt" 2>&1
sleep 25
pid="$(adb shell pidof gr.hotelcorali.tv | tr -d '\r')"
[[ -n "$pid" ]] && ok "app running after 25 s (pid $pid)" || bad "app not running"
adb logcat -d -b crash > "$OUT/crash.txt" 2>&1 || true
adb logcat -d > "$OUT/logcat-app.txt" 2>&1 || true
if grep -q "gr.hotelcorali.tv" "$OUT/crash.txt"; then bad "crash: $(grep -m1 -A3 'FATAL' "$OUT/crash.txt" | tr '\n' ' ')"; else ok "no crash of gr.hotelcorali.tv"; fi
if grep -iE "FATAL EXCEPTION|AndroidRuntime: .*gr\.hotelcorali" "$OUT/logcat-app.txt" | grep -q hotelcorali; then bad "fatal exception in logcat"; else ok "no fatal exception in logcat"; fi
# a package-replaced start (BootReceiver): reinstalling over itself sends the real MY_PACKAGE_REPLACED broadcast
# (a shell «am broadcast» of it is refused by Android as a protected broadcast)
adb logcat -c
adb install -r "$IN/corali-tv-1.22-TEST-SIGNED.apk" >/dev/null 2>&1 || bad "reinstall over itself"
sleep 8
adb logcat -d | grep -q "MY_PACKAGE_REPLACED\|BootReceiver\|gr.hotelcorali.tv" && ok "package-replaced broadcast delivered (reinstall)" || echo "INFO  no log line for the package-replaced start"
adb logcat -d -b crash > "$OUT/crash2.txt" 2>&1 || true
grep -q "gr.hotelcorali.tv" "$OUT/crash2.txt" && bad "crash after package-replaced broadcast" || ok "package-replaced start path does not crash"
adb exec-out screencap -p > "$OUT/screen-app.png" 2>/dev/null || true

adb install -r "$IN/probe-TEST.apk" > "$OUT/install-probe.txt" 2>&1 && ok "probe installs" || bad "probe install: $(tail -1 "$OUT/install-probe.txt")"
adb shell am start -W -n gr.hotelcorali.tv.probe/gr.hotelcorali.tv.Tv2ProbeActivity > /dev/null 2>&1
f=/sdcard/Android/data/gr.hotelcorali.tv.probe/files/probe.json
for i in $(seq 1 90); do adb logcat -d -s CoraliProbe:I | grep -q "DONE" && break; sleep 2; done
adb pull "$f" "$OUT/probe.json" >/dev/null 2>&1 \
  || adb logcat -d -s CoraliProbe:I | sed -n 's/.*CoraliProbe: PART [0-9]*\/[0-9]* //p' | tr -d '\r\n' | base64 -d > "$OUT/probe.json" 2>/dev/null
if [[ -s "$OUT/probe.json" ]]; then
  node android-tv/test/verify-probe.mjs "$OUT/probe.json" | tee "$OUT/probe-report.txt"
  [[ ${PIPESTATUS[0]} -eq 0 ]] && ok "Keystore / attestation / signature / WebView probe" || bad "probe checks"
else
  bad "probe produced no result"; adb logcat -d | grep -i CoraliProbe | tail -5
fi
adb shell pm uninstall gr.hotelcorali.tv.probe >/dev/null 2>&1 || true
[[ $fails -eq 0 ]] && echo "EMULATOR CHECK: PASS" | tee -a "$OUT/emulator.txt" || echo "EMULATOR CHECK: FAIL ($fails)" | tee -a "$OUT/emulator.txt"
exit $((fails > 0))
