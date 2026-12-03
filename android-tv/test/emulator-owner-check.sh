#!/usr/bin/env bash
# 1.28 TEST ONLY (GitHub Actions Android TV emulator, NO network): Corali TV as DEVICE OWNER removes the guest's
# accounts at check-out — the SHIPPED AccountCleaner, run by the probe (same sources) as Device Owner, against accounts
# of ANOTHER app (acctest, standing in for Google's authenticator). Runs after emulator-update-check.sh (which removes its
# test users). Never run against a real TV.
#   O1 not Device Owner → NOT_DEVICE_OWNER, nothing removed
#   O2 dpm set-device-owner (no accounts, one user) accepted
#   O3 the dump and the app's view disagree → REFUSED_VIEW_MISMATCH, nothing removed
#   O4 a baseline hotel account not seen → REFUSED_HOTEL_ACCOUNT_NOT_SEEN, nothing removed
#   O5 the two guest accounts removed, the hotel account kept (independent read: dumpsys account)
#   O6 again → NONE · O7 release (clearDeviceOwnerApp) → no longer Device Owner
#   O8 the real Corali TV accepted as Device Owner and still running without a crash
#   bash android-tv/test/emulator-owner-check.sh <dir with probe-TEST.apk, acctest-TEST.apk, corali-tv-TEST-SIGNED.apk> <report dir>
set -uo pipefail
IN="$1"; OUT="$2"; mkdir -p "$OUT"; R="$OUT/owner.txt"; : > "$R"
fails=0
ok()   { echo "PASS  $*" | tee -a "$R"; }
bad()  { echo "FAIL  $*" | tee -a "$R"; fails=$((fails + 1)); }
info() { echo "INFO  $*" | tee -a "$R"; }
PR=gr.hotelcorali.tv.probe; AT=gr.hotelcorali.acctest; T=gr.hotelcorali.acctest
# name|type hashes of every account (as PrivacyParse.accountHashes), sorted, comma separated
hashes() { adb shell dumpsys account | tr -d '\r' | node -e '
  const c=require("crypto"); const s=require("fs").readFileSync(0,"utf8"); const set=new Set();
  for (const m of s.matchAll(/Account \{name=(.+?), type=([^}\s]+)\}/g)) set.add(c.createHash("sha256").update(m[1]+"|"+m[2]).digest("hex"));
  process.stdout.write([...set].sort().join(","));'; }
h() { printf '%s' "$1|$T" | sha256sum | cut -d' ' -f1; }
count() { local x; x="$(hashes)"; [[ -z "$x" ]] && echo 0 || echo "$x" | tr ',' '\n' | wc -l; }
add() { adb logcat -c; adb shell am start -W -n $AT/.AccTestActivity -e names "$1" >/dev/null 2>&1
  for i in $(seq 1 20); do adb logcat -d -s CoraliAccTest:I | grep -q RESULT && break; sleep 1; done
  adb logcat -d -s CoraliAccTest:I | grep -o 'RESULT.*' | tail -1; }
owner() { adb logcat -c; adb shell am start -W -n $PR/gr.hotelcorali.tv.OwnerProbeActivity "$@" >/dev/null 2>&1
  for i in $(seq 1 60); do adb logcat -d -s CoraliOwner:I | grep -q RESULT && break; sleep 1; done
  adb logcat -d -s CoraliOwner:I | grep -o 'RESULT.*' | tail -1 | tr -d '\r'; }
HOTEL="hotel@corali.test"; G1="guest@corali.test"; G2="guest2@corali.test"
HH="$(h "$HOTEL")"

users="$(adb shell pm list users | tr -d '\r' | grep -c 'UserInfo{')"
[[ "$users" == 1 ]] && ok "O0 one Android user" || bad "O0 users: $users (the Device Owner needs one)"
[[ "$(count)" == 0 ]] && ok "O0 no account on the emulator" || bad "O0 accounts already present: $(count)"
adb install -r "$IN/probe-TEST.apk" >/dev/null 2>&1 && ok "probe installed" || bad "probe install"
adb install -r "$IN/acctest-TEST.apk" >/dev/null 2>&1 && ok "acctest installed (another app's authenticator)" || bad "acctest install"

# O1 — not Device Owner: nothing removed
a="$(add "$HOTEL,$G1")"; [[ "$a" == "RESULT added=2" && "$(count)" == 2 ]] && ok "O1 test accounts added: hotel + guest ($a)" || bad "O1 add: $a / $(count)"
o="$(owner --es op remove --es hotel "$HH" --es dump "$(hashes)")"; echo "      O1 $o" | tee -a "$R"
[[ "$o" == *"owner=false NOT_DEVICE_OWNER removed=0"* && "$(count)" == 2 ]] && ok "O1 not Device Owner → NOT_DEVICE_OWNER, both accounts still there" || bad "O1: $o / $(count)"
adb shell pm uninstall $AT >/dev/null 2>&1
for i in $(seq 1 10); do [[ "$(count)" == 0 ]] && break; sleep 1; done
[[ "$(count)" == 0 ]] && ok "O1 accounts gone with their app (needed before set-device-owner)" || bad "O1 accounts still there: $(count)"

# O2 — Device Owner (probe's copy of the shipped ScreenAdmin)
d="$(adb shell dpm set-device-owner $PR/gr.hotelcorali.tv.ScreenAdmin 2>&1 | tr -d '\r')"; echo "      O2 $d" | tee -a "$R"
o="$(owner --es op state)"
[[ "$d" == *Success* && "$o" == *"owner=true"* ]] && ok "O2 dpm set-device-owner accepted; the shipped deviceOwner() reads true" || bad "O2: $d / $o"
adb install -r "$IN/acctest-TEST.apk" >/dev/null 2>&1
a="$(add "$HOTEL,$G1,$G2")"; [[ "$(count)" == 3 ]] && ok "O2 accounts: hotel + 2 guests ($a)" || bad "O2 add: $a / $(count)"
ALL="$(hashes)"

# O3 — the dump misses an account the app sees
PART="$(printf '%s\n' "$HH" "$(h "$G1")" | sort | paste -sd,)"
o="$(owner --es op remove --es hotel "$HH" --es dump "$PART")"; echo "      O3 $o" | tee -a "$R"
[[ "$o" == *"REFUSED_VIEW_MISMATCH removed=0"* && "$(count)" == 3 ]] && ok "O3 views disagree → nothing removed (3 accounts)" || bad "O3: $o / $(count)"
# O4 — a hotel account of the baseline is not seen
o="$(owner --es op remove --es hotel "$(h other-hotel@corali.test)" --es dump "$ALL")"; echo "      O4 $o" | tee -a "$R"
[[ "$o" == *"REFUSED_HOTEL_ACCOUNT_NOT_SEEN removed=0"* && "$(count)" == 3 ]] && ok "O4 hotel account not seen → nothing removed (3 accounts)" || bad "O4: $o / $(count)"
# O5 — the guest accounts removed, the hotel's kept
o="$(owner --es op remove --es hotel "$HH" --es dump "$ALL")"; echo "      O5 $o" | tee -a "$R"
after="$(hashes)"
[[ "$o" == *"DONE removed=2 failed=0"* ]] && ok "O5 the shipped AccountCleaner: DONE, 2 removed" || bad "O5: $o"
[[ "$after" == "$HH" ]] && ok "O5 independent read (dumpsys account): only the hotel account is left" || bad "O5 accounts after: $after (hotel $HH)"
# O6 — nothing left to do
o="$(owner --es op remove --es hotel "$HH" --es dump "$(hashes)")"; echo "      O6 $o" | tee -a "$R"
[[ "$o" == *"NONE removed=0"* && "$(hashes)" == "$HH" ]] && ok "O6 again: NONE, hotel account kept" || bad "O6: $o"
# O7 — the way back
o="$(owner --es op release)"; echo "      O7 $o" | tee -a "$R"
[[ "$o" == *"owner=false released=true"* ]] && ok "O7 release: no longer Device Owner (clearDeviceOwnerApp)" || bad "O7: $o"
adb shell dumpsys device_policy 2>/dev/null | tr -d '\r' | grep -q "$PR" && info "O7 probe still listed in device_policy (as plain admin)" || true

# O8 — the real app as Device Owner
adb shell pm uninstall $AT >/dev/null 2>&1; adb shell pm uninstall $PR >/dev/null 2>&1
for i in $(seq 1 10); do [[ "$(count)" == 0 ]] && break; sleep 1; done
d="$(adb shell dpm set-device-owner gr.hotelcorali.tv/.ScreenAdmin 2>&1 | tr -d '\r')"; echo "      O8 $d" | tee -a "$R"
[[ "$d" == *Success* ]] && ok "O8 Corali TV accepted as Device Owner (its manifest's ScreenAdmin)" || bad "O8 set-device-owner: $d"
adb logcat -c
adb shell am start -W -n gr.hotelcorali.tv/.MainActivity >/dev/null 2>&1; sleep 15
[[ -n "$(adb shell pidof gr.hotelcorali.tv | tr -d '\r')" ]] && ok "O8 Corali TV running as Device Owner" || bad "O8 app not running"
adb logcat -d -b crash 2>/dev/null | grep -q gr.hotelcorali.tv && bad "O8 crash as Device Owner" || ok "O8 no crash as Device Owner"
[[ $fails -eq 0 ]] && echo "OWNER CHECK: PASS" | tee -a "$R" || echo "OWNER CHECK: FAIL ($fails)" | tee -a "$R"
exit $((fails > 0))
