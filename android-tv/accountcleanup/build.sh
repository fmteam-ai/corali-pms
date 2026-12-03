#!/usr/bin/env bash
# Builds the Corali TV account-cleanup instrumentation APK (unsigned, aligned). Development only.
#   ANDROID_BUILD_TOOLS=… ANDROID_JAR=… bash android-tv/accountcleanup/build.sh <out.apk>
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"; BT="${ANDROID_BUILD_TOOLS:?}"; : "${ANDROID_JAR:?}"; OUT="$1"
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
"$BT/aapt2" link -I "$ANDROID_JAR" --manifest "$D/AndroidManifest.xml" --min-sdk-version 26 --target-sdk-version 30 -o "$W/u.apk"
mkdir -p "$W/cls"
javac -nowarn --release 8 -encoding UTF-8 -classpath "$ANDROID_JAR" -d "$W/cls" $(find "$D/src" -name '*.java')
"$BT/d8" --min-api 26 --release --lib "$ANDROID_JAR" --output "$W" $(find "$W/cls" -name '*.class')
(cd "$W" && zip -q -j u.apk classes.dex)
"$BT/zipalign" -f -p 4 "$W/u.apk" "$OUT"
