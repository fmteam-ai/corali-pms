#!/usr/bin/env bash
# v207 TEST ONLY: builds the emulator probe APK (android-tv/test/probe) from the shipped sources + the probe activity.
#   ANDROID_BUILD_TOOLS=… ANDROID_JAR=… bash android-tv/test/build-probe.sh <out.apk>   (unsigned, aligned)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; BT="${ANDROID_BUILD_TOOLS:?}"; : "${ANDROID_JAR:?}"; OUT="$1"
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
# 1.28: the probe's own resources (device_admin.xml, for the Device Owner test)
"$BT/aapt2" compile --dir "$ROOT/android-tv/test/probe/res" -o "$W/pres.zip"
"$BT/aapt2" link -I "$ANDROID_JAR" --manifest "$ROOT/android-tv/test/probe/AndroidManifest.xml" --min-sdk-version 24 --target-sdk-version 30 -o "$W/u.apk" "$W/pres.zip"
# the app's resources are not linked: R is generated for the app package so the shared sources compile
"$BT/aapt2" compile --dir "$ROOT/android-tv/res" -o "$W/res.zip"
"$BT/aapt2" link -I "$ANDROID_JAR" --manifest "$ROOT/android-tv/AndroidManifest.xml" --java "$W/gen" -o "$W/ignored.apk" "$W/res.zip"
mkdir -p "$W/cls"
javac -nowarn --release 8 -encoding UTF-8 -classpath "$ANDROID_JAR" -d "$W/cls" $(find "$ROOT/android-tv/src" "$W/gen" -name '*.java') "$ROOT/android-tv/test/probe/Tv2ProbeActivity.java" "$ROOT/android-tv/test/probe/StreamProbeActivity.java" "$ROOT/android-tv/test/probe/OwnerProbeActivity.java"
"$BT/d8" --min-api 24 --release --lib "$ANDROID_JAR" --output "$W" $(find "$W/cls" -name '*.class')
(cd "$W" && zip -q -j u.apk classes.dex)
# 1.24: optional test APKs as assets (CORALI_PROBE_ASSETS="a.apk b.apk"), read by StreamProbeActivity «precheck»
if [[ -n "${CORALI_PROBE_ASSETS:-}" ]]; then mkdir -p "$W/assets"; for f in $CORALI_PROBE_ASSETS; do cp "$f" "$W/assets/"; done; (cd "$W" && zip -q -0 -r u.apk assets); fi
"$BT/zipalign" -f -p 4 "$W/u.apk" "$OUT"
# 1.28: the separate test-account app (another authenticator: the Device Owner must remove ITS accounts)
if [[ -n "${CORALI_ACCTEST_OUT:-}" ]]; then
  A="$W/acc"; mkdir -p "$A/cls"
  "$BT/aapt2" compile --dir "$ROOT/android-tv/test/acctest/res" -o "$A/res.zip"
  "$BT/aapt2" link -I "$ANDROID_JAR" --manifest "$ROOT/android-tv/test/acctest/AndroidManifest.xml" --min-sdk-version 24 --target-sdk-version 30 -o "$A/u.apk" "$A/res.zip"
  javac -nowarn --release 8 -encoding UTF-8 -classpath "$ANDROID_JAR" -d "$A/cls" "$ROOT"/android-tv/test/acctest/*.java
  "$BT/d8" --min-api 24 --release --lib "$ANDROID_JAR" --output "$A" $(find "$A/cls" -name '*.class')
  (cd "$A" && zip -q -j u.apk classes.dex)
  "$BT/zipalign" -f -p 4 "$A/u.apk" "$CORALI_ACCTEST_OUT"
fi
