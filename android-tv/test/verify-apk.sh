#!/usr/bin/env bash
# v207 TEST ONLY: static verification of a Corali TV APK (structure, manifest, identity, permissions, signature,
# secrets, debug flags). Prints a report; exits 1 on any FAIL.
#   ANDROID_BUILD_TOOLS=… bash android-tv/test/verify-apk.sh <apk> <expected versionCode> <expected versionName>
set -uo pipefail
APK="$1"; WANT_CODE="$2"; WANT_NAME="$3"
BT="${ANDROID_BUILD_TOOLS:?}"
HOTEL_CERT="cee37ab00d563e521b86b2f1a67ee5da413e4e9169a91906cf349bb3539bdb81"
fails=0
ok()  { echo "PASS  $*"; }
bad() { echo "FAIL  $*"; fails=$((fails + 1)); }

badging="$("$BT/aapt2" dump badging "$APK" 2>&1)"
echo "$badging" | head -1
[[ "$badging" == *"package: name='gr.hotelcorali.tv'"* ]] && ok "package identity gr.hotelcorali.tv" || bad "package identity"
[[ "$badging" == *"versionCode='$WANT_CODE'"* ]] && ok "versionCode $WANT_CODE" || bad "versionCode (want $WANT_CODE)"
[[ "$badging" == *"versionName='$WANT_NAME'"* ]] && ok "versionName $WANT_NAME" || bad "versionName (want $WANT_NAME)"
grep -q "sdkVersion:'24'" <<<"$badging" && ok "minSdk 24 (Android 7.0+)" || bad "minSdk"
grep -q "targetSdkVersion:'30'" <<<"$badging" && ok "targetSdk 30 (Android 11)" || bad "targetSdk"
grep -q "leanback-launchable-activity" <<<"$badging" && ok "Android TV launcher entry (leanback)" || bad "no leanback launcher"

perms="$("$BT/aapt2" dump permissions "$APK" 2>&1 | sed -n "s/.*permission: \(name='\)\{0,1\}\([A-Za-z0-9_.]*\).*/\2/p" | grep -v '^$' | sort -u)"
allowed="android.permission.ACCESS_NETWORK_STATE android.permission.ACCESS_WIFI_STATE android.permission.BLUETOOTH android.permission.CHANGE_WIFI_STATE android.permission.FOREGROUND_SERVICE android.permission.INTERNET android.permission.RECEIVE_BOOT_COMPLETED android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS android.permission.SYSTEM_ALERT_WINDOW android.permission.WAKE_LOCK gr.hotelcorali.tv.permission.ACCOUNT_CLEANUP"
echo "permissions: $(echo $perms)"
grep -q "android.permission.INTERNET" <<<"$perms" || bad "permission list could not be read"
extra=""; for p in $perms; do [[ " $allowed " == *" $p "* ]] || extra="$extra $p"; done
[[ -z "$extra" ]] && ok "permissions = the approved 1.21 set (no new permission)" || bad "unexpected permissions:$extra"

xml="$("$BT/aapt2" dump xmltree --file AndroidManifest.xml "$APK" 2>&1)"
grep -q "debuggable" <<<"$xml" && bad "android:debuggable present" || ok "not debuggable"
# v207 development: the account-cleanup provider — signature permission only, and no test-only receiver in this APK
perm_block="$(awk '/E: permission/{f=1} f&&/E: (uses-permission|application|queries)/{f=0} f' <<<"$xml")"
pl="$(grep 'protectionLevel' <<<"$perm_block" | head -1 | sed 's/.*=//; s/^(type [^)]*)//')"
grep -q 'ACCOUNT_CLEANUP' <<<"$perm_block" && [[ "$pl" =~ ^(2|0x0*2)$ ]] && ok "ACCOUNT_CLEANUP is a signature permission (same key only)" || bad "ACCOUNT_CLEANUP permission not signature-level"
prov="$(awk '/E: provider/{f=1;print;next} f&&/E: (activity|service|receiver|provider)/{f=0} f' <<<"$xml")"
grep -q 'gr.hotelcorali.tv.cleanup' <<<"$prov" && grep -q 'permission.*gr.hotelcorali.tv.permission.ACCOUNT_CLEANUP' <<<"$prov" && ok "CleanupProvider requires ACCOUNT_CLEANUP" || bad "CleanupProvider not protected"
grep -q 'TestRunReceiver' <<<"$xml" && bad "test-only receiver inside this APK" || ok "no test-only component"
grep -q "testOnly" <<<"$xml" && bad "android:testOnly present" || ok "no testOnly flag"
grep -A0 "allowBackup" <<<"$xml" | grep -q "=false\|=0x0\|(type 0x12)0x0" && ok "allowBackup=false" || bad "allowBackup not false"
grep -A0 "usesCleartextTraffic" <<<"$xml" | grep -q "=false\|=0x0\|(type 0x12)0x0" && ok "usesCleartextTraffic=false (HTTPS only)" || bad "cleartext not disabled"
grep -q "networkSecurityConfig" <<<"$xml" && bad "networkSecurityConfig present (could trust user CAs)" || ok "no networkSecurityConfig (system CAs only)"

listing="$(unzip -Z1 "$APK")"
if grep -Eiq '\.(jks|keystore|bks|p12|pfx|pem|key|env)$|(^|/)\.env' <<<"$listing"; then bad "key / env file inside the APK"; else ok "no keystore / key / env files inside"; fi
dex="$(unzip -p "$APK" 'classes*.dex' | strings -n 6)"
if grep -Eq 'BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|github_pat_|sk_live_|sk_test_|xox[abp]-|AIza[0-9A-Za-z_-]{35}|SESSION_SECRET|CRON_SECRET|PMS_DOCUMENT_KEY|DATABASE_URL|postgres://' <<<"$dex"; then
  bad "secret-like string in the code"; grep -Eo 'BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{4}|ghp_|github_pat_|sk_live_|sk_test_|xox[abp]-|AIza|SESSION_SECRET|CRON_SECRET|PMS_DOCUMENT_KEY|DATABASE_URL|postgres://' <<<"$dex" | sort -u
else ok "no secret-like strings (keys, tokens, PMS secrets, DB URLs) in the code"; fi
grep -q "setWebContentsDebuggingEnabled" <<<"$dex" && bad "WebView remote debugging enabled in code" || ok "WebView remote debugging not enabled"
echo "https hosts in the code: $(grep -Eo 'https://[A-Za-z0-9.-]+' <<<"$dex" | sort -u | tr '\n' ' ')"

sig="$("$BT/apksigner" verify --verbose --print-certs "$APK" 2>&1)"
if grep -q "^Verifies" <<<"$sig"; then
  cert="$(sed -n 's/.*certificate SHA-256 digest: //p' <<<"$sig" | head -1 | tr -d ': ' | tr 'A-F' 'a-f')"
  echo "$sig" | grep -E "Verified using|certificate DN|certificate SHA-256"
  if [[ "$cert" == "$HOTEL_CERT" ]]; then bad "signed with the HOTEL production key (not allowed for this test artifact)"; else ok "signed with an ephemeral TEST key (cannot update the hotel's installed app)"; fi
elif [[ "$APK" == *UNSIGNED* ]]; then
  echo "signature: none (unsigned build test)"
else
  bad "signature does not verify: $(tail -1 <<<"$sig")"
fi
echo "APK SHA-256: $(sha256sum "$APK" | cut -d' ' -f1)  size $(stat -c %s "$APK") bytes  dex $(unzip -l "$APK" | grep -c 'classes.*\.dex') file(s)"
[[ $fails -eq 0 ]] && echo "APK VERIFY: PASS" || echo "APK VERIFY: FAIL ($fails)"
exit $((fails > 0))
