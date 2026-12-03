#!/usr/bin/env bash
# TEST ONLY (CI emulator): a copy of the Corali TV source that differs from android-tv/ ONLY by the test receiver
# (TestRunReceiver.java + its manifest entry, shell-only via android.permission.DUMP). Never for a TV.
#   bash android-tv/test/accountcleanup/make-test-variant.sh <empty out dir>
#   then: bash <out dir>/scripts/build-tv-app.sh   (same environment variables as scripts/build-tv-app.sh)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"; OUT="$1"
[[ ! -e "$OUT" || -z "$(ls -A "$OUT")" ]] || { echo "REFUSED: $OUT is not empty" >&2; exit 2; }
mkdir -p "$OUT/scripts"; cp -r "$ROOT/android-tv" "$OUT/"; cp "$ROOT/scripts/build-tv-app.sh" "$OUT/scripts/"
rm -rf "$OUT/android-tv/test" "$OUT/android-tv/accountcleanup"
cp "$ROOT/android-tv/test/accountcleanup/TestRunReceiver.java" "$OUT/android-tv/src/gr/hotelcorali/tv/"
M="$OUT/android-tv/AndroidManifest.xml"
python3 - "$M" <<'PY'
import sys; p=sys.argv[1]; s=open(p).read()
i=s.rindex('    </application>')
s=s[:i]+'        <receiver android:name=".TestRunReceiver" android:exported="true" android:permission="android.permission.DUMP" />\n'+s[i:]
open(p,'w').write(s)
PY
n="$(diff -r "$ROOT/android-tv/AndroidManifest.xml" "$M" | grep -c '^>' || true)"
[[ "$n" == 1 ]] || { echo "REFUSED: expected 1 manifest line, got $n" >&2; exit 1; }
echo "test variant: + TestRunReceiver (shell-only) — nothing else changed"
