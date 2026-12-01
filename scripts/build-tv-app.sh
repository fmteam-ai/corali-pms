#!/usr/bin/env bash
# Builds the Corali TV app (android-tv/) into public/downloads/corali-tv-<versionName>-build.apk (CORALI_TV_OUT to change; never over a published / pinned file) without Gradle or the Google SDK manager:
# aapt2 + javac + dx + zipalign + apksigner (Debian/Ubuntu: apt install aapt dalvik-exchange zipalign apksigner,
# which provide /usr/lib/android-sdk/build-tools/debian) and an API 30 android.jar.
#
#   ANDROID_JAR=/path/android-30.jar CORALI_TV_KEYSTORE=/path/corali-tv.jks CORALI_TV_KEYSTORE_PASS=… scripts/build-tv-app.sh
#
# Updates must be signed with the same keystore, or Android refuses to install them over the old app. The keystore
# and its password are kept outside the repository.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/android-tv"
BT="${ANDROID_BUILD_TOOLS:-/usr/lib/android-sdk/build-tools/debian}"
: "${ANDROID_JAR:?set ANDROID_JAR to an API 30 android.jar}"
# CORALI_TV_UNSIGNED=1: build and check everything except the signature (a build test; such an APK cannot be
# installed and is named «UNSIGNED»). Otherwise the hotel keystore is required.
UNSIGNED="${CORALI_TV_UNSIGNED:-0}"
VER="$(sed -n 's/.*android:versionName="\([0-9.]*\)".*/\1/p' "$APP/AndroidManifest.xml")"
if [[ "$UNSIGNED" != 1 ]]; then
  : "${CORALI_TV_KEYSTORE:?set CORALI_TV_KEYSTORE to the signing keystore}"
  : "${CORALI_TV_KEYSTORE_PASS:?set CORALI_TV_KEYSTORE_PASS}"
  OUT="${CORALI_TV_OUT:-$ROOT/public/downloads/corali-tv-$VER-build.apk}"
else
  OUT="${CORALI_TV_OUT:-$ROOT/public/downloads/corali-tv-$VER-UNSIGNED-do-not-install.apk}"
fi
# v206: the hotel's approved signing certificate (CN=Corali TV, O=Hotel Corali). An APK signed with any other key
# cannot update the installed app (Android refuses it), so the build stops instead of producing one.
EXPECTED_CERT="cee37ab00d563e521b86b2f1a67ee5da413e4e9169a91906cf349bb3539bdb81"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/gen" "$WORK/classes" "$(dirname "$OUT")"

"$BT/aapt2" compile --dir "$APP/res" -o "$WORK/res.zip"
"$BT/aapt2" link -I "$ANDROID_JAR" --manifest "$APP/AndroidManifest.xml" --java "$WORK/gen" \
  --min-sdk-version 24 --target-sdk-version 30 -o "$WORK/unsigned.apk" "$WORK/res.zip"

find "$APP/src" "$WORK/gen" -name '*.java' > "$WORK/sources.txt"
javac -nowarn --release 8 -encoding UTF-8 -classpath "$ANDROID_JAR" -d "$WORK/classes" @"$WORK/sources.txt"
# d8 (SDK build-tools 30+; dx was removed in 31) or the Debian dx.
if [[ -x "$BT/d8" ]]; then
  find "$WORK/classes" -name '*.class' > "$WORK/classes.txt"
  "$BT/d8" --min-api 24 --release --lib "$ANDROID_JAR" --output "$WORK" @"$WORK/classes.txt"
else
  "$BT/dx" --dex --min-sdk-version=24 --output="$WORK/classes.dex" "$WORK/classes"
fi
(cd "$WORK" && zip -q -j unsigned.apk classes.dex)

"$BT/zipalign" -f -p 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"
if [[ "$UNSIGNED" == 1 ]]; then
  cp "$WORK/aligned.apk" "$OUT"
  cert="(none — UNSIGNED build test, not installable)"
else
  sign_args=(--v4-signing-enabled false --ks "$CORALI_TV_KEYSTORE" --ks-pass env:CORALI_TV_KEYSTORE_PASS)
  [[ -n "${CORALI_TV_KEY_ALIAS:-}" ]] && sign_args+=(--ks-key-alias "$CORALI_TV_KEY_ALIAS")
  [[ -n "${CORALI_TV_KEY_PASS:-}" ]] && sign_args+=(--key-pass env:CORALI_TV_KEY_PASS)
  "$BT/apksigner" sign "${sign_args[@]}" --out "$OUT" "$WORK/aligned.apk"
  certs="$("$BT/apksigner" verify --verbose --print-certs "$OUT")"
  echo "$certs" | grep -E "Verified using|certificate SHA-256|certificate DN" || true
  cert="$(echo "$certs" | sed -n 's/.*certificate SHA-256 digest: //p' | head -1 | tr -d ': ' | tr 'A-F' 'a-f')"
  if [[ "$cert" != "$EXPECTED_CERT" ]]; then rm -f "$OUT"; echo "REFUSED: signed with certificate $cert, not the hotel's $EXPECTED_CERT" >&2; exit 1; fi
fi
badging="$({ "$BT/aapt2" dump badging "$OUT" 2>/dev/null || "$BT/aapt" dump badging "$OUT" 2>/dev/null; } | head -1 || true)"
echo "$badging"
want_code="$(sed -n 's/.*android:versionCode="\([0-9]*\)".*/\1/p' "$APP/AndroidManifest.xml")"
want_name="$(sed -n 's/.*android:versionName="\([^"]*\)".*/\1/p' "$APP/AndroidManifest.xml")"
[[ "$badging" == *"versionCode='$want_code'"* ]] || { rm -f "$OUT"; echo "REFUSED: could not confirm versionCode $want_code in the APK (${badging:-no badging output})" >&2; exit 1; }
# v207 1.24: the version the app reports (WakeService.VERSION_CODE) must be the manifest's versionCode
code_const="$(sed -n 's/.*static final int VERSION_CODE = \([0-9]*\);.*/\1/p' "$APP/src/gr/hotelcorali/tv/WakeService.java")"
[[ "$code_const" == "$want_code" ]] || { rm -f "$OUT"; echo "REFUSED: WakeService.VERSION_CODE=$code_const but the manifest says $want_code" >&2; exit 1; }
(cd "$(dirname "$OUT")" && sha256sum "$(basename "$OUT")" | tee "$(basename "$OUT").sha256")
echo "Built $OUT ($(du -h "$OUT" | cut -f1)) · gr.hotelcorali.tv $want_name (versionCode $want_code) · certificate SHA-256 $cert"
