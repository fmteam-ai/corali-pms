#!/usr/bin/env bash
# v207 TEST ONLY (GitHub Actions Android TV emulator, NO network). Never run against a real TV.
#
# Corali TV 1.28 — the SHIPPED ProfileCleaner (guest-profile removal at check-out), compiled for the JVM and run on the
# runner against the emulator's REAL adbd (127.0.0.1:5555, the runner's trusted adb key — the same ADB wire protocol and
# allow-listed commands the app sends to its own adbd on a TV).
#
# Final technical review (3/12/2026): only a Google TV profile (type com.android.tv.profile, flags 0x1010, parent user 0,
# created within the stay) may be removed.
#   N1 a FULL secondary user (0x400) created «within the stay» → never a candidate (NONE), untouched
#   With a real com.android.tv.profile user (only if this image has the type; otherwise reported, not claimed):
#   P0 «dumpsys user» shows Type: com.android.tv.profile, parentId=0, flags 1010 (the format the parser reads)
#   G1 switch off → DISABLED, nothing removed
#   G2 the profile in the baseline (stands for the Xiaomi 113's user 10) → NONE, untouched
#   G3 created BEFORE the stay (stay 1 ms) → UNPROVEN NOT_CREATED_IN_STAY, untouched
#   G4 switch on, created within the stay → DONE, verified by an independent list; user 0 untouched
#   G6 nothing left → NONE
#   G7 a baseline without user 0 → nothing classified
# REQUIRE_TV_PROFILE=1: an image without the type is a FAIL (used for the newer images that must have it).
#   bash android-tv/test/emulator-profile-check.sh <report dir>
set -uo pipefail
OUT="$1"; mkdir -p "$OUT"; R="$OUT/profiles.txt"; : > "$R"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
fails=0
ok()   { echo "PASS  $*" | tee -a "$R"; }
bad()  { echo "FAIL  $*" | tee -a "$R"; fails=$((fails + 1)); }
info() { echo "INFO  $*" | tee -a "$R"; }
echo "emulator: $(adb shell getprop ro.build.fingerprint | tr -d '\r') · sdk $(adb shell getprop ro.build.version.sdk | tr -d '\r') · SELinux $(adb shell getenforce | tr -d '\r')" | tee -a "$R"
HK="$OUT/hostkey-p"; HC="$OUT/hostcls-p"; mkdir -p "$HK" "$HC"
if ! { openssl pkcs8 -topk8 -nocrypt -in "$HOME/.android/adbkey" -outform DER -out "$HK/corali_self_adb.pk8" 2>/dev/null \
   && javac -nowarn --release 8 -encoding UTF-8 -sourcepath "$SRC/src" -d "$HC" "$SRC/src/gr/hotelcorali/tv/PrivacyParse.java" "$SRC/src/gr/hotelcorali/tv/SelfAdbProbe.java" "$SRC/src/gr/hotelcorali/tv/LockUsers.java" "$SRC/src/gr/hotelcorali/tv/LockWatch.java" "$SRC/src/gr/hotelcorali/tv/ProfileCleaner.java" "$SRC/test/HostProfileTest.java" 2>"$OUT/p-javac.txt"; }; then
  bad "could not prepare (adb key / javac): $(head -3 "$OUT/p-javac.txt" 2>/dev/null)"; echo "PROFILE CHECK: FAIL" | tee -a "$R"; exit 1
fi
# adb back online after the runner's adb server was stopped for the JVM client (Android 14 images take longer: «device offline»)
ready() { timeout 120 adb wait-for-device >/dev/null 2>&1; for i in $(seq 1 60); do [[ "$(adb shell echo ok 2>/dev/null | tr -d '\r')" == ok ]] && return 0; adb reconnect offline >/dev/null 2>&1; sleep 2; done; echo "INFO  adb did not come back online" | tee -a "$R"; return 1; }
hp() { adb kill-server >/dev/null 2>&1; sleep 2; timeout 180 java -cp "$HC" gr.hotelcorali.tv.HostProfileTest "$HK" 5555 "$@" 2>&1 | grep -E '^(IDS|PROFILES|DIAG)'; adb start-server >/dev/null 2>&1; ready >/dev/null; sleep 3; }
# a transient emulator read error is a SAFE refusal (UNREADABLE, nothing touched): reported as INFO and read once more
hpr() { local o; o="$(hp "$@")"; if [[ "$o" == *"PROFILES UNREADABLE"* ]]; then echo "INFO  transient read refused safely, read again: $(echo "$o" | tr '\n' ' ')" >> "$R"; o="$(hp "$@")"; fi; echo "$o"; }
# the user list, read again until Android answers with user 0 in it (right after an adb reconnect the package service can fail)
users() { local o=""; for i in $(seq 1 30); do o="$(adb shell pm list users 2>/dev/null | tr -d '\r')"; [[ "$o" == *"UserInfo{0:"* ]] && break; sleep 2; done; echo "$o" | grep -o 'UserInfo{[0-9]*' | grep -o '[0-9]*' | sort -n | tr '\n' ' '; }
# create a test user / profile, retried (the package service can answer «Broken pipe» right after boot)
create() { local o="" name="${@: -1}" e; for i in 1 2 3 4 5 6; do o="$(adb shell pm create-user "$@" 2>&1 | tr -d '\r')"; [[ "$o" == *"id "[0-9]* ]] && break
  e="$(adb shell pm list users 2>/dev/null | tr -d '\r' | grep -o "UserInfo{[0-9]*:$name:" | grep -o '[0-9]*' | head -1)"; [[ -n "$e" ]] && { o="created (answer lost) id $e"; break; }; sleep 5; done; echo "$o"; }
rmuser() { for i in 1 2 3 4 5; do adb shell pm remove-user "$1" >/dev/null 2>&1; sleep 2; has "$1" || return 0; done; return 1; }
has() { [[ -n "$1" && " $(users) " == *" $1 "* ]]; }
idof() { grep -o 'id [0-9]*' | grep -o '[0-9]*' | head -1; }
info "max users $(adb shell getprop fw.max_users | tr -d '\r') · users now: $(adb shell pm list users | tr -d '\r' | grep UserInfo | tr -d '\t' | tr '\n' ' ')"
# the Google TV image creates a user of its OWN (seen as id 10) some time after boot: wait until the user list has been
# stable for 3 reads 20 s apart (max ~4 min) so that user is IN the baseline, exactly like the Xiaomi 113's user 10
prev=""; same=0; for i in $(seq 1 12); do cur="$(users)"; [[ "$cur" == "$prev" ]] && same=$((same + 1)) || same=0; prev="$cur"; [[ $same -ge 2 ]] && break; sleep 20; done
info "users settled: $prev"
for u in $prev; do [[ "$u" == 0 ]] || adb shell dumpsys user | tr -d '\r' | grep -A2 "UserInfo{$u:" | sed "s/^/      system user $u: /" | tee -a "$R"; done
BASE0="$(users | tr ' ' ',' | sed 's/,$//')"   # the emulator's own users = this run's guest-free baseline

# N1 — a FULL secondary user, created right now (so «within the stay»): not a Google TV profile → never removable
F="$(create corali-full-test | idof)"
if [[ -n "$F" ]]; then
  n1="$(hpr run on "$BASE0")"; echo "      N1 $n1" | tee -a "$R"; ready
  [[ "$n1" == *"PROFILES NONE detected=0"* ]] && has "$F" && ok "N1 full secondary user $F (0x400) created in the stay: not a Google TV profile → never a candidate, untouched" || bad "N1: $n1 / users $(users)"
  ready; rmuser "$F" && info "N1 test user $F removed by the test harness" || bad "N1 cleanup: test user $F still there"
else
  info "N1 not run: this image did not create a full secondary user"
fi

# A real Google TV profile, if this image defines the user type
ready || bad "adb offline before the Google TV profile cases"
mk="$(create --user-type com.android.tv.profile --profileOf 0 corali-guest-tvp)"
U="$(echo "$mk" | idof)"
if [[ -z "$U" ]]; then
  info "this image cannot create a com.android.tv.profile user: «$(echo "$mk" | head -2 | tr '\n' ' ')»"
  if [[ "${REQUIRE_TV_PROFILE:-0}" == 1 ]]; then bad "REQUIRED: a Google TV profile could not be created on this image"; else info "Google TV profile cases NOT RUN on this image (covered by the JVM test with Android 14 output)"; fi
else
  ready; dump="$(adb shell dumpsys user | tr -d '\r' | grep -A3 "UserInfo{$U:")"
  echo "$dump" | sed 's/^/      P0 /' | tee -a "$R"
  [[ ( "$dump" == *"UserInfo{$U:corali-guest-tvp:1010}"* || "$dump" == *"UserInfo{$U:corali-guest-tvp:1000}"* ) && "$dump" == *"parentId=0"*"Type: com.android.tv.profile"* ]] && ok "P0 real Google TV profile $U: flags PROFILE (1000 before its first start, 1010 after), parentId=0, Type: com.android.tv.profile (the format the parser reads)" || bad "P0 unexpected dumpsys user format for $U"
  g1="$(hpr run off "$BASE0")"; echo "      G1 $g1" | tee -a "$R"
  [[ "$g1" == *"PROFILES DISABLED detected=1 removed=0"* ]] && has "$U" && ok "G1 switch off: Google TV profile $U detected, NOT removed" || bad "G1: $g1 / users $(users)"
  g2="$(hpr run on "$BASE0,$U")"; echo "      G2 $g2" | tee -a "$R"
  [[ "$g2" == *"PROFILES NONE detected=0"* ]] && has "$U" && ok "G2 a baseline Google TV profile (as the 113's user 10) is never the guest's: untouched" || bad "G2: $g2 / users $(users)"
  g3="$(hpr run on "$BASE0" 1)"; echo "      G3 $g3" | tee -a "$R"
  [[ "$g3" == *"PROFILES UNPROVEN detected=1 removed=0"*"NOT_CREATED_IN_STAY"* ]] && has "$U" && ok "G3 created before the stay: kept (UNPROVEN)" || bad "G3: $g3 / users $(users)"
  g7="$(hp run on "$U")"; echo "      G7 $g7" | tee -a "$R"
  [[ "$g7" == *"PROFILES UNREADABLE"* || "$g7" == *"PROFILES NONE detected=0"* ]] && has "$U" && ok "G7 a baseline without user 0 classifies nothing" || bad "G7: $g7 / users $(users)"
  g4="$(hpr run on "$BASE0")"; echo "      G4 $g4" | tee -a "$R"
  [[ "$g4" == *"PROFILES DONE detected=1 removed=1 failed=0 kept=0 remaining=0"* ]] && ok "G4 PASS: the shipped code removed the disposable Google TV guest profile $U (com.android.tv.profile 0x1010) and verified it" || bad "G4: $g4"
  ! has "$U" && ok "G4 independent read: profile $U gone" || bad "G4 profile $U still listed: $(users)"
  has 0 && ok "G4 user 0 untouched" || bad "G4 user 0 missing: $(users)"
  g6="$(hpr run on "$BASE0")"; echo "      G6 $g6" | tee -a "$R"
  [[ "$g6" == *"PROFILES NONE detected=0"* ]] && ok "G6 nothing left: NONE" || bad "G6: $g6"
  has "$U" && rmuser "$U"
fi
# end state: every baseline user still there and no TEST user left. A user that the SYSTEM created during the run (not
# the test, not ProfileCleaner) is reported with its type — never hidden, never removed
ready; NOW="$(users)"; lost=""; extra=""
for u in ${BASE0//,/ }; do [[ " $NOW " == *" $u "* ]] || lost+="$u "; done
for u in $NOW; do [[ ",$BASE0," == *",$u,"* ]] || extra+="$u "; done
for u in $extra; do adb shell dumpsys user | tr -d '\r' | grep -A2 "UserInfo{$u:" | sed "s/^/      appeared during the run: /" | tee -a "$R"; done
[[ -z "$lost" ]] && ok "every baseline user is still there: $BASE0" || bad "baseline user(s) LOST: $lost (now $NOW)"
testleft=""; for u in $extra; do adb shell pm list users | tr -d '\r' | grep -q "UserInfo{$u:corali-" && testleft+="$u "; done
[[ -z "$testleft" ]] && ok "no test user left behind${extra:+ (system-created during the run, untouched: $extra)}" || bad "test user(s) left: $testleft"
rm -rf "$HK"
[[ $fails -eq 0 ]] && echo "PROFILE CHECK: PASS" | tee -a "$R" || echo "PROFILE CHECK: FAIL ($fails)" | tee -a "$R"
exit $((fails > 0))
