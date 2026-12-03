#!/usr/bin/env bash
# v207 TEST ONLY (GitHub Actions Android TV emulator, NO network, disposable test accounts). Never run against a real TV.
#
# The production-path account cleanup at check-out, end to end:
#   the SHIPPED AccountCleanup step (compiled for the JVM, run on the runner against the emulator's real adbd with the
#   runner's trusted key — the same wire protocol + allow-listed commands as the app on a TV, incl. «am instrument … -e
#   nonce») → the cleanup component APK (same TEST key as the app) → the SHIPPED CleanupProvider inside the installed app
#   (test variant: + a shell-only receiver that registers the runner's run and stands for the PMS) → the official
#   Settings «Remove account» flow → fresh-read verification → Settings locked again.
# Fixtures: the account-UI POC APK owns two throw-away account types (seeded / dropped by the harness only).
#
#   C1  switch OFF (the default)                         → UNSUPPORTED, nothing unlocked, nothing removed
#   C2  the PMS says no before the step                  → NOT_AUTHORIZED, nothing unlocked
#   C3  the PMS withdraws at the destructive confirmation → NOT_AUTHORIZED, all guests still there, Settings locked
#   C4  the component CRASHES mid-run (force-stop)       → INTERRUPTED, nothing removed, Settings locked
#   C5  the ADB stream is lost mid-run («am» killed)     → INTERRUPTED, nothing removed, Settings locked
#   C6  three guest accounts (2 types), authorized       → REMOVED_VERIFIED one at a time; hotel account kept; lock back
#       + post-cleanup validation (accounts, users, packages, Settings / Play Store lock, Ambient settings, network state)
#   C7  repeated job                                      → NONE, nothing touched
#   C8  delayed UI (animations ×3)                        → REMOVED_VERIFIED
#   C9  a component signed with ANOTHER key              → provider refuses (no plan), nothing removed
#   C10 a direct start with a made-up nonce (no run)     → ABORT NO_PLAN, nothing removed
#   C11 surface: the component has no activity / service / receiver / provider; the provider refuses the shell
#   F1  the AGENT dies mid-run (engine killed + app crash)  → hotel account kept; a fresh agent's lock watch relocks Settings
#   F2  adbd RESTARTS mid-run (real daemon interruption)     → no unverified removal; Settings relocked
#   F3  the next run recovers                                → remaining guest accounts removed and verified
#   GTV on Google TV: test-type accounts are not on Google's accounts screen → UNSUPPORTED_UI + revoked, nothing removed
#   bash android-tv/test/accountcleanup/emulator-account-cleanup.sh <dir with the APKs> <report dir>
set -uo pipefail
IN="$1"; OUT="$2"; mkdir -p "$OUT"; rm -f "$OUT/ha-fail"; R="$OUT/account-cleanup.txt"; : > "$R"
SRC="$(cd "$(dirname "$0")/../.." && pwd)"
fails=0
ok()   { echo "PASS  $*" | tee -a "$R"; }
bad()  { echo "FAIL  $*" | tee -a "$R"; fails=$((fails + 1)); }
info() { echo "INFO  $*" | tee -a "$R"; }
S=com.android.tv.settings; C=gr.hotelcorali.tv.accountcleanup; POC=gr.hotelcorali.accountpoc/.AccountUiPoc
ready() { timeout 120 adb wait-for-device >/dev/null 2>&1; for i in $(seq 1 60); do [[ "$(adb shell echo ok 2>/dev/null | tr -d '\r')" == ok ]] && adb shell pm path android 2>/dev/null | grep -q '^package:' && adb shell dumpsys account 2>/dev/null | grep -q 'Accounts:' && return 0; adb reconnect offline >/dev/null 2>&1; sleep 2; done; echo "INFO  adb did not come back" >> "$R"; return 1; }
sh0() { adb shell "$@" 2>&1 | tr -d '\r'; }
hashes() { ready >/dev/null; adb shell dumpsys account 2>/dev/null | tr -d '\r' | awk '/^User UserInfo\{0:/{u=1;next} /^User UserInfo\{/{u=0} u&&!d&&/^ *Accounts:/{a=1;next} a&&/^ *Account \{/{print;next} a{a=0;d=1}' | grep -o 'Account {name=[^}]*}' | sed -E 's/Account \{name=(.*), type=([^ }]*)\}/\1|\2/' | while IFS= read -r l; do printf '%s' "$l" | sha256sum | cut -c1-64; done | sort; }
h1() { printf '%s|%s' "$1" "$2" | sha256sum | cut -c1-64; }
has() { hashes | grep -qx "$1"; }
locked() { ready >/dev/null; sh0 pm list packages -d --user 0 | grep -qx "package:$S"; }
seed() { local i; for i in 1 2 3 4 5; do adb shell "am instrument -w -e mode seed -e add '$1' $POC" >/dev/null 2>&1; has "$2" && return 0; sleep 4; done; return 1; }

echo "emulator: $(sh0 getprop ro.build.fingerprint) · sdk $(sh0 getprop ro.build.version.sdk) · SELinux $(sh0 getenforce)" | tee -a "$R"
adb wait-for-device; for i in $(seq 1 60); do [[ "$(sh0 getprop sys.boot_completed)" == 1 ]] && break; sleep 2; done
for i in $(seq 1 60); do sh0 pm path android | grep -q '^package:' && sh0 pm list packages | grep -q "package:$S" && break; sleep 3; done
GTV=0; sh0 pm path "$S" | grep -q TwoPanel && GTV=1
# no network: the app's default server is production — nothing may reach it from a test
# Two independent guards: radios off (Wi-Fi / data / airplane mode), and the emulator runs with «-dns-server
# 127.0.0.1» so no host name resolves — the app reaches its server only by name (production booking.hotelcorali.gr).
# (The API 34 images bring Wi-Fi back now and then; the name guard does not depend on it.)
adb shell svc wifi disable >/dev/null 2>&1; adb shell cmd wifi set-wifi-enabled disabled >/dev/null 2>&1; adb shell svc data disable >/dev/null 2>&1
adb shell settings put global airplane_mode_on 1 >/dev/null 2>&1; adb shell cmd connectivity airplane-mode enable >/dev/null 2>&1; sleep 5
# (the API 34 android-tv image sometimes drops adb for a while after the radio change: wait for it, and repeat the
#  check ONLY when the answer came from adb itself — a resolving name still fails at once)
for i in 1 2 3 4 5 6; do
  ready >/dev/null || true
  dns="$(adb shell ping -c 1 -W 2 booking.hotelcorali.gr 2>&1 | tr -d '\r')"
  [[ "$dns" == "adb: "* || "$dns" == *"device offline"* || "$dns" == *"no devices"* ]] || break
  adb reconnect offline >/dev/null 2>&1; sleep 10
done
if [[ "$dns" == *"unknown host"* || "$dns" == *"bad address"* ]]; then ok "the production server's name does not resolve (no DNS): nothing can reach production"
else bad "the production server's name resolves ($dns): test aborted before installing"; echo "ACCOUNT CLEANUP: FAIL" | tee -a "$R"; exit 1; fi
adb shell ping -c 1 -W 2 8.8.8.8 >/dev/null 2>&1 && info "radio: an IP address still answers (the image re-enabled Wi-Fi); no name resolves, so the app cannot reach any server" || ok "radio: emulator offline"

# ---- installs: the test-variant app, the component (same TEST key), the fixture app
for f in corali-tv-ACCTTEST.apk accountcleanup-TEST.apk poc.apk; do for i in 1 2 3 4 5; do adb install -r "$IN/$f" >/dev/null 2>&1 && break; sleep 5; done; done
sh0 pm path gr.hotelcorali.tv | grep -q '^package:' && sh0 pm path $C | grep -q '^package:' && sh0 pm path gr.hotelcorali.accountpoc | grep -q '^package:' && ok "installed: app (test variant), cleanup component, fixture app" || { bad "install"; echo "ACCOUNT CLEANUP: FAIL" | tee -a "$R"; exit 1; }
sh0 dumpsys package $C | grep -q "gr.hotelcorali.tv.permission.ACCOUNT_CLEANUP: granted=true" && ok "the component holds the signature permission (same key as the app)" || bad "signature permission not granted to the component: $(sh0 dumpsys package $C | grep -i ACCOUNT_CLEANUP | head -2)"

# ---- C11 the surface: nothing a guest or another app can open
comp="$(sh0 dumpsys package $C | grep -cE "[0-9a-f]{6,8} $C/" || true)"
[[ "$comp" == 0 ]] && ok "C11 the component has no activity / service / receiver / provider (only the instrumentation)" || bad "C11 component exposes $comp entries"
cc="$(sh0 content call --uri content://gr.hotelcorali.tv.cleanup --method plan --arg 0123456789abcdef0123456789abcdef)"
[[ "$cc" == *"SecurityException"* || "$cc" == *"Permission Denial"* ]] && ok "C11 the provider refuses the shell (signature permission): ${cc:0:90}" || bad "C11 provider answered the shell: $cc"

# ---- fixtures: the hotel's (protected) account, then the baseline, then the guests; Settings locked as on a hotel TV
RND="$(openssl rand -hex 3)"; HOTEL="hotel.$RND@poc.invalid"; HH="$(h1 "$HOTEL" gr.hotelcorali.poc.a)"
seed "a:$HOTEL" "$HH" || bad "hotel fixture"
BASE="$(hashes | paste -sd, -)"
[[ ",$BASE," == *",$HH,"* ]] && ok "baseline: $(echo "$BASE" | tr ',' '\n' | grep -c .) accounts incl. the hotel test account" || bad "baseline without the hotel account"
adb shell pm disable-user --user 0 $S >/dev/null 2>&1; locked && ok "Settings locked (as on a hotel TV)" || bad "could not lock Settings"
G1="guest1.$RND@poc.invalid"; G2="guest2.$RND@poc.invalid"; G3="guest3.$RND@poc.invalid"
GH1="$(h1 "$G1" gr.hotelcorali.poc.a)"; GH2="$(h1 "$G2" gr.hotelcorali.poc.a)"; GH3="$(h1 "$G3" gr.hotelcorali.poc.b)"
seed "a:$G1" "$GH1" && seed "a:$G2" "$GH2" && seed "b:$G3" "$GH3" && ok "three disposable guest accounts (two types) added after the baseline" || bad "guest fixtures"
guests() { local n=0; for g in "$GH1" "$GH2" "$GH3" "${GH4:-x}"; do has "$g" && n=$((n + 1)); done; echo $n; }

# ---- the shipped step on the runner
HK="$OUT/hostkey"; HC="$OUT/hostcls"; mkdir -p "$HK" "$HC"
J="${ANDROID_JAR:?}"
if ! { openssl pkcs8 -topk8 -nocrypt -in "$HOME/.android/adbkey" -outform DER -out "$HK/corali_self_adb.pk8" 2>/dev/null \
   && javac -nowarn --release 8 -encoding UTF-8 -cp "$J" -d "$HC" "$SRC/src/gr/hotelcorali/tv/PrivacyParse.java" "$SRC/src/gr/hotelcorali/tv/SelfAdbProbe.java" "$SRC/src/gr/hotelcorali/tv/LockUsers.java" "$SRC/src/gr/hotelcorali/tv/LockWatch.java" "$SRC/src/gr/hotelcorali/tv/AccountCleanup.java" "$SRC/test/HostAccountTest.java" "$SRC/test/HostAdbService.java" "$SRC/test/HostLockWatchTest.java" 2>"$OUT/javac.txt"; }; then
  bad "could not prepare (adb key / javac): $(head -3 "$OUT/javac.txt")"; echo "ACCOUNT CLEANUP: FAIL" | tee -a "$R"; exit 1
fi
ha() { ready >/dev/null; adb logcat -c; adb kill-server >/dev/null 2>&1; sleep 2; timeout 1500 java -cp "$HC:$J" gr.hotelcorali.tv.HostAccountTest "$HK" 5555 "$@" > "$OUT/last-run.txt" 2>&1; adb start-server >/dev/null 2>&1; ready >/dev/null; sleep 2
  adb logcat -d -s CoraliAcct:I CoraliAcctTest:I 2>/dev/null | tr -d '\r' | tail -60 > "$OUT/last-log.txt"
  { echo "---- run $*"; cat "$OUT/last-run.txt" "$OUT/last-log.txt"; } >> "$OUT/runs-log.txt"
  # review: the offline guard holds after EVERY run (not only before the installs), and every run that began also
  # ended cleanly at the provider (the fixture «end» broadcast answered)
  local d; d="$(adb shell ping -c 1 -W 2 booking.hotelcorali.gr 2>&1 | tr -d '\r')"
  [[ "$d" == *"unknown host"* || "$d" == *"bad address"* ]] || { echo "FAIL  the production server's name resolves after a run ($d)" | tee -a "$R" >&2; touch "$OUT/ha-fail"; }
  [[ "$(grep -c '^STEP begin' "$OUT/last-run.txt")" == "$(grep -c '^STEP end ok' "$OUT/last-run.txt")" ]] || { echo "FAIL  a run began but did not end cleanly at the provider" | tee -a "$R" >&2; touch "$OUT/ha-fail"; }
  grep '^ACCOUNTS' "$OUT/last-run.txt" | tail -1; }
# a device-side watcher (started BEFORE the run, survives the adb server restart): after the component's first
# authorization, kill it (crash) or kill «am instrument» (= the ADB stream lost)
watcher() { adb logcat -c; adb shell "setsid nohup sh -c 'for i in \$(seq 1 1500); do logcat -d -s CoraliAcct:I | grep -q \"authorize(first) = true\" && { sleep 1; $1; log -t CoraliAcctTest WATCHER_FIRED; exit; }; sleep 0.2; done' </dev/null >/dev/null 2>&1 &"; }
state() { echo "guests=$(guests) hotel=$(has "$HH" && echo yes || echo NO) locked=$(locked && echo yes || echo NO)"; }

if [[ $GTV == 1 ]]; then
  # Google TV: Google's own accounts screen lists Google accounts only — the test accounts are NOT there
  r="$(ha "$BASE" yes on)"; echo "      GTV $r · $(state)" | tee -a "$R"
  [[ "$r" == *"UNSUPPORTED_UI"* && "$(guests)" == 3 ]] && locked && grep -q "STEP revoke" "$OUT/last-run.txt" && ok "GTV the accounts are not on Google's screen → UNSUPPORTED_UI, capability revoked, nothing removed, Settings locked again" || bad "GTV: $r · $(state)"
  info "removal of a REAL Google account by this component on Google TV: not run here (needs the owner's phone for the disposable accounts' sign-in); the same screens were proven with the POC (run 47142100360, H4)"
else
  r="$(ha "$BASE" yes off)"; echo "      C1 $r" | tee -a "$R"
  [[ "$r" == "ACCOUNTS UNSUPPORTED detected=3 removed=0 remaining=3 relock=NOT_NEEDED"* && "$(guests)" == 3 ]] && locked && ! grep -q "STEP begin" "$OUT/last-run.txt" && ok "C1 switch off: UNSUPPORTED, nothing unlocked, no run, nothing removed" || bad "C1: $r · $(state)"

  r="$(ha "$BASE" no on)"; echo "      C2 $r" | tee -a "$R"
  [[ "$r" == "ACCOUNTS NOT_AUTHORIZED"* && "$(guests)" == 3 ]] && locked && ! grep -q "STEP begin" "$OUT/last-run.txt" && ok "C2 the PMS says no: NOT_AUTHORIZED, nothing unlocked, nothing removed" || bad "C2: $r · $(state)"

  r="$(ha "$BASE" firstOnly on)"; echo "      C3 $r" | tee -a "$R"
  [[ "$r" == "ACCOUNTS NOT_AUTHORIZED"*"relock=RESTORED"* && "$(guests)" == 3 ]] && has "$HH" && locked && grep -q "authorize account-confirm → false" "$OUT/runs-log.txt" && ok "C3 refused at the destructive confirmation (whole UI path walked, PMS asked again): nothing removed, Settings locked again" || bad "C3: $r · $(state)"

  watcher "am force-stop $C"
  r="$(ha "$BASE" yes on)"; echo "      C4 $r" | tee -a "$R"
  if grep -q WATCHER_FIRED "$OUT/runs-log.txt"; then
    [[ "$r" == "ACCOUNTS INTERRUPTED"*"relock=RESTORED"* && "$(guests)" == 3 ]] && has "$HH" && locked && ok "C4 the component crashed mid-run: INTERRUPTED, nothing removed, Settings locked again" || bad "C4: $r · $(state)"
  else bad "C4 the crash was not injected (watcher did not fire): $r"; fi
  adb shell am force-stop $C >/dev/null 2>&1

  watcher "pkill -f commands[.]am[.]Am"
  r="$(ha "$BASE" yes on)"; echo "      C5 $r" | tee -a "$R"
  if grep -c WATCHER_FIRED "$OUT/runs-log.txt" | grep -q 2; then
    [[ "$r" == "ACCOUNTS INTERRUPTED"*"relock=RESTORED"* && "$(guests)" == 3 ]] && has "$HH" && locked && ok "C5 the ADB stream lost mid-run: INTERRUPTED, no late confirmation, nothing removed, Settings locked again" || bad "C5: $r · $(state)"
  else bad "C5 the stream loss was not injected (watcher did not fire): $r"; fi
  adb shell am force-stop $C >/dev/null 2>&1

  # snapshots for the post-cleanup validation
  snap() { mkdir -p "$1"; sh0 pm list packages | sort > "$1/packages.txt"; sh0 pm list users | grep -o 'UserInfo{[0-9]*:[^:]*' | sort > "$1/users.txt"
    { sh0 settings get secure screensaver_components; sh0 settings get secure screensaver_enabled; sh0 settings get secure screensaver_activate_on_sleep; } > "$1/ambient.txt"
    sh0 pm list packages -d --user 0 | sort > "$1/disabled.txt"; sh0 dumpsys connectivity | grep -E "NetworkAgentInfo\{|Active default network" | sed -E 's/[0-9]+ms//g' | head -5 > "$1/network.txt"; }
  snap "$OUT/before"
  r="$(ha "$BASE" yes on)"; echo "      C6 $r" | tee -a "$R"
  [[ "$r" == "ACCOUNTS REMOVED_VERIFIED detected=3 removed=3 remaining=0 relock=RESTORED"* ]] && ok "C6 three guest accounts removed ONE AT A TIME through the official Settings flow, each verified by a fresh read" || bad "C6: $r · $(state)"
  [[ "$(grep -c "STEP begin" "$OUT/last-run.txt")" == 3 ]] && ok "C6 one run (nonce) per account" || bad "C6 runs: $(grep -c 'STEP begin' "$OUT/last-run.txt")"
  snap "$OUT/after"
  [[ "$(guests)" == 0 ]] && ok "V all disposable guest accounts are gone (independent read)" || bad "V guests left: $(guests)"
  has "$HH" && ok "V the hotel's (protected) account is still there" || bad "V hotel account LOST"
  [[ "$(hashes | paste -sd, -)" == "$BASE" ]] && ok "V the accounts are exactly the baseline again" || bad "V accounts differ from the baseline"
  for f in packages users disabled ambient network; do diff -q "$OUT/before/$f.txt" "$OUT/after/$f.txt" >/dev/null && ok "V unchanged: $f" || bad "V changed: $f $(diff "$OUT/before/$f.txt" "$OUT/after/$f.txt" | head -4 | tr '\n' ' ')"; done
  locked && ok "V Settings locked again (verified by an independent read)" || bad "V Settings not locked"
  info "not provable on this offline emulator: internet / PMS reachability (covered by the H4 run with network: VALIDATED), Ambient Mode RENDERING (only its settings are compared), streaming-app sign-outs (PrivacyAgent's «pm clear», a separate step)"

  r="$(ha "$BASE" yes on)"; echo "      C7 $r" | tee -a "$R"
  [[ "$r" == "ACCOUNTS NONE detected=0"* ]] && ! grep -q "STEP begin" "$OUT/last-run.txt" && ! grep -q "STEP window" "$OUT/last-run.txt" && locked && ok "C7 repeated job: NONE, nothing unlocked or run" || bad "C7: $r"

  G4="guest4.$RND@poc.invalid"; GH4="$(h1 "$G4" gr.hotelcorali.poc.a)"; seed "a:$G4" "$GH4"
  for k in window_animation_scale transition_animation_scale animator_duration_scale; do adb shell settings put global $k 3; done
  r="$(ha "$BASE" yes on)"; echo "      C8 $r" | tee -a "$R"
  for k in window_animation_scale transition_animation_scale animator_duration_scale; do adb shell settings put global $k 0; done
  [[ "$r" == "ACCOUNTS REMOVED_VERIFIED detected=1 removed=1"* ]] && ! has "$GH4" && has "$HH" && locked && ok "C8 delayed UI (animations ×3): removed and verified" || bad "C8: $r · $(state)"

  # C9 a component signed with ANOTHER key: Android does not grant it the signature permission; the provider refuses it
  G5="guest5.$RND@poc.invalid"; GH5="$(h1 "$G5" gr.hotelcorali.poc.a)"; seed "a:$G5" "$GH5"
  adb uninstall $C >/dev/null 2>&1; adb install "$IN/accountcleanup-OTHERKEY.apk" >/dev/null 2>&1
  r="$(ha "$BASE" yes on)"; echo "      C9 $r" | tee -a "$R"
  [[ "$r" != *"REMOVED_VERIFIED"* && "$r" == *"remaining=1"* ]] && has "$GH5" && locked && grep -q "NO_PLAN" "$OUT/last-run.txt" "$OUT/last-log.txt" && ok "C9 another key: no plan, nothing removed, Settings locked again" || bad "C9: $r · guest5 $(has "$GH5" && echo present || echo GONE)"
  adb uninstall $C >/dev/null 2>&1; adb install "$IN/accountcleanup-TEST.apk" >/dev/null 2>&1

  # C10 started directly (as a guest with ADB, or a replay) with a made-up nonce: no live run → nothing
  adb shell pm enable --user 0 $S >/dev/null 2>&1
  o="$(timeout 120 adb shell "am instrument -w -e nonce $(openssl rand -hex 16) $C/.AccountUiCleanup" 2>&1 | tr -d '\r' | grep '^INSTRUMENTATION_RESULT: result=' | tail -1)"
  adb shell pm disable-user --user 0 $S >/dev/null 2>&1
  [[ "$o" == *"ABORT NO_PLAN"* ]] && has "$GH5" && ok "C10 direct start with a made-up nonce: ${o#INSTRUMENTATION_RESULT: }, nothing removed" || bad "C10: $o"
  adb shell "am instrument -w -e mode drop -e drop 'a:$G5' $POC" >/dev/null 2>&1

  # C12 (v207 final) OWNERSHIP: two new accounts, only one proven the guest's by the registry (stub); the other
  # (UNKNOWN — e.g. added while staff had Settings open) is NOT removed although it is absent from the baseline
  G6="guest6.$RND@poc.invalid"; GH6="$(h1 "$G6" gr.hotelcorali.poc.a)"; seed "a:$G6" "$GH6"
  G7="guest7.$RND@poc.invalid"; GH7="$(h1 "$G7" gr.hotelcorali.poc.a)"; seed "a:$G7" "$GH7"
  r="$(ha "$BASE" yes on "$GH6")"; echo "      C12 $r" | tee -a "$R"
  [[ "$r" == "ACCOUNTS PARTIAL detected=1 removed=1 remaining=0 relock=RESTORED unclassified=1 error=UNCLASSIFIED"* ]] && has "$GH6" && ! has "$GH7" && has "$HH" && locked && [[ "$(grep -c "STEP begin" "$OUT/last-run.txt")" == 1 ]] \
    && ok "C12 registry: the UNKNOWN account stays (PARTIAL / UNCLASSIFIED, staff decide), only the proven guest account removed" || bad "C12: $r · $(state)"
  r="$(ha "$BASE" yes on "$GH6")"; echo "      C12b $r" | tee -a "$R"
  [[ "$r" == "ACCOUNTS UNCLASSIFIED detected=0 removed=0 remaining=0"*"unclassified=1"* ]] && has "$GH6" && locked && ! grep -q "STEP window" "$OUT/last-run.txt" \
    && ok "C12b only an UNKNOWN account left: UNCLASSIFIED, Settings never unlocked, nothing removed" || bad "C12b: $r · $(state)"
  adb shell "am instrument -w -e mode drop -e drop 'a:$G6' $POC" >/dev/null 2>&1

  # ---- certification gate 2: integrated failures under a running step (the agent's engine on the runner + the app's
  # provider on the emulator = the paired agent; the PMS is simulated: registry stub + «authorize» answers)
  #   F1 the AGENT dies mid-run (engine process killed -9 AND the app crashed) while Settings is unlocked for the run
  #   F2 adbd itself RESTARTS mid-run (a real daemon interruption: «tcpip:5555», adbd's pid changes)
  #   after each: a fresh agent process's lock watch (the shipped LockWatch, no memory of the run) locks Settings again
  #   F3 the next run recovers: the remaining guest accounts removed and verified; the hotel account kept
  G8="guest8.$RND@poc.invalid"; GH8="$(h1 "$G8" gr.hotelcorali.poc.a)"; seed "a:$G8" "$GH8"
  G9="guest9.$RND@poc.invalid"; GH9="$(h1 "$G9" gr.hotelcorali.poc.b)"; seed "b:$G9" "$GH9"
  fg() { local n=0; for g in "$GH8" "$GH9"; do has "$g" && n=$((n + 1)); done; echo $n; }
  relock() { adb kill-server >/dev/null 2>&1; sleep 2; timeout 180 java -cp "$HC:$J" gr.hotelcorali.tv.HostLockWatchTest "$HK" 5555 watch 2>&1 | grep -E '^WATCH' | tail -1; adb start-server >/dev/null 2>&1; ready >/dev/null; sleep 2; }
  # hx <kill|adbd>: the step runs in the background; 1 s after Settings was unlocked for it, the failure is injected
  hx() { ready >/dev/null; adb logcat -c; adb kill-server >/dev/null 2>&1; sleep 2
    # the engine is started WITHOUT a wrapper so its own pid is killed (timeout(1) would only lose its child); the
    # log is opened in append mode so the injection note is never overwritten
    : > "$OUT/last-run.txt"; java -cp "$HC:$J" gr.hotelcorali.tv.HostAccountTest "$HK" 5555 "$BASE" yes on >> "$OUT/last-run.txt" 2>&1 & local pid=$!
    local i; for i in $(seq 1 1500); do grep -q '^STEP window open' "$OUT/last-run.txt" && break; kill -0 $pid 2>/dev/null || break; sleep 0.2; done
    sleep 1; local alive=no; kill -0 $pid 2>/dev/null && alive=yes; grep -q '^STEP window close' "$OUT/last-run.txt" && alive="$alive window_already_closed"
    echo "INJECT $1 at $(grep -c '^STEP' "$OUT/last-run.txt") steps engine_alive=$alive" >> "$OUT/last-run.txt"
    if [[ $1 == kill ]]; then kill -9 $pid 2>/dev/null; java -cp "$HC:$J" gr.hotelcorali.tv.HostAdbService "$HK" 5555 "shell:am crash gr.hotelcorali.tv" >> "$OUT/inject.txt" 2>&1
      sleep 1; kill -0 $pid 2>/dev/null && echo "ENGINE STILL ALIVE" >> "$OUT/last-run.txt"
    else java -cp "$HC:$J" gr.hotelcorali.tv.HostAdbService "$HK" 5555 "tcpip:5555" >> "$OUT/inject.txt" 2>&1; fi
    ( sleep 900; kill -9 $pid 2>/dev/null ) & local guard=$!; wait $pid 2>/dev/null; kill $guard 2>/dev/null; sleep 5; adb start-server >/dev/null 2>&1; ready >/dev/null; sleep 3
    { echo "---- F $1"; cat "$OUT/last-run.txt"; } >> "$OUT/runs-log.txt"; grep '^ACCOUNTS' "$OUT/last-run.txt" | tail -1; }

  hx kill >/dev/null; r="$(grep '^ACCOUNTS' "$OUT/last-run.txt" | tail -1)"
  wl="$(locked && echo locked || echo UNLOCKED)"; echo "      F1 killed: result='${r:-none (process killed)}' · after the crash Settings $wl · guests $(fg)/2" | tee -a "$R"
  grep -q '^INJECT kill .* engine_alive=yes$' "$OUT/last-run.txt" && grep -q '^STEP window open' "$OUT/last-run.txt" && ! grep -q 'ENGINE STILL ALIVE' "$OUT/last-run.txt" && [[ -z "$r" ]] \
    && ok "F1 the engine was killed (-9, no result written) and the app crashed while Settings was open for the run" || bad "F1 the crash was not injected while Settings was open for the run (result '$r')"
  w="$(relock)"; echo "      F1 restart: $w" | tee -a "$R"
  has "$HH" && locked && [[ "$w" == "WATCH full=true"* ]] && ok "F1 agent killed mid-run (engine -9 + app crash): hotel account kept, a fresh agent's lock watch locks Settings again (no memory of the run needed)" || bad "F1: $w · $(state)"

  p1="$(sh0 pidof adbd)"
  hx adbd >/dev/null; r="$(grep '^ACCOUNTS' "$OUT/last-run.txt" | tail -1)"; p2="$(sh0 pidof adbd)"
  echo "      F2 adbd pid $p1 → $p2 · result='${r:-none}' · guests $(fg)/2 · $(cat "$OUT/inject.txt" | tail -1)" | tee -a "$R"
  [[ -n "$p1" && -n "$p2" && "$p1" != "$p2" ]] && ok "F2 adbd really restarted under the running step (pid $p1 → $p2)" || bad "F2 adbd was not restarted (pid $p1 → $p2)"
  # the step never reports a removal it did not verify by a fresh read after the interruption
  if [[ "$r" == *"REMOVED_VERIFIED"* ]]; then [[ "$(fg)" == 0 ]] && ok "F2 the step completed across the restart and verified it by a fresh read" || bad "F2 REMOVED_VERIFIED with guests left"
  else n="$(echo "$r" | grep -oE 'removed=[0-9]+' | cut -d= -f2)"; [[ -n "$r" && -n "$n" && "$n" == "$((2 - $(fg)))" ]] && ok "F2 interrupted (${r:-no result}): no unverified removal reported" || bad "F2: $r · guests $(fg)"; fi
  w="$(relock)"; echo "      F2 restart: $w" | tee -a "$R"
  has "$HH" && locked && [[ "$w" == "WATCH full=true"* ]] && ok "F2 after the daemon restart: hotel account kept, Settings locked again by the lock watch" || bad "F2: $w · $(state)"

  left="$(fg)"; r="$(ha "$BASE" yes on)"; echo "      F3 ($left left) $r" | tee -a "$R"
  [[ "$(fg)" == 0 ]] && has "$HH" && locked && { [[ "$left" -gt 0 && "$r" == "ACCOUNTS REMOVED_VERIFIED detected=$left removed=$left"* ]] || [[ "$left" == 0 && "$r" == "ACCOUNTS NONE"* ]]; } && ok "F3 the next run recovers: the guest accounts are gone (verified), the hotel account kept, Settings locked" || bad "F3: $r · guests $(fg) · $(state)"
fi

# fixtures out (the harness's own account types only)
adb shell "am instrument -w -e mode wipe $POC" >/dev/null 2>&1
adb shell pm enable --user 0 $S >/dev/null 2>&1
[[ -f "$OUT/ha-fail" ]] && fails=$((fails + 1)) # ha() runs in a subshell: its own FAILs are counted here
[[ $fails -eq 0 ]] && echo "ACCOUNT CLEANUP: PASS" | tee -a "$R" || echo "ACCOUNT CLEANUP: FAIL ($fails)" | tee -a "$R"
exit $((fails > 0))
