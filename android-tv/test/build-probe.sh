#!/usr/bin/env bash
# v207 TEST ONLY: builds the emulator probe APK (android-tv/test/probe) from the shipped sources + the probe activity.
#   ANDROID_BUILD_TOOLS=… ANDROID_JAR=… bash android-tv/test/build-probe.sh <out.apk>   (unsigned, aligned)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; BT="${ANDROID_BUILD_TOOLS:?}"; : "${ANDROID_JAR:?}"; OUT="$1"
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
"$BT/aapt2" link -I "$ANDROID_JAR" --manifest "$ROOT/android-tv/test/probe/AndroidManifest.xml" --min-sdk-version 24 --target-sdk-version 30 -o "$W/u.apk"
# the app's resources are not linked: R is generated for the app package so the shared sources compile
"$BT/aapt2" compile --dir "$ROOT/android-tv/res" -o "$W/res.zip"
"$BT/aapt2" link -I "$ANDROID_JAR" --manifest "$ROOT/android-tv/AndroidManifest.xml" --java "$W/gen" -o "$W/ignored.apk" "$W/res.zip"
mkdir -p "$W/cls"
javac -nowarn --release 8 -encoding UTF-8 -classpath "$ANDROID_JAR" -d "$W/cls" $(find "$ROOT/android-tv/src" "$W/gen" -name '*.java') "$ROOT/android-tv/test/probe/Tv2ProbeActivity.java" "$ROOT/android-tv/test/probe/StreamProbeActivity.java"
"$BT/d8" --min-api 24 --release --lib "$ANDROID_JAR" --output "$W" $(find "$W/cls" -name '*.class')
(cd "$W" && zip -q -j u.apk classes.dex)
# 1.24: optional test APKs as assets (CORALI_PROBE_ASSETS="a.apk b.apk"), read by StreamProbeActivity «precheck»
if [[ -n "${CORALI_PROBE_ASSETS:-}" ]]; then mkdir -p "$W/assets"; for f in $CORALI_PROBE_ASSETS; do cp "$f" "$W/assets/"; done; (cd "$W" && zip -q -0 -r u.apk assets); fi
"$BT/zipalign" -f -p 4 "$W/u.apk" "$OUT"
