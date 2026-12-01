#!/usr/bin/env bash
# v207: a copy of the Corali TV source that differs from android-tv/ ONLY in its version — android:versionCode,
# android:versionName and WakeService.VERSION_CODE (the version the app reports). Used for the 1.25 TEST update of 1.24
# (pilot) and for the emulator update tests. Nothing else is touched (android-tv/test/verify-variant.sh proves it on
# the built APKs).
#   bash scripts/make-tv-version-variant.sh <empty out dir> <versionCode> <versionName>
#   then: bash <out dir>/scripts/build-tv-app.sh   (same environment variables as scripts/build-tv-app.sh)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; OUT="$1"; CODE="$2"; NAME="$3"
[[ "$CODE" =~ ^[1-9][0-9]{0,5}$ && "$NAME" =~ ^[0-9]+\.[0-9]+$ ]] || { echo "usage: <out> <versionCode> <versionName x.y>" >&2; exit 2; }
[[ ! -e "$OUT" || -z "$(ls -A "$OUT")" ]] || { echo "REFUSED: $OUT is not empty" >&2; exit 2; }
mkdir -p "$OUT/scripts"; cp -r "$ROOT/android-tv" "$OUT/"; cp "$ROOT/scripts/build-tv-app.sh" "$OUT/scripts/"
M="$OUT/android-tv/AndroidManifest.xml"; W="$OUT/android-tv/src/gr/hotelcorali/tv/WakeService.java"
old_code="$(sed -n 's/.*android:versionCode="\([0-9]*\)".*/\1/p' "$M")"; old_name="$(sed -n 's/.*android:versionName="\([^"]*\)".*/\1/p' "$M")"
sed -i "s/android:versionCode=\"$old_code\"/android:versionCode=\"$CODE\"/; s/android:versionName=\"$old_name\"/android:versionName=\"$NAME\"/" "$M"
sed -i "s/static final int VERSION_CODE = $old_code;/static final int VERSION_CODE = $CODE;/" "$W"
# exactly these three lines differ from the source
n="$(diff -r "$ROOT/android-tv" "$OUT/android-tv" | grep -c '^>' || true)"
[[ "$n" == 3 ]] || { echo "REFUSED: expected 3 changed lines, got $n" >&2; diff -r "$ROOT/android-tv" "$OUT/android-tv" >&2; exit 1; }
echo "variant: versionCode $old_code → $CODE, versionName $old_name → $NAME (3 lines; nothing else changed)"
