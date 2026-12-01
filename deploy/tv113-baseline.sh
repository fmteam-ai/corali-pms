#!/usr/bin/env bash
# Corali TV v207 — READ-ONLY snapshot of a test TV (pilot of the 1.24 / 1.25 update). Run on a laptop with adb, in the
# SAME local network as the TV (the test TV is at the owner's home, not in the hotel). It only READS: getprop, dumpsys, pm list/path, settings get/list, appops get, pidof — no install, no
# setting, no clear, no reboot. Account NAMES are never written (count only).
#
#   bash deploy/tv113-baseline.sh snap <TV-IP> <label>          → ./tv113-<label>-<time>/  (one file per check)
#   bash deploy/tv113-baseline.sh compare <dir-before> <dir-after>   → what changed (expected: only the app's version)
#
# The first «adb connect» from a laptop shows «Allow USB debugging?» ON THE TV — accept it only if you are at the TV.
set -uo pipefail
P=gr.hotelcorali.tv

snap() {
  local ip="$1" label="$2"; local D; D="./tv113-${label}-$(date +%Y%m%dT%H%M%S)"; mkdir -p "$D"
  adb connect "$ip:5555" >/dev/null 2>&1; local S="-s $ip:5555"
  adb $S get-state >/dev/null 2>&1 || { echo "ΣΤΟΠ: η TV $ip δεν απαντά στο adb (έγινε αποδοχή «Allow debugging?» στην TV;)"; exit 1; }
  sh() { adb $S shell "$@" 2>&1 | tr -d '\r'; }
  { for k in ro.product.manufacturer ro.product.model ro.build.fingerprint ro.build.version.release ro.build.version.sdk ro.build.version.security_patch; do echo "$k=$(sh getprop $k)"; done; } > "$D/device.txt"
  sh dumpsys package $P | grep -E "^ *(versionCode|versionName|userId|firstInstallTime|lastUpdateTime|dataDir|flags|pkgFlags)=| signatures=|installerPackageName" | sed 's/^ *//' > "$D/app.txt"
  # the installed APK's signing certificate (pulled to the laptop, nothing changes on the TV)
  local apk; apk="$(sh pm path $P | sed -n 's/^package://p' | head -1)"
  if [[ -n "$apk" ]] && adb $S pull "$apk" "$D/installed.apk" >/dev/null 2>&1; then
    sha256sum "$D/installed.apk" | cut -d' ' -f1 > "$D/installed-apk.sha256"
    { apksigner verify --print-certs "$D/installed.apk" 2>/dev/null || keytool -printcert -jarfile "$D/installed.apk" 2>/dev/null; } | grep -iE "SHA-256|SHA256" | head -2 > "$D/signer.txt"
    rm -f "$D/installed.apk"
  fi
  sh pm list packages | LC_ALL=C sort > "$D/packages.txt"
  sh pm list packages -d | LC_ALL=C sort > "$D/packages-disabled.txt"
  sh pm list packages -3 | LC_ALL=C sort > "$D/packages-3rdparty.txt"
  sh pm list users > "$D/users.txt"
  for ns in global secure system; do sh settings list $ns | LC_ALL=C sort > "$D/settings-$ns.txt"; done
  { for k in hotel_enable hotel_menu_key_lock verifier_verify_adb_installs package_verifier_enable adb_enabled; do echo "$k=$(sh settings get global $k)"; done; } > "$D/hotel-and-verifier.txt"
  echo "accounts=$(sh dumpsys account | grep -c 'Account {')" > "$D/accounts-count.txt"
  sh dumpsys device_policy | grep -iE "admin.*$P|$P.*admin" | head -5 > "$D/device-admin.txt"
  { echo "overlay=$(sh appops get $P SYSTEM_ALERT_WINDOW)"; echo "battery_whitelist=$(sh dumpsys deviceidle whitelist | grep -c $P)"; } > "$D/permissions.txt"
  echo "pid=$(sh pidof $P)" > "$D/running.txt"
  echo "Έτοιμο: $D"; echo "  έκδοση: $(grep -E '^versionCode|^versionName' "$D/app.txt" | tr '\n' ' ')"
  echo "  userId/firstInstall: $(grep -E '^userId|^firstInstallTime' "$D/app.txt" | tr '\n' ' ')"
  echo "  πιστοποιητικό: $(head -1 "$D/signer.txt" 2>/dev/null)"; echo "  $(cat "$D/accounts-count.txt") · χρήστες: $(grep -c UserInfo "$D/users.txt") · $(head -1 "$D/hotel-and-verifier.txt")"
  echo "  Settings/Play Store απενεργοποιημένα (κλείδωμα): $(grep -cE 'com.android.tv.settings|com.android.vending' "$D/packages-disabled.txt")"
}

compare() {
  local A="$1" B="$2" bad=0
  for f in device.txt signer.txt packages.txt packages-disabled.txt packages-3rdparty.txt users.txt settings-global.txt settings-secure.txt settings-system.txt hotel-and-verifier.txt accounts-count.txt device-admin.txt permissions.txt; do
    if diff -q "$A/$f" "$B/$f" >/dev/null 2>&1; then echo "ΙΔΙΟ     $f"; else echo "ΑΛΛΑΞΕ   $f"; diff "$A/$f" "$B/$f" | head -8 | sed 's/^/           /'; bad=$((bad + 1)); fi
  done
  # app.txt: only versionCode / versionName / lastUpdateTime may change
  local other; other="$(diff <(grep -vE '^(versionCode|versionName|lastUpdateTime)=' "$A/app.txt") <(grep -vE '^(versionCode|versionName|lastUpdateTime)=' "$B/app.txt") | grep '^[<>]' || true)"
  [[ -z "$other" ]] && echo "ΙΔΙΟ     app.txt (userId, firstInstallTime, dataDir, υπογραφή) — έκδοση: $(grep ^versionCode "$A/app.txt") → $(grep ^versionCode "$B/app.txt")" || { echo "ΑΛΛΑΞΕ   app.txt: $other"; bad=$((bad + 1)); }
  [[ $bad == 0 ]] && echo "ΑΠΟΤΕΛΕΣΜΑ: μόνο η έκδοση άλλαξε" || echo "ΑΠΟΤΕΛΕΣΜΑ: $bad αλλαγές πέρα από την έκδοση — ΣΤΟΠ, στείλτε τους φακέλους"
}

case "${1:-}" in
  snap) [[ $# == 3 ]] || { echo "usage: $0 snap <TV-IP> <label>"; exit 2; }; snap "$2" "$3" ;;
  compare) [[ $# == 3 ]] || { echo "usage: $0 compare <dir-before> <dir-after>"; exit 2; }; compare "$2" "$3" ;;
  *) echo "usage: $0 snap <TV-IP> <label> | compare <dir-before> <dir-after>"; exit 2 ;;
esac
