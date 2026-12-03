#!/usr/bin/env bash
# Corali TV — v207 RESEARCH, TEST ONLY (emulator, google-tv API 34, a DISPOSABLE Google account from CI secrets).
# Step 1 of the real-Google-account study, READ-ONLY on the account:
#   G0 a protected hotel test account (POC type) + baseline
#   G1 sign the disposable Google account in through Google's own «Add account» flow (fixture)
#   G2 explore: Settings → «Accounts & Sign In» → the Google account's own screen; every screen dumped, e-mail addresses
#      redacted, the password never written. NOTHING destructive is pressed — the removal screens are only listed.
#   G3 inventory unchanged by the exploration (the Google account and the protected account are still there)
# Usage: emulator-google-account.sh <poc.apk> <outdir>   (env CORALI_POC_GOOGLE_EMAIL / CORALI_POC_GOOGLE_PASSWORD)
set -uo pipefail
APK="$1"; OUT="$2"; mkdir -p "$OUT"; R="$OUT/google-account.txt"; : > "$R"
E="${CORALI_POC_GOOGLE_EMAIL:-}"; PW="${CORALI_POC_GOOGLE_PASSWORD:-}"
fails=0
ok()   { echo "PASS  $*" | tee -a "$R"; }
bad()  { echo "FAIL  $*" | tee -a "$R"; fails=$((fails + 1)); }
info() { echo "INFO  $*" | tee -a "$R"; }
INST=gr.hotelcorali.accountpoc/.AccountUiPoc
ready() { timeout 120 adb wait-for-device >/dev/null 2>&1; for i in $(seq 1 60); do [[ "$(adb shell echo ok 2>/dev/null | tr -d '\r')" == ok ]] && adb shell pm path android 2>/dev/null | grep -q '^package:' && adb shell dumpsys account 2>/dev/null | grep -q 'Accounts:' && return 0; adb reconnect offline >/dev/null 2>&1; sleep 2; done; return 1; }
sh0() { adb shell "$@" 2>&1 | tr -d '\r'; }
q() { local a out=""; for a in "$@"; do out+="'${a//\'/\'\\\'\'}' "; done; printf '%s' "$out"; }
# the instrumentation's own log is redacted (e-mail → acct#…, password → [secret]); the command line is never logged
inst() { local tag="$1"; shift; local o; ready; o="$(timeout 600 adb shell "am instrument -w $(q "$@") $INST" 2>&1 | tr -d '\r')"; { echo "---- $tag"; echo "$o"; } >> "$OUT/instrument-log.txt"; echo "$o" | grep -E '^INSTRUMENTATION_RESULT: result=' | tail -1 | sed 's/^INSTRUMENTATION_RESULT: //'; }
# user 0: number of accounts of a type (names never printed)
ntype() { ready >/dev/null; adb shell dumpsys account 2>/dev/null | tr -d '\r' | awk '/^User UserInfo\{0:/{u=1;next} /^User UserInfo\{/{u=0} u&&!d&&/^ *Accounts:/{a=1;next} a&&/^ *Account \{/{print;next} a{a=0;d=1}' | grep -c "type=$1}"; }

[[ -n "$E" && -n "$PW" ]] || { info "no CI secrets → not run"; echo "GOOGLE ACCOUNT STUDY: NOT RUN" | tee -a "$R"; exit 0; }
echo "emulator: $(sh0 getprop ro.build.fingerprint) · sdk $(sh0 getprop ro.build.version.sdk)" | tee -a "$R"
adb wait-for-device; for i in $(seq 1 90); do [[ "$(sh0 getprop sys.boot_completed)" == 1 ]] && break; sleep 2; done
for i in $(seq 1 60); do sh0 pm path android | grep -q '^package:' && break; sleep 3; done
ready || info "system services slow"
sh0 ping -c 1 -W 5 www.google.com >/dev/null 2>&1 && info "network: reachable" || info "network: ping failed (may be ICMP only)"

for i in 1 2 3 4 5; do adb install -r "$APK" >/dev/null 2>&1 && break; sleep 5; done
sh0 pm path gr.hotelcorali.accountpoc | grep -q '^package:' || { bad "POC APK did not install"; echo "GOOGLE ACCOUNT STUDY: FAIL" | tee -a "$R"; exit 1; }

# G0 protected hotel test account
RND="$(openssl rand -hex 3)"; HOTEL="hotel.$RND@poc.invalid"
for i in 1 2 3; do inst seed -e mode seed -e add "a:$HOTEL" >/dev/null; [[ "$(ntype gr.hotelcorali.poc.a)" -ge 1 ]] && break; sleep 5; done
[[ "$(ntype gr.hotelcorali.poc.a)" -ge 1 ]] && ok "G0 protected hotel test account present" || bad "G0 protected hotel test account not created"

# G1 sign-in (fixture)
# Google may show a number on the TV that the owner taps on the phone: it is streamed out at once —
# into the job log AND as a comment on a test issue (the operator relays it). One-time code, not a credential.
ISSUE=""
post_number() {
  echo "VERIFY NUMBER ON THE TV SCREEN: $1" | tee -a "$R"
  [[ -n "${GH_TOKEN:-}" && -n "${GITHUB_REPOSITORY:-}" ]] || return 0
  [[ -n "$ISSUE" ]] || ISSUE="$(gh issue create -R "$GITHUB_REPOSITORY" -t "Corali TV POC — Google verification number (test, automatic)" -b "Automatic, emulator test only. The number Google shows on the emulator's TV screen is posted here; tap the same number on the phone. Closed by the job." 2>/dev/null | grep -oE '[0-9]+$')"
  [[ -n "$ISSUE" ]] && gh issue comment "$ISSUE" -R "$GITHUB_REPOSITORY" -b "VERIFY NUMBER: $1" >/dev/null 2>&1
}
signin_stream() {
  ready; local line res=""
  while IFS= read -r line; do
    line="${line%$'\r'}"; echo "$line" >> "$OUT/instrument-log.txt"
    [[ "$line" =~ ^INSTRUMENTATION_STATUS:\ verify_number=([0-9]{1,3})$ ]] && post_number "${BASH_REMATCH[1]}"
    [[ "$line" =~ ^INSTRUMENTATION_RESULT:\ result=(.*)$ ]] && res="result=${BASH_REMATCH[1]}"
  done < <(timeout 900 adb shell "am instrument -w $(q -e mode signin -e email "$E" -e password "$PW") $INST" 2>&1)
  echo "$res"
}
echo "---- G1" >> "$OUT/instrument-log.txt"
for i in 1 2 3; do r="$(signin_stream)"; info "G1 sign-in (try $i): ${r:-no result (system crash?)}"; [[ -n "$r" ]] && break; ready; sleep 10; done
[[ -n "$ISSUE" ]] && gh issue close "$ISSUE" -R "$GITHUB_REPOSITORY" >/dev/null 2>&1
NG="$(ntype com.google)"
[[ "$NG" -ge 1 ]] && ok "G1 the disposable Google account is on the device (com.google accounts: $NG)" || bad "G1 Google sign-in did not complete (see the redacted screens: Google may ask for a phone/verification on an emulator)"

# G2 exploration (read-only) + G3 nothing changed
if [[ "$NG" -ge 1 ]]; then
  PRE_G="$NG"; PRE_A="$(ntype gr.hotelcorali.poc.a)"
  for i in 1 2 3; do r="$(inst G2 -e mode explore -e email "$E" -e res_accounts accounts_category_title)"; info "G2 exploration (try $i): ${r:-no result (system crash?)}"; [[ -n "$r" ]] && break; ready; sleep 10; done
  [[ "$r" == EXPLORED* ]] && ok "G2 the Google account's own Settings screen was reached and recorded (nothing pressed)" || bad "G2 exploration stopped: $r"
  [[ "$(ntype com.google)" == "$PRE_G" && "$(ntype gr.hotelcorali.poc.a)" == "$PRE_A" ]] && ok "G3 exploration changed nothing (Google + protected accounts still there)" || bad "G3 the account inventory CHANGED during a read-only exploration"
fi

# clean-up: POC test accounts + POC app (the Google account dies with the throw-away emulator)
inst wipe -e mode wipe >/dev/null; adb uninstall gr.hotelcorali.accountpoc >/dev/null 2>&1
echo; echo "==== redacted instrumentation log (screens)"; cat "$OUT/instrument-log.txt" 2>/dev/null
echo; [[ $fails == 0 ]] && echo "GOOGLE ACCOUNT STUDY: PASS" | tee -a "$R" || { echo "GOOGLE ACCOUNT STUDY: FAIL ($fails)" | tee -a "$R"; exit 1; }
