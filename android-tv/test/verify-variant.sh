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
ha="$(printf '%x' "$CA")"; hb="$(printf '%x' "$CB")"
# dexdump without the file path, header checksum / signature, addresses / hex bytes and string-pool indexes
norm() { "$BT/dexdump" -d "$1" 2>/dev/null | grep -a -vE "^Opened '|^Processing '|^\s*(checksum|signature)\s*:" | sed -E 's/^[0-9a-f]{6}: [0-9a-f ]+\|/|/; s/(string|type|field|method)@[0-9a-f]+/\1@N/g'; }
norm "$W/a.dex" > "$W/da"; norm "$W/b.dex" > "$W/db"
# the version is a compile-time constant: javac inlines it (int loads, the field's value, and string concatenations
# such as "already 25" / "&v=25"). Every differing line must become identical when the version token alone is put back.
# line by line (same code → same number of lines): every line that differs must become identical when the version
# token is put back IN THAT LINE ONLY, and only on a constant load, the field value or a string constant
la="$(wc -l < "$W/da")"; lb="$(wc -l < "$W/db")"
res="$(paste -d $'\001' "$W/da" "$W/db" | awk -F '\001' -v ca="$CA" -v cb="$CB" -v ha="$ha" -v hb="$hb" '
  $1 != $2 { n++; b = $2;
    if (b ~ /#int |^ *value +: |const-string/) {
      # replace the version token (not a part of a longer number)
      out = ""; s = b; re = "(^|[^0-9])" cb "([^0-9]|$)";
      while (match(s, re)) { pre = substr(s, 1, RSTART - 1); m = substr(s, RSTART, RLENGTH); sub(cb, ca, m); out = out pre m; s = substr(s, RSTART + RLENGTH) }
      b = out s; gsub("#" hb, "#" ha, b) }
    if (b != $1) { bad++; if (bad <= 6) printf "%s ≠ %s | ", $1, $2 } }
  END { printf "\n%d %d\n", n + 0, bad + 0 }')"
n="$(echo "$res" | tail -1 | cut -d' ' -f1)"; badl="$(echo "$res" | tail -1 | cut -d' ' -f2)"
[[ -s "$W/da" && "$la" == "$lb" && "$n" -ge 1 && "$badl" == 0 ]] \
  && ok "dex: same code; $n line(s) differ, each only by the version $CA → $CB (int loads, field value, inlined strings)" \
  || bad "dex differs beyond the version (lines $la/$lb, differing $n, not explained $badl): $(echo "$res" | head -1)"
diff "$W/da" "$W/db" | grep '^[<>]' | cut -c1-160 | sed 's/^/      /' | head -24
[[ $fails == 0 ]] && echo "VARIANT CHECK: PASS (only the version differs)" || echo "VARIANT CHECK: FAIL ($fails)"
exit $((fails > 0))
