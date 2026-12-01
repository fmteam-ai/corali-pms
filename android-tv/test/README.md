JVM test of `SelfAdbProbe` against a fake adbd that checks the real ADB framing, RSA signature and public-key encoding:

    javac --release 8 -d /tmp/cls android-tv/src/gr/hotelcorali/tv/SelfAdbProbe.java android-tv/test/ProbeTest.java
    node android-tv/test/fake-adbd.mjs 5611 accept &      # modes: accept | reject | silent
    java -cp /tmp/cls gr.hotelcorali.tv.ProbeTest /tmp/key 5611 5000   # 1st: PASS trusted=false (prompt)
    java -cp /tmp/cls gr.hotelcorali.tv.ProbeTest /tmp/key 5611 5000   # 2nd: PASS trusted=true

## 1.24 (v207) streamed self-update

| File | What it checks |
|---|---|
| `UpdateTest.java` | pure: pre-checks (package, versionCode, newer, certificate), outcome rule (only Android's «Success» is not a failure; loss after the last byte → wait for the restart), download hash / size, restart decision (`onStart`) |
| `fake-adbd-install.mjs` + `stream-tests.sh` | `SelfAdbProbe.installStream` against a fake adbd in 15 modes (full, chunk edges, device max 512 / 1 MB, Android refusals, partial, drop, stall, drop after the last byte, wrong OKAY, chatty device, warning line) |
| `emulator-update-check.sh` (CI, Android TV 11 emulator, SELinux enforcing) | T1 the old path install refused exactly as on the Xiaomi 113 (FUSE) · P the shipped pre-check on Android · T2–T7 interrupted / other certificate / corrupt / downgrade refused, 25 → 26 → 27, app back by itself · T8 the shipped `installStream` against the emulator's real adbd · nothing else changed |
| `HostStreamTest.java` | runner-side harness for T8 |
| `probe/StreamProbeActivity.java` | on-device pre-check (modes `precheck`, `key`, `install`, `partial`, `self`, `trust`) |

    PORTBASE=5800 bash android-tv/test/stream-tests.sh <classpath with the app classes + UpdateTest>
