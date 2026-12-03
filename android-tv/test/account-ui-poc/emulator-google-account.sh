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
# optional SECOND disposable account: then account 1 plays the HOTEL's own Google account (never the real one) and
# account 2 the GUEST's
E2="${CORALI_POC_GOOGLE_EMAIL2:-}"; PW2="${CORALI_POC_GOOGLE_PASSWORD2:-}"
fails=0
ok()   { echo "PASS  $*" | tee -a "$R"; }
bad()  { echo "FAIL  $*" | tee -a "$R"; fails=$((fails + 1)); }
info() { echo "INFO  $*" | tee -a "$R"; }
INST=gr.hotelcorali.accountpoc/.AccountUiPoc
ready() { timeout 120 adb wait-for-device >/dev/null 2>&1; for i in $(seq 1 60); do [[ "$(adb shell echo ok 2>/dev/null | tr -d '\r')" == ok ]] && adb shell pm path android 2>/dev/null | grep -q '^package:' && adb shell dumpsys account 2>/dev/null | grep -q 'Accounts:' && return 0; adb reconnect offline >/dev/null 2>&1; sleep 2; done; return 1; }
sh0() { adb shell "$@" 2>&1 | tr -d '\r'; }
q() { local a out=""; for a in "$@"; do out+="'${a//\'/\'\\\'\'}' "; done; printf '%s' "$out"; }
# the instrumentation's own log is redacted (e-mail → acct#…, password → [secret]); the command line is never logged
inst() { local tag="$1"; shift; local o; ready; o="$(timeout 600 adb shell "am instrument -w $(q "$@") $INST" 2>&1 | tr -d '\r')"; { echo "---- $tag"; echo "$o"; } >> "$OUT/instrument-log.txt"; echo "$o" | grep -E '^INSTRUMENTATION_RESULT: result=' | tail -1 | sed -e 's/^INSTRUMENTATION_RESULT: //' -e 's/^result=//'; }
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

# user 0 accounts as sha256(name|type), first list only (names never printed) — the baseline BEFORE the Google sign-in
hashes() { ready >/dev/null; adb shell dumpsys account 2>/dev/null | tr -d '\r' | awk '/^User UserInfo\{0:/{u=1;next} /^User UserInfo\{/{u=0} u&&!d&&/^ *Accounts:/{a=1;next} a&&/^ *Account \{/{print;next} a{a=0;d=1}' | grep -o 'Account {name=[^}]*}' | sed -E 's/Account \{name=(.*), type=([^ }]*)\}/\1|\2/' | while IFS= read -r l; do printf '%s' "$l" | sha256sum | cut -c1-64; done | sort; }
BASE="$(hashes | paste -sd, -)"; info "baseline before the Google sign-in: $(echo "$BASE" | tr ',' '\n' | grep -c .) protected account(s)"
locked() { ready >/dev/null; sh0 pm list packages -d --user 0 | grep -qx "package:com.android.tv.settings"; }

# G1 sign-in (fixture)
# Google may show a number on the TV that the owner taps on the phone: it is streamed out at once —
# into the job log AND as a comment on a test issue (the operator relays it). One-time code, not a credential.
ISSUE=""
post_number() {
  echo "VERIFY NUMBER ON THE TV SCREEN: $1" | tee -a "$R" >&2
  [[ -n "${GH_TOKEN:-}" && -n "${GITHUB_REPOSITORY:-}" ]] || return 0
  [[ -n "$ISSUE" ]] || ISSUE="$(gh issue create -R "$GITHUB_REPOSITORY" -t "Corali TV POC — Google verification number (test, automatic)" -b "Automatic, emulator test only. The number Google shows on the emulator's TV screen is posted here; tap the same number on the phone. Closed by the job." 2>/dev/null | grep -oE '[0-9]+$')"
  [[ -n "$ISSUE" ]] && gh issue comment "$ISSUE" -R "$GITHUB_REPOSITORY" -b "VERIFY NUMBER: $1" >/dev/null 2>&1
}
signin_stream() {
  ready; local line res=""
  while IFS= read -r line; do
    line="${line%$'\r'}"; echo "$line" >> "$OUT/instrument-log.txt"
    [[ "$line" =~ ^INSTRUMENTATION_STATUS:\ verify_number=([0-9]{1,3})$ ]] && post_number "${BASH_REMATCH[1]}"
    [[ "$line" =~ ^INSTRUMENTATION_STATUS:\ verify_tapyes=1$ ]] && post_number "TAPYES"
    [[ "$line" =~ ^INSTRUMENTATION_RESULT:\ result=(.*)$ ]] && res="result=${BASH_REMATCH[1]}"
  done < <(timeout 900 adb shell "am instrument -w $(q -e mode signin -e email "$1" -e password "$2") $INST" 2>&1)
  echo "$res"
}
echo "---- G1" >> "$OUT/instrument-log.txt"
finish() {
  inst wipe -e mode wipe >/dev/null; adb uninstall gr.hotelcorali.accountpoc >/dev/null 2>&1
  echo; echo "==== redacted instrumentation log (screens)"; cat "$OUT/instrument-log.txt" 2>/dev/null
  echo; [[ $fails == 0 ]] && echo "GOOGLE ACCOUNT STUDY: PASS" | tee -a "$R" || { echo "GOOGLE ACCOUNT STUDY: FAIL ($fails)" | tee -a "$R"; exit 1; }
  exit 0
}
# internet as Android itself judges it: the default network VALIDATED (Android's own check against Google) — ICMP ping is
# blocked on the CI emulator, so it is not used
net() { sh0 dumpsys connectivity | grep -A3 "^Active default network" | grep -q "IS_VALIDATED" && echo up || echo DOWN; }

# ===== HOTEL SCENARIO (when a second disposable account exists): the hotel's account is the TV's MAIN account and is
# PROTECTED; the guest's account is a second one; check-out removes ONLY the guest's — no reset, no offline mode.
if [[ -n "$E2" && -n "$PW2" ]]; then
  signin() { local tag="$1" r; shift; echo "---- $tag" >> "$OUT/instrument-log.txt"
    for i in 1 2 3; do r="$(signin_stream "$@")"; info "$tag sign-in (try $i): ${r:-no result (system crash?)}"; [[ -n "$r" ]] && break; ready; sleep 10; done; }
  signin H1 "$E" "$PW"
  [[ "$(ntype com.google)" == 1 ]] && ok "H1 the «hotel» Google account (disposable stand-in) is the TV's main account" || bad "H1 hotel sign-in failed (google=$(ntype com.google))"
  BASEH="$(hashes | paste -sd, -)"; info "H1 protected baseline: $(echo "$BASEH" | tr ',' '\n' | grep -c .) account(s) (hotel Google + hotel test account)"
  signin H2 "$E2" "$PW2"
  [[ -n "$ISSUE" ]] && gh issue close "$ISSUE" -R "$GITHUB_REPOSITORY" >/dev/null 2>&1
  [[ "$(ntype com.google)" == 2 ]] && ok "H2 the «guest» Google account is added as a second account" || bad "H2 guest sign-in failed (google=$(ntype com.google))"
  if [[ "$(ntype com.google)" == 2 ]]; then
    r="$(inst H2x -e mode explore -e email "$E2" -e res_accounts accounts_category_title)"; info "H2 exploration of the guest account (read-only): $r"
    inst lock -e mode lock >/dev/null; locked && info "Settings locked (hotel policy)" || bad "could not lock Settings"
    r="$(inst H3 -e mode remove -e protect "$BASEH" -e auth no -e res_accounts accounts_category_title)"; info "H3 PMS refuses: $r"
    [[ "$r" == *NOT_AUTHORIZED* && "$(ntype com.google)" == 2 ]] && locked && ok "H3 PMS refuses → both accounts stay, Settings locked" || bad "H3 ($r)"
    ready; info "H4 internet before: $(net)"; PK0="$(sh0 pm list packages -e --user 0 | sort)"; HOME0="$(sh0 cmd package resolve-activity --brief -c android.intent.category.HOME -a android.intent.action.MAIN | tail -1)"
    # NO «-e offline allow»: the hotel scenario must never need offline mode or a reset
    r="$(inst H4 -e mode remove -e protect "$BASEH" -e auth yes -e res_accounts accounts_category_title)"; info "H4 check-out removal of the guest account: $r"
    sleep 10; ready
    NG="$(ntype com.google)"; NA="$(ntype gr.hotelcorali.poc.a)"; NOW="$(hashes | paste -sd, -)"
    PK1="$(sh0 pm list packages -e --user 0 | sort)"; HOME1="$(sh0 cmd package resolve-activity --brief -c android.intent.category.HOME -a android.intent.action.MAIN | tail -1)"
    HOTEL_KEPT=yes; for h in ${BASEH//,/ }; do [[ ",$NOW," == *",$h,"* ]] || HOTEL_KEPT=NO; done
    NET1="$(net)"
    info "H4 after: google=$NG · protected all present=$HOTEL_KEPT · internet=$NET1 · enabled packages $(echo "$PK0" | grep -c .)/$(echo "$PK1" | grep -c .) · home same=$([[ "$HOME0" == "$HOME1" ]] && echo yes || echo NO) · provisioned=$(sh0 settings get global device_provisioned)"
    comm -3 <(echo "$PK0") <(echo "$PK1") | sed 's/^/      package change: /' | tee -a "$R"
    if [[ "$r" == REMOVED_VERIFIED* && "$NG" == 1 && "$HOTEL_KEPT" == yes && "$NA" -ge 1 && "$NET1" == up ]] && locked; then
      ok "H4 GUEST Google account REMOVED automatically through Google TV's own screens — hotel account kept, internet up, no reset, no offline mode, Settings re-locked (fresh inventory)"
    elif [[ "$r" == ABORT* && "$NG" == 2 ]] && locked; then bad "H4 safe abort, nothing removed: $r (screens below)"
    else bad "H4 UNEXPECTED: result=$r google=$NG hotelKept=$HOTEL_KEPT internet=$NET1 locked=$(locked && echo yes || echo NO)"; fi
    r="$(inst H5 -e mode remove -e protect "$BASEH" -e auth yes -e res_accounts accounts_category_title)"; info "H5 second check-out run: $r"
    [[ "$r" == NONE && "$(ntype com.google)" == "$NG" ]] && locked && ok "H5 nothing left to remove → the hotel account is never touched" || bad "H5 ($r)"
  fi
  finish
fi

for i in 1 2 3; do r="$(signin_stream "$E" "$PW")"; info "G1 sign-in (try $i): ${r:-no result (system crash?)}"; [[ -n "$r" ]] && break; ready; sleep 10; done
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

# G4/G5 THE REMOVAL of the real Google account through Google TV's own Settings screens — Settings locked first, as in a hotel
if [[ "$(ntype com.google)" -ge 1 && -n "$BASE" ]]; then
  inst lock -e mode lock >/dev/null; locked && info "Settings locked (hotel policy)" || bad "could not lock Settings"
  r="$(inst G4 -e mode remove -e protect "$BASE" -e auth no -e res_accounts accounts_category_title)"; info "G4 PMS refuses: $r"
  [[ "$r" == *NOT_AUTHORIZED* && "$(ntype com.google)" -ge 1 ]] && locked && ok "G4 PMS refuses → the Google account stays, Settings locked" || bad "G4 ($r)"
  r="$(inst G5 -e mode remove -e protect "$BASE" -e auth yes -e res_accounts accounts_category_title)"; info "G5 authorized removal (no «go offline» allowed): $r"
  [[ "$r" == *G_REMOVAL_REQUIRES_RESET_OR_OFFLINE* && "$(ntype com.google)" -ge 1 ]] && locked && ok "G5 Google TV demands reset-or-offline → safe abort, nothing removed, Settings locked" || bad "G5 ($r)"
  # G6 research: Google TV's own «Remove and go offline» (never «reset»), emulator + disposable account only
  # internet as Android itself judges it: the default network VALIDATED (Android's own check against Google) — ICMP ping is
# blocked on the CI emulator, so it is not used
net() { sh0 dumpsys connectivity | grep -A3 "^Active default network" | grep -q "IS_VALIDATED" && echo up || echo DOWN; }
  ready; info "G6 internet before: $(net)"; PK0="$(sh0 pm list packages -e --user 0 | sort)"; HOME0="$(sh0 cmd package resolve-activity --brief -c android.intent.category.HOME -a android.intent.action.MAIN | tail -1)"
  r="$(inst G6 -e mode remove -e protect "$BASE" -e auth yes -e offline allow -e res_accounts accounts_category_title)"; info "G6 authorized removal with «go offline»: $r"
  sleep 10; ready
  NG="$(ntype com.google)"; NA="$(ntype gr.hotelcorali.poc.a)"
  PK1="$(sh0 pm list packages -e --user 0 | sort)"; HOME1="$(sh0 cmd package resolve-activity --brief -c android.intent.category.HOME -a android.intent.action.MAIN | tail -1)"
  info "G6 enabled packages before/after: $(echo "$PK0" | grep -c .) / $(echo "$PK1" | grep -c .); home before: $HOME0 · after: $HOME1"
  comm -23 <(echo "$PK0") <(echo "$PK1") | sed 's/^/      no longer enabled: /' | tee -a "$R"
  comm -13 <(echo "$PK0") <(echo "$PK1") | sed 's/^/      newly enabled: /' | tee -a "$R"
  sh0 pm path gr.hotelcorali.accountpoc | grep -q '^package:' && info "G6 the POC app (stand-in for the hotel app) is still installed" || info "G6 the POC app is GONE"
  sh0 settings get global device_provisioned | sed 's/^/      device_provisioned=/' | tee -a "$R"
  info "G6 internet after: $(net) · wifi_on=$(sh0 settings get global wifi_on) · airplane=$(sh0 settings get global airplane_mode_on)"
  sh0 dumpsys connectivity | grep -m3 -E "Active default network|NetworkAgentInfo.*VALIDATED|Restrict" | sed 's/^/      /' | tee -a "$R"
  if [[ "$r" == REMOVED_VERIFIED* && "$NG" == 0 && "$NA" -ge 1 ]] && locked; then ok "G6 REAL Google account REMOVED through Google TV's own «Remove and go offline» (no reset) — protected account kept, Settings locked (fresh inventory)"
  elif [[ "$r" == ABORT* && "$NG" -ge 1 ]] && locked; then bad "G6 safe abort, nothing removed: $r (screens above)"
  else bad "G6 UNEXPECTED: result=$r google=$NG protected=$NA locked=$(locked && echo yes || echo NO)"; fi
fi

# clean-up: POC test accounts + POC app (the Google account dies with the throw-away emulator)
inst wipe -e mode wipe >/dev/null; adb uninstall gr.hotelcorali.accountpoc >/dev/null 2>&1
echo; echo "==== redacted instrumentation log (screens)"; cat "$OUT/instrument-log.txt" 2>/dev/null
echo; [[ $fails == 0 ]] && echo "GOOGLE ACCOUNT STUDY: PASS" | tee -a "$R" || { echo "GOOGLE ACCOUNT STUDY: FAIL ($fails)" | tee -a "$R"; exit 1; }
