#!/usr/bin/env bash
# v207: proves that two UNSIGNED Corali TV APKs differ ONLY in their version: the same entries; every entry except
# AndroidManifest.xml and classes.dex byte-identical; the manifest differs only in versionCode / versionName; the dex
# code differs only where the inlined WakeService.VERSION_CODE constant is loaded.
#   ANDROID_BUILD_TOOLS=… bash android-tv/test/verify-variant.sh <a.apk> <b.apk> <codeA> <codeB>
set -uo pipefail
A="$1"; B="$2"; CA="$3"; CB="$4"; BT="${ANDROID_BUILD_TOOLS:?}"; W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
fails=0; ok() { echo "PASS  $*"; }; bad() { echo "FAIL  $*"; fails=$((fails + 1)); }
unzip -Z1 "$A" | LC_ALL=C sort > "$W/la"; unzip -Z1 "$B" | LC_ALL=C sort > "$W/lb"
diff -q "$W/la" "$W/lb" >/dev/null && ok "same entries ($(wc -l < "$W/la"))" || bad "entries differ: $(diff "$W/la" "$W/lb" | tr '\n' ' ')"
same=0; while read -r e; do
  [[ "$e" == AndroidManifest.xml || "$e" == classes.dex || "$e" == */ ]] && continue
  if [[ "$(unzip -p "$A" "$e" | sha256sum)" == "$(unzip -p "$B" "$e" | sha256sum)" ]]; then same=$((same + 1)); else bad "entry differs: $e"; fi
done < "$W/la"
ok "$same other entries byte-identical (resources, assets)"
"$BT/aapt2" dump badging "$A" > "$W/ba" 2>/dev/null; "$BT/aapt2" dump badging "$B" > "$W/bb" 2>/dev/null
"$BT/aapt2" dump xmltree "$A" --file AndroidManifest.xml > "$W/ma" 2>/dev/null; "$BT/aapt2" dump xmltree "$B" --file AndroidManifest.xml > "$W/mb" 2>/dev/null
md="$(diff "$W/ma" "$W/mb" | grep '^[<>]' | grep -vE 'versionCode|versionName' || true)"
[[ -z "$md" && -s "$W/ma" ]] && ok "manifest: only versionCode / versionName differ ($(diff "$W/ma" "$W/mb" | grep -c '^>') lines)" || bad "manifest differs beyond the version: $md"
diff <(grep -v -E "versionCode|versionName" "$W/ba") <(grep -v -E "versionCode|versionName" "$W/bb") >/dev/null && ok "badging (permissions, features, sdk, launchable) identical apart from the version" || bad "badging differs: $(diff "$W/ba" "$W/bb" | head -5 | tr '\n' ' ')"
unzip -p "$A" classes.dex > "$W/a.dex"; unzip -p "$B" classes.dex > "$W/b.dex"
"$BT/dexdump" -d "$W/a.dex" 2>/dev/null | grep -vE '^\s*(checksum|signature)\s*:|^Processing ' > "$W/da"
"$BT/dexdump" -d "$W/b.dex" 2>/dev/null | grep -vE '^\s*(checksum|signature)\s*:|^Processing ' > "$W/db"
ha="$(printf '%x' "$CA")"; hb="$(printf '%x' "$CB")"
n="$(grep -c "#int $CB // #$hb" "$W/db" || true)"
sed "s|#int $CB // #$hb|#int $CA // #$ha|g" "$W/db" > "$W/db2"
# the instruction bytes of those same loads differ by the literal: compare without the address / hex-bytes column
other="$(diff <(sed -E 's/^[0-9a-f]{6}: [0-9a-f ]+\|/XXXX|/' "$W/da") <(sed -E 's/^[0-9a-f]{6}: [0-9a-f ]+\|/XXXX|/' "$W/db2") | grep '^[<>]' || true)"
[[ -s "$W/da" && "$n" -ge 1 && -z "$other" ]] && ok "dex: identical except $n load(s) of the version constant $CA → $CB" || bad "dex differs beyond the version constant (loads found: $n): $(echo "$other" | head -6 | tr '\n' ' ')"
[[ $fails == 0 ]] && echo "VARIANT CHECK: PASS (only the version differs)" || echo "VARIANT CHECK: FAIL ($fails)"
exit $((fails > 0))
