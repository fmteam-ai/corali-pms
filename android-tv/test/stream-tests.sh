#!/usr/bin/env bash
# 1.24 (v207): SelfAdbProbe.installStream against the fake adbd (android-tv/test/fake-adbd-install.mjs) in every mode.
#   bash android-tv/test/stream-tests.sh <java classpath with the compiled app + UpdateTest>
set -uo pipefail
CP="$1"; HERE="$(cd "$(dirname "$0")" && pwd)"; T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fails=0; port=5700
run() { # mode bytes expected-RESULT-prefix expected-fake-line
  port=$((port + 1))
  node "$HERE/fake-adbd-install.mjs" $port "$1" "$2" > "$T/fake.txt" 2>&1 & local fp=$!
  for i in $(seq 1 50); do grep -q listening "$T/fake.txt" && break; sleep 0.1; done
  local r; r="$(timeout 90 java -cp "$CP" gr.hotelcorali.tv.UpdateTest "$T/key" $port "$1" "$2" 2>/dev/null | grep '^RESULT')"
  kill $fp 2>/dev/null; wait $fp 2>/dev/null
  local fake; fake="$(grep -v listening "$T/fake.txt" | tr '\n' ' ')"
  if [[ "$r" == "$3"* && "$fake" == *"$4"* && "$fake" != *VIOLATION* && "$fake" != *WRONG* && "$fake" != *TOO_LARGE* && "$fake" != *MORE_THAN* && "$fake" != *BAD_CHECKSUM* ]]; then
    echo "PASS  [$1 $2] $r"
  else
    echo "FAIL  [$1 $2] $r | fake: $fake"; fails=$((fails + 1))
  fi
}
run ok 115344  "RESULT PASS null :: Success"                     "RECEIVED 115344 BYTES_OK"   # the real 1.23 size, 29 chunks
run ok 1       "RESULT PASS null :: Success"                     "RECEIVED 1 BYTES_OK"
run ok 4096    "RESULT PASS null :: Success"                     "RECEIVED 4096 BYTES_OK"     # exactly one chunk
run ok 4097    "RESULT PASS null :: Success"                     "RECEIVED 4097 BYTES_OK"     # one byte over
run fail 115344 "RESULT PASS INSTALL_FAILED_UPDATE_INCOMPATIBLE" "RECEIVED 115344 BYTES_OK"
run downgrade 9000 "RESULT PASS INSTALL_FAILED_VERSION_DOWNGRADE" "RECEIVED 9000 BYTES_OK"
run partial 115344 "RESULT COMMAND_FAILED SELF_ADB_COMMAND_FAILED :: STREAM_CLOSED" "CLOSED_HALF_WAY"
run drop 115344    "RESULT PROTOCOL_ERROR SELF_ADB_PROTOCOL_ERROR"               "DROPPED_HALF_WAY"
run stall 20000    "RESULT TIMEOUT SELF_ADB_TIMEOUT :: STREAM_TIMEOUT"           "STALLED_HALF_WAY"
[[ $fails == 0 ]] && echo "STREAM TESTS: PASS" || echo "STREAM TESTS: FAIL ($fails)"
exit $((fails > 0))
