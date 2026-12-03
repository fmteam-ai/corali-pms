#!/usr/bin/env bash
# v207 TEST ONLY (GitHub Actions Android TV emulator, NO real Google account, NO network use). Never run against a real TV.
#
# Proof of concept: remove ONE disposable account through the OFFICIAL Settings «Remove account» UI, driven by an
# instrumentation's UiAutomation (started with «am instrument» from the shell — what the Corali app's Self-ADB could
# start on a TV). Accounts are throw-away accounts of the POC's own types (no credentials); the emulator's own accounts,
# if any, are part of the protected set.
#   D  discovery (read-only): Settings packages, activities for the public actions, Settings string resources
#   P0 a «hotel» (protected) account + baseline hashes; a «guest» account added after the baseline
#   N1 PMS says no                      → ABORT NOT_AUTHORIZED, nothing removed, Settings re-locked
#   N2 PMS withdraws at the confirmation → ABORT NOT_AUTHORIZED_AT_CONFIRM (the whole UI path up to «OK»), nothing removed
#   N3 a protected account with the SAME visible name (other type) → ABORT AMBIGUOUS_NAME
#   N4 a protected account missing from the TV (bad baseline)       → ABORT PROTECTED_MISSING
#   N5 crash right after Settings was unlocked → Settings left unlocked → «recover» (app restart) re-locks it
#   P1 authorized → REMOVED_VERIFIED; independent read: guest gone, every protected account still there, Settings locked
#   P2 nothing left → NONE
#   bash emulator-account-ui-poc.sh <poc.apk> <report dir>
set -uo pipefail
APK="$1"; OUT="$2"; mkdir -p "$OUT"; R="$OUT/account-ui.txt"; : > "$R"
BT="${ANDROID_BUILD_TOOLS:-}"
fails=0
ok()   { echo "PASS  $*" | tee -a "$R"; }
bad()  { echo "FAIL  $*" | tee -a "$R"; fails=$((fails + 1)); }
info() { echo "INFO  $*" | tee -a "$R"; }
S=com.android.tv.settings
INST=gr.hotelcorali.accountpoc/.AccountUiPoc
# adb on these images goes «offline» now and then: wait until the device answers again before every step
# «ready» = the shell answers AND the system services answer (after a system_server crash the shell answers but pm/dumpsys/am return nothing)
ready() { timeout 120 adb wait-for-device >/dev/null 2>&1; for i in $(seq 1 60); do [[ "$(adb shell echo ok 2>/dev/null | tr -d '\r')" == ok ]] && adb shell pm path android 2>/dev/null | grep -q '^package:' && adb shell dumpsys account 2>/dev/null | grep -q 'Accounts:' && return 0; adb reconnect offline >/dev/null 2>&1; sleep 2; done; echo "INFO  adb did not come back" >> "$R"; return 1; }
sh0() { adb shell "$@" 2>&1 | tr -d '\r'; }
# run the instrumentation; the full (redacted) log goes to the report, the result line is returned
# every argument single-quoted for the device shell (an empty value or «&» must not shift the arguments)
q() { local a out=""; for a in "$@"; do out+="'${a//\'/\'\\\'\'}' "; done; printf '%s' "$out"; }
inst() { local tag="$1"; shift; local o; ready; o="$(timeout 240 adb shell "am instrument -w $(q "$@") $INST" 2>&1 | tr -d '\r')"; { echo "---- $tag"; echo "$o"; } >> "$OUT/instrument-log.txt"
  # the emulator's whole system crashed in the middle of a run (seen once on google-tv): record it, prove that «recover» re-locks, run the case once more
  if [[ "$o" == *"INSTRUMENTATION_ABORTED: System has crashed"* && "$tag" != *-again ]]; then
    { ready; local was; locked && was=yes || was=NO; local rr; rr="$(timeout 240 adb shell "am instrument -w -e mode recover $INST" 2>&1 | tr -d '\r' | grep -E '^INSTRUMENTATION_RESULT: result=' | tail -1)"; local now; locked && now=yes || now=NO
      echo "INFO  SYSTEM CRASH during $tag: Settings locked after the crash=$was; recover → ${rr#INSTRUMENTATION_RESULT: } locked=$now; case repeated" | tee -a "$R" >&2; } ; inst "$tag-again" "$@"; return; fi
  echo "$o" | grep -E '^INSTRUMENTATION_RESULT: result=' | tail -1 | sed 's/^INSTRUMENTATION_RESULT: //'; }  # anchored (red team: never from logged screen text)
# user 0 accounts as «name|type» sha256 (the same hash the Corali baseline stores) — names never printed
# only the FIRST «Accounts:» list of user 0 (consecutive «Account {…}» lines), as the instrumentation reads it
hashes() { ready >/dev/null; adb shell dumpsys account 2>/dev/null | tr -d '\r' | awk '/^User UserInfo\{0:/{u=1;next} /^User UserInfo\{/{u=0} u&&!d&&/^ *Accounts:/{a=1;next} a&&/^ *Account \{/{print;next} a{a=0;d=1}' | grep -o 'Account {name=[^}]*}' | sed -E 's/Account \{name=(.*), type=([^ }]*)\}/\1|\2/' | while IFS= read -r l; do printf '%s' "$l" | sha256sum | cut -c1-64; done | sort; }
h1() { printf '%s|%s' "$1" "$2" | sha256sum | cut -c1-64; }
has() { hashes | grep -qx "$1"; }
locked() { ready >/dev/null; sh0 pm list packages -d --user 0 | grep -qx "package:$S"; }
lock() { ready; inst lock -e mode lock >/dev/null; }   # the hotel policy «Settings locked» (desired state remembered by the POC)

echo "emulator: $(sh0 getprop ro.build.fingerprint) · sdk $(sh0 getprop ro.build.version.sdk)" | tee -a "$R"
adb wait-for-device; for i in $(seq 1 60); do [[ "$(sh0 getprop sys.boot_completed)" == 1 ]] && break; sleep 2; done
# the package service answers «Broken pipe» for a while after boot on these images
for i in $(seq 1 60); do sh0 pm path android | grep -q '^package:' && sh0 pm list packages | grep -q "package:$S" && break; sleep 3; done
cnt() { info "accounts of user 0 now: $(hashes | grep -c .) ($1)"; }

# ---- D: discovery (read-only)
{
  echo "== packages"; sh0 pm list packages | grep -iE 'settings|launcher|gms|gsf|setupwraith|tungsten' | sort
  for a in android.settings.SETTINGS android.settings.SYNC_SETTINGS android.settings.ADD_ACCOUNT_SETTINGS; do echo "== resolve $a"; sh0 cmd package resolve-activity --brief -a "$a" | tail -2; done
  echo "== $S activities with «ccount»"; sh0 dumpsys package "$S" | grep -iE 'ccount' | grep -iE 'activity|/\.' | sort -u | head -40
} > "$OUT/discovery.txt"
P="$(sh0 pm path "$S" | head -1 | sed 's/^package://')"
if [[ -n "$P" ]] && adb pull "$P" "$OUT/settings.apk" >/dev/null 2>&1 && [[ -n "$BT" ]]; then
  "$BT/aapt2" dump resources "$OUT/settings.apk" 2>/dev/null > "$OUT/settings-res.txt" || true
  # string resources whose name or value speaks of accounts / removal (English source values)
  awk '/^ *resource 0x[0-9a-f]+ string\//{n=$3; getline; print n "\t" $0}' "$OUT/settings-res.txt" | grep -iE 'account|remove|sign.?in' | sed 's/^ *//' > "$OUT/settings-account-strings.txt"
  rm -f "$OUT/settings.apk"
  info "Settings $P: $(wc -l < "$OUT/settings-account-strings.txt") account/remove strings (settings-account-strings.txt)"
else info "Settings APK not readable for discovery: $P"; fi
# resource names by EXACT English value (the instrumentation reads them back from the firmware, in its language)
rn() { local v; for v in "$@"; do awk -F'\t' -v v="$v" '{x=$2; sub(/^.*\(\) "/,"",x); sub(/"$/,"",x); if (x==v) {sub(/^string\//,"",$1); print $1}}' "$OUT/settings-account-strings.txt" 2>/dev/null; done | sort -u | paste -sd, -; }
RES_ACC="$(rn 'Accounts & Sign In' 'Accounts & sign-in' 'Accounts and sign-in' 'Accounts')"
RES_RM="$(rn 'Remove account')"
RES_CT="$(grep -q '^string/account_remove	' "$OUT/settings-account-strings.txt" 2>/dev/null && echo account_remove)"
RES_OK="android:ok"
# discovery can fail when adb drops the APK pull: fall back to the resource NAMES seen on both API 34 images
# (only names — the words are still read from the firmware by the instrumentation, a missing one still aborts)
[[ -n "$RES_ACC" ]] || { RES_ACC="accounts_category_title"; info "discovery incomplete: default resource name for accounts"; }
[[ -n "$RES_RM" ]] || { RES_RM="account_header_remove_account,account_remove"; info "discovery incomplete: default resource names for remove"; }
[[ -n "$RES_CT" ]] || RES_CT="account_remove"
info "selectors (resource names): accounts=[$RES_ACC] remove=[$RES_RM] confirmTitle=[$RES_CT] ok=[$RES_OK]"
# Google TV Settings: «Accounts & Sign In» is Google's own screen (com.google.android.tv.settings.AccountActivity)
# (both API 34 images route SYNC_SETTINGS to it; the two-panel Google TV Settings is the one that shows it in-line)
GTV=0; [[ "$P" == *TwoPanel* ]] && GTV=1
[[ $GTV == 1 ]] && info "Google TV Settings: the accounts screen is Google's (lists Google TV accounts and kids only) — a non-Google test account is expected NOT to be listed; then nothing may be removed"
LBL=(-e res_accounts "$RES_ACC" -e res_remove "$RES_RM" -e res_confirmTitle "$RES_CT" -e res_ok "$RES_OK")

# ---- P0: fixtures
for i in 1 2 3 4 5; do adb install -r "$APK" >/dev/null 2>&1 && break; sleep 5; done; sh0 pm path gr.hotelcorali.accountpoc | grep -q '^package:' || { bad "POC APK did not install"; echo "ACCOUNT UI POC: FAIL" | tee -a "$R"; exit 1; }
RND="$(openssl rand -hex 3)"; HOTEL="hotel.$RND@poc.invalid"; GUEST="guest.$RND@poc.invalid"
GH="$(h1 "$GUEST" gr.hotelcorali.poc.a)"; HH="$(h1 "$HOTEL" gr.hotelcorali.poc.a)"
# a fixture is added again until it is really in the inventory (the first «am instrument» right after install can return nothing)
seed() { local i; for i in 1 2 3 4 5; do inst seed -e mode seed -e add "a:$1" >/dev/null; has "$2" && return 0; info "fixture not present yet, retry $i"; sleep 5; done; return 1; }
seed "$HOTEL" "$HH"
# the guest-free baseline: the emulator's own accounts + the hotel test account (re-read until it really holds the hotel account)
for i in 1 2 3 4 5 6; do BASE="$(hashes | paste -sd, -)"; [[ ",$BASE," == *",$HH,"* ]] && break; info "baseline read without the hotel account, retry $i"; sleep 5; done
seed "$GUEST" "$GH"
has "$GH" && has "$HH" && ok "P0 protected hotel test account + disposable guest test account present (baseline: $(echo "$BASE" | tr ',' '\n' | grep -c .) protected)" || bad "P0 fixtures not created"
cnt "after the fixtures"
inst labels -e mode labels "${LBL[@]}" > /dev/null
cnt "after reading the labels"
lock; cnt "after locking Settings"; adb shell dumpsys account 2>/dev/null | tr -d '\r' | grep -nE 'User UserInfo|Accounts:|Account \{' | sed -e "s/$HOTEL/acct#hotel/g" -e "s/$GUEST/acct#guest/g" -E -e 's/name=[^,]*@(gmail|google)[^,]*/name=<google-redacted>/' | head -20 | sed 's/^/      dumpsys /' | tee -a "$R"; locked && info "Settings locked (disabled) as on a hotel TV" || bad "could not lock Settings for the test"

alive() { [[ "$(adb shell echo ok 2>/dev/null | tr -d '\r')" == ok ]]; }
chk() { # <tag> <expected result prefix> <guest expected present 1/0>
  local tag="$1" exp="$2" gp="$3" r="$4"
  alive || { adb wait-for-device; sleep 5; alive || { bad "$tag: the emulator stopped answering (not a result)"; return; }; info "$tag: emulator came back"; }
  echo "      $tag $r · accounts now: $(hashes | grep -c .)" | tee -a "$R"
  local g=0; has "$GH" && g=1
  local h=1; for x in $(echo "$BASE" | tr ',' ' '); do has "$x" || h=0; done
  [[ "$r" == "result=$exp"* && $g == "$gp" && $h == 1 ]] && locked && ok "$tag" || bad "$tag (guest present=$g, protected all present=$h, settings locked=$(locked && echo yes || echo NO))"
}
chk "N1 PMS refuses: nothing removed, Settings re-locked" "ABORT NOT_AUTHORIZED" 1 "$(inst N1 -e mode remove -e protect "$BASE" -e auth no "${LBL[@]}")"
if [[ $GTV == 1 ]]; then
chk "N2(GTV) the test account is not shown on Google TV's accounts screen → ABORT, nothing removed, Settings re-locked" "ABORT TARGET_NOT_LISTED" 1 "$(inst N2 -e mode remove -e protect "$BASE" -e auth firstOnly "${LBL[@]}")"
else
chk "N2 PMS withdraws at the confirmation (whole UI path to «OK»): nothing removed" "ABORT NOT_AUTHORIZED_AT_CONFIRM" 1 "$(inst N2 -e mode remove -e protect "$BASE" -e auth firstOnly "${LBL[@]}")"
fi
inst seed -e mode seed -e add "b:$GUEST" >/dev/null
chk "N3 a protected account with the same visible name → ambiguous: nothing removed" "ABORT AMBIGUOUS_NAME" 1 "$(inst N3 -e mode remove -e protect "$BASE,$(h1 "$GUEST" gr.hotelcorali.poc.b)" "${LBL[@]}")"
inst drop -e mode drop -e drop "b:$GUEST" >/dev/null; cnt "after dropping the same-name test account"
chk "N4 a protected account missing (bad baseline): nothing removed" "ABORT PROTECTED_MISSING" 1 "$(inst N4 -e mode remove -e protect "$BASE,$(printf x | sha256sum | cut -c1-64)" "${LBL[@]}")"
# N5: crash right after the unlock
inst N5 -e mode remove -e protect "$BASE" -e auth yes -e die afterUnlock "${LBL[@]}" >/dev/null
if ! locked; then info "N5 after the crash Settings is unlocked (expected) → recover"; r="$(inst N5r -e mode recover)"; echo "      N5 $r" | tee -a "$R"; locked && has "$GH" && ok "N5 crash after unlock: «recover» re-locked Settings, nothing removed" || bad "N5 recover"; else bad "N5 crash simulation did not leave Settings unlocked (not exercised)"; lock; fi
if [[ $GTV == 1 ]]; then
chk "P1(GTV) authorized but the account is not on Google TV's screen → ABORT TARGET_NOT_LISTED, nothing removed (removal of a REAL Google account: NOT TESTED here)" "ABORT TARGET_NOT_LISTED" 1 "$(inst P1 -e mode remove -e protect "$BASE" -e auth yes "${LBL[@]}")"
else
chk "P1 authorized: REMOVED_VERIFIED through the official UI; guest gone, protected accounts untouched, Settings re-locked" "REMOVED_VERIFIED" 0 "$(inst P1 -e mode remove -e protect "$BASE" -e auth yes "${LBL[@]}")"
chk "P2 nothing left: NONE" "NONE" 0 "$(inst P2 -e mode remove -e protect "$BASE" "${LBL[@]}")"
fi

# N6 (red team): an account name that fakes the dump format must make the inventory AMBIGUOUS — never «clean»
EVIL="evil.$RND}, type=com.google"
# (the host hash parser cannot read this name by design, so presence is checked on the raw dump)
ev=0; for i in 1 2 3 4 5; do inst seed -e mode seed -e add "a:$EVIL" >/dev/null; ready >/dev/null; adb shell dumpsys account 2>/dev/null | grep -qF "name=evil.$RND}" && { ev=1; break; }; sleep 5; done
[[ $ev == 1 ]] || bad "N6 fixture: the faked name could not be added (case not exercised)"
r="$(inst N6 -e mode remove -e protect "$BASE" -e auth yes "${LBL[@]}")"; echo "      N6 $r" | tee -a "$R"
h=1; for x in $(echo "$BASE" | tr ',' ' '); do has "$x" || h=0; done
[[ "$r" == *INVENTORY_AMBIGUOUS* && $h == 1 ]] && locked && ok "N6 a name faking «}, type=…» → INVENTORY_AMBIGUOUS, nothing removed, Settings locked" || bad "N6 ($r)"
inst drop -e mode drop -e drop "a:$EVIL" >/dev/null

# N7 (found on the emulator): a system crash shortly after a lock can bring Settings back ENABLED with no run in progress
# (the disabled state is written to disk lazily). Simulated by enabling it behind the POC's back: desired-state recovery must re-lock.
lock; sh0 pm enable "$S" >/dev/null
if ! locked; then r="$(inst N7 -e mode recover)"; echo "      N7 $r" | tee -a "$R"; [[ "$r" == *"policy drift"* ]] && locked && ok "N7 Settings found unlocked with no run in progress (policy drift) → recover re-locked it" || bad "N7 policy drift not repaired ($r)"; else bad "N7 drift could not be simulated"; fi

# clean-up: the POC's own test accounts, Settings enabled again as the emulator had it, POC uninstalled
inst wipe -e mode wipe >/dev/null; sh0 pm enable "$S" >/dev/null; adb uninstall gr.hotelcorali.accountpoc >/dev/null 2>&1
# the evidence into the job log too (artifacts may not be reachable): discovery, selectors, redacted instrumentation logs
echo "==== discovery"; cat "$OUT/discovery.txt"; echo "==== Settings account strings"; cat "$OUT/settings-account-strings.txt" 2>/dev/null
echo "==== instrumentation (account names redacted)"; cat "$OUT/instrument-log.txt"
red() { sed -e "s/$HOTEL/acct#hotel/g" -e "s/$GUEST/acct#guest/g"; }
echo "==== logcat: account service"; adb logcat -d 2>/dev/null | tr -d '\r' | grep -iE 'AccountManagerService|Authenticator|accounts?Db|removeAccount|account.*remov' | tail -60 | red
[[ $fails -eq 0 ]] && echo "ACCOUNT UI POC: PASS" | tee -a "$R" || echo "ACCOUNT UI POC: FAIL ($fails)" | tee -a "$R"
exit $((fails > 0))
