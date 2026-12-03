#!/usr/bin/env bash
# v207 certification gate 1 — TEST ONLY (CI Google TV emulator API 34, TWO DISPOSABLE Google accounts from CI secrets).
# Never against a real TV, never the hotel's real account. Started by hand (workflow_dispatch) when the owner can
# approve Google's sign-in on the disposable accounts' phone (number match, posted on a test issue): the approved
# authentication procedure — no backup codes, no security setting changed.
#
# The FINAL integrated engine end to end, on Google TV with real Google accounts:
#   E1 disposable account 1 signs in first = the «hotel» account (stand-in), saved in the baseline (protected)
#   E2 disposable account 2 signs in second = the departed «guest»
#   E3 network OFF and the production name unresolvable BEFORE any Corali APK is installed
#   E4 the SHIPPED AccountCleanup step (runner JVM, the TV's ADB protocol + allow-list) → the cleanup component (same
#      TEST key) → the SHIPPED CleanupProvider (test variant) → Google TV's own Settings + launcher confirmation
#      → fresh-read verification → Settings locked again. PMS simulated (registry stub: baseline = HOTEL, rest GUEST).
#   E5 the guest's Google account gone, the hotel's Google account kept, Settings locked, no reset / offline mode
#   E6 a repeated job touches nothing (NONE)
#   E7 Corali APKs removed, network back ON → Android VALIDATES the internet; the hotel account still there
#   bash emulator-google-final-engine.sh <dir with corali-tv-ACCTTEST.apk, accountcleanup-TEST.apk, poc.apk> <report dir>
set -uo pipefail
IN="$1"; OUT="$2"; mkdir -p "$OUT"; R="$OUT/google-final-engine.txt"; : > "$R"
SRC="$(cd "$(dirname "$0")/../.." && pwd)"
E="${CORALI_POC_GOOGLE_EMAIL:-}"; PW="${CORALI_POC_GOOGLE_PASSWORD:-}"; E2="${CORALI_POC_GOOGLE_EMAIL2:-}"; PW2="${CORALI_POC_GOOGLE_PASSWORD2:-}"
fails=0
ok()   { echo "PASS  $*" | tee -a "$R"; }
bad()  { echo "FAIL  $*" | tee -a "$R"; fails=$((fails + 1)); }
info() { echo "INFO  $*" | tee -a "$R"; }
end()  { [[ $fails == 0 ]] && echo "GOOGLE FINAL ENGINE E2E: PASS" | tee -a "$R" || echo "GOOGLE FINAL ENGINE E2E: FAIL ($fails)" | tee -a "$R"; exit $((fails > 0)); }
[[ -n "$E" && -n "$PW" && -n "$E2" && -n "$PW2" ]] || { info "two disposable accounts are needed (CORALI_POC_GOOGLE_EMAIL/PASSWORD and …2): not run"; echo "GOOGLE FINAL ENGINE E2E: NOT RUN" | tee -a "$R"; exit 0; }
S=com.android.tv.settings; INST=gr.hotelcorali.accountpoc/.AccountUiPoc
ready() { timeout 120 adb wait-for-device >/dev/null 2>&1; for i in $(seq 1 60); do [[ "$(adb shell echo ok 2>/dev/null | tr -d '\r')" == ok ]] && adb shell pm path android 2>/dev/null | grep -q '^package:' && adb shell dumpsys account 2>/dev/null | grep -q 'Accounts:' && return 0; adb reconnect offline >/dev/null 2>&1; sleep 2; done; return 1; }
sh0() { adb shell "$@" 2>&1 | tr -d '\r'; }
q() { local a out=""; for a in "$@"; do out+="'${a//\'/\'\\\'\'}' "; done; printf '%s' "$out"; }
ntype() { ready >/dev/null; adb shell dumpsys account 2>/dev/null | tr -d '\r' | awk '/^User UserInfo\{0:/{u=1;next} /^User UserInfo\{/{u=0} u&&!d&&/^ *Accounts:/{a=1;next} a&&/^ *Account \{/{print;next} a{a=0;d=1}' | grep -c "type=$1}"; }
hashes() { ready >/dev/null; adb shell dumpsys account 2>/dev/null | tr -d '\r' | awk '/^User UserInfo\{0:/{u=1;next} /^User UserInfo\{/{u=0} u&&!d&&/^ *Accounts:/{a=1;next} a&&/^ *Account \{/{print;next} a{a=0;d=1}' | grep -o 'Account {name=[^}]*}' | sed -E 's/Account \{name=(.*), type=([^ }]*)\}/\1|\2/' | while IFS= read -r l; do printf '%s' "$l" | sha256sum | cut -c1-64; done | sort; }
locked() { ready >/dev/null; sh0 pm list packages -d --user 0 | grep -qx "package:$S"; }
net() { sh0 dumpsys connectivity | grep "NetworkAgentInfo{" | grep -q "IS_VALIDATED" && echo VALIDATED || echo NOT_VALIDATED; }
inst() { local tag="$1"; shift; local o; ready; o="$(timeout 600 adb shell "am instrument -w $(q "$@") $INST" 2>&1 | tr -d '\r')"; { echo "---- $tag"; echo "$o"; } >> "$OUT/instrument-log.txt"; echo "$o" | grep -E '^INSTRUMENTATION_RESULT: result=' | tail -1 | sed -e 's/^INSTRUMENTATION_RESULT: //' -e 's/^result=//'; }
# Google's one-time number for the owner's phone (the disposable accounts' 2-step verification): job log + test issue
ISSUE=""
post_number() {
  echo "VERIFY NUMBER ON THE TV SCREEN: $1" | tee -a "$R" >&2
  [[ -n "${GH_TOKEN:-}" && -n "${GITHUB_REPOSITORY:-}" ]] || return 0
  [[ -n "$ISSUE" ]] || ISSUE="$(gh issue create -R "$GITHUB_REPOSITORY" -t "Corali TV E2E — Google verification number (test, automatic)" -b "Automatic, emulator test only (disposable accounts). Tap the same number on the phone. Closed by the job." 2>/dev/null | grep -oE '[0-9]+$')"
  [[ -n "$ISSUE" ]] && gh issue comment "$ISSUE" -R "$GITHUB_REPOSITORY" -b "VERIFY NUMBER: $1" >/dev/null 2>&1
}
signin() {
  local tag="$1" res="" line i; shift
  for i in 1 2 3; do
    ready; res=""
    while IFS= read -r line; do
      line="${line%$'\r'}"; echo "$line" >> "$OUT/instrument-log.txt"
      [[ "$line" =~ ^INSTRUMENTATION_STATUS:\ verify_number=([0-9]{1,3})$ ]] && post_number "${BASH_REMATCH[1]}"
      [[ "$line" =~ ^INSTRUMENTATION_STATUS:\ verify_tapyes=1$ ]] && post_number "TAPYES"
      [[ "$line" =~ ^INSTRUMENTATION_RESULT:\ result=(.*)$ ]] && res="${BASH_REMATCH[1]}"
    done < <(timeout 900 adb shell "am instrument -w $(q -e mode signin -e email "$1" -e password "$2") $INST" 2>&1)
    info "$tag sign-in (try $i): ${res:-no result}"; [[ -n "$res" ]] && return 0; sleep 10
  done
}

echo "emulator: $(sh0 getprop ro.build.fingerprint) · sdk $(sh0 getprop ro.build.version.sdk)" | tee -a "$R"
adb wait-for-device; for i in $(seq 1 90); do [[ "$(sh0 getprop sys.boot_completed)" == 1 ]] && break; sleep 2; done
ready || info "system services slow"
sh0 pm path "$S" | grep -q TwoPanel || { bad "not a Google TV image (no two-panel Settings)"; end; }
for i in 1 2 3 4 5; do adb install -r "$IN/poc.apk" >/dev/null 2>&1 && break; sleep 5; done
sh0 pm path gr.hotelcorali.accountpoc | grep -q '^package:' || { bad "fixture app did not install"; end; }

# E1 / E2 the two disposable Google accounts (the fixture app drives Google's own «Add account» flow)
echo "---- E1" >> "$OUT/instrument-log.txt"; signin E1 "$E" "$PW"
[[ "$(ntype com.google)" == 1 ]] && ok "E1 disposable account 1 = the «hotel» Google account (stand-in), the TV's main account" || { bad "E1 sign-in failed (google=$(ntype com.google))"; end; }
BASE="$(hashes | paste -sd, -)"; HOTEL_H="$BASE"
info "baseline (protected): $(echo "$BASE" | tr ',' '\n' | grep -c .) account(s)"
echo "---- E2" >> "$OUT/instrument-log.txt"; signin E2 "$E2" "$PW2"
[[ -n "$ISSUE" ]] && gh issue close "$ISSUE" -R "$GITHUB_REPOSITORY" >/dev/null 2>&1
[[ "$(ntype com.google)" == 2 ]] && ok "E2 disposable account 2 = the departed guest's Google account (second account)" || { bad "E2 sign-in failed (google=$(ntype com.google))"; end; }
info "internet with both accounts: $(net)"

# E3 offline BEFORE any Corali APK: the app's default server is production — nothing may reach it from a test
adb shell svc wifi disable >/dev/null 2>&1; adb shell cmd wifi set-wifi-enabled disabled >/dev/null 2>&1; adb shell svc data disable >/dev/null 2>&1
adb shell cmd connectivity airplane-mode enable >/dev/null 2>&1; sleep 8; ready >/dev/null
dns="$(adb shell ping -c 1 -W 2 booking.hotelcorali.gr 2>&1 | tr -d '\r')"
if [[ "$(net)" == NOT_VALIDATED && ( "$dns" == *"unknown host"* || "$dns" == *"bad address"* || "$dns" == *"Network is unreachable"* ) ]]; then ok "E3 network off: no validated network, the production name does not resolve — Corali APKs installed only now"
else bad "E3 network still up ($(net) · $dns): stopped before installing Corali APKs"; end; fi
for f in corali-tv-ACCTTEST.apk accountcleanup-TEST.apk; do for i in 1 2 3 4 5; do adb install -r "$IN/$f" >/dev/null 2>&1 && break; sleep 5; done; done
sh0 pm path gr.hotelcorali.tv | grep -q '^package:' && sh0 pm path gr.hotelcorali.tv.accountcleanup | grep -q '^package:' || { bad "Corali test APKs did not install"; end; }
adb shell pm disable-user --user 0 $S >/dev/null 2>&1; locked && ok "Settings locked (as on a hotel TV)" || bad "could not lock Settings"

# E4 the shipped step
HK="$OUT/hostkey"; HC="$OUT/hostcls"; mkdir -p "$HK" "$HC"; J="${ANDROID_JAR:?}"
openssl pkcs8 -topk8 -nocrypt -in "$HOME/.android/adbkey" -outform DER -out "$HK/corali_self_adb.pk8" 2>/dev/null \
  && javac -nowarn --release 8 -encoding UTF-8 -cp "$J" -d "$HC" "$SRC/src/gr/hotelcorali/tv/PrivacyParse.java" "$SRC/src/gr/hotelcorali/tv/SelfAdbProbe.java" "$SRC/src/gr/hotelcorali/tv/LockUsers.java" "$SRC/src/gr/hotelcorali/tv/LockWatch.java" "$SRC/src/gr/hotelcorali/tv/AccountCleanup.java" "$SRC/test/HostAccountTest.java" 2>"$OUT/javac.txt" \
  || { bad "could not prepare the host run: $(head -3 "$OUT/javac.txt")"; end; }
ha() { ready >/dev/null; adb kill-server >/dev/null 2>&1; sleep 2; timeout 1500 java -cp "$HC:$J" gr.hotelcorali.tv.HostAccountTest "$HK" 5555 "$BASE" "$@" > "$OUT/last-run.txt" 2>&1; adb start-server >/dev/null 2>&1; ready >/dev/null; sleep 3
  { echo "---- run $*"; cat "$OUT/last-run.txt"; } >> "$OUT/runs-log.txt"; grep '^ACCOUNTS' "$OUT/last-run.txt" | tail -1; }
PK0="$(sh0 pm list packages -e --user 0 | sort)"; HOME0="$(sh0 cmd package resolve-activity --brief -c android.intent.category.HOME -a android.intent.action.MAIN | tail -1)"
r="$(ha yes on)"; echo "      E4 $r" | tee -a "$R"
NOW="$(hashes | paste -sd, -)"; kept=yes; for h in ${HOTEL_H//,/ }; do [[ ",$NOW," == *",$h,"* ]] || kept=NO; done
PK1="$(sh0 pm list packages -e --user 0 | sort)"; HOME1="$(sh0 cmd package resolve-activity --brief -c android.intent.category.HOME -a android.intent.action.MAIN | tail -1)"
[[ "$r" == "ACCOUNTS REMOVED_VERIFIED detected=1 removed=1 remaining=0 relock=RESTORED"* ]] && ok "E4 the final engine removed the guest's REAL Google account through Google TV's own screens, verified by a fresh read" || bad "E4: $r"
# E5 independent reads
[[ "$(ntype com.google)" == 1 && "$kept" == yes ]] && ok "E5 the guest's Google account is gone; the hotel's Google account is kept (independent read)" || bad "E5 google=$(ntype com.google) hotel kept=$kept"
locked && ok "E5 Settings locked again" || bad "E5 Settings NOT locked"
[[ "$HOME0" == "$HOME1" && "$(sh0 settings get global device_provisioned)" == 1 ]] && ok "E5 no reset / Basic Mode: same home app, device still provisioned" || bad "E5 home $HOME0 → $HOME1 · provisioned=$(sh0 settings get global device_provisioned)"
comm -3 <(echo "$PK0") <(echo "$PK1") | sed 's/^/      package change: /' | tee -a "$R"
r="$(ha yes on)"; echo "      E6 $r" | tee -a "$R"
[[ "$r" == "ACCOUNTS NONE detected=0"* && "$(ntype com.google)" == 1 ]] && locked && ok "E6 repeated job: NONE, the hotel account never touched" || bad "E6: $r"

# E7 Corali APKs out, network back: the internet as Android judges it, and the hotel account still signed in
adb uninstall gr.hotelcorali.tv >/dev/null 2>&1; adb uninstall gr.hotelcorali.tv.accountcleanup >/dev/null 2>&1
adb shell cmd connectivity airplane-mode disable >/dev/null 2>&1; adb shell svc wifi enable >/dev/null 2>&1; adb shell cmd wifi set-wifi-enabled enabled >/dev/null 2>&1
for i in $(seq 1 45); do [[ "$(net)" == VALIDATED ]] && break; sleep 4; done
[[ "$(net)" == VALIDATED ]] && ok "E7 internet VALIDATED by Android after the clean-up (network restored)" || bad "E7 internet $(net) after the clean-up"
[[ "$(ntype com.google)" == 1 ]] && ok "E7 the hotel's Google account is still on the TV with the network back" || bad "E7 google=$(ntype com.google)"

inst wipe -e mode wipe >/dev/null; adb uninstall gr.hotelcorali.accountpoc >/dev/null 2>&1; adb shell pm enable --user 0 $S >/dev/null 2>&1
echo; echo "==== redacted instrumentation log (screens)"; cat "$OUT/instrument-log.txt" 2>/dev/null | grep -v -i "password"
end
