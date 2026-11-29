# Corali TV 1.21: signed APK without development tools (Windows + browser only)

The APK is built and verified on GitHub's build machines by the workflow `.github/workflows/corali-tv-apk.yml`, from the branch `claude/hotel-pms-booking-engine-hw69hr`. You install nothing: no Git, no Android Studio, no SDK. The only thing GitHub cannot have without you is the **hotel's signing key**, the same one that signed 1.20. It is never sent in chat, never committed, never generated anew.

## What the build already proves (no key needed)

On every push the job «Build check (unsigned, not installable)»:
- compiles the app;
- runs its tests;
- builds an unsigned APK with the real Android tools (aapt2, d8, zipalign);
- confirms versionCode 22.

First run: ✅ success, https://github.com/fmteam-ai/corali-pms/actions/runs/46248821698.

## What you need

1. **The keystore file that signed 1.20** (e.g. `corali-tv.jks` or `.keystore`).
   - Whoever built 1.20 has it.
   - Check it is the right one: its certificate must be `CN=Corali TV, O=Hotel Corali`, SHA-256 `CE:E3:7A:B0:0D:56:3E:52:1B:86:B2:F1:A6:7E:E5:DA:41:3E:4E:91:69:A9:19:06:CF:34:9B:B3:53:9B:DB:81`. The workflow refuses any other.
2. **Its password**, plus the key alias and key password if they differ from the keystore's.
3. A GitHub account with admin rights on `fmteam-ai/corali-pms` (you have them).

If nobody has the original keystore, **stop**. A new key cannot update the installed app: Android refuses it, and the only way would be uninstalling 1.20, which loses all settings. Tell me, and we plan that separately.

## One-time set-up (≈ 10 minutes, browser + built-in PowerShell)

1. **Protect the signing environment.** In the browser: github.com/fmteam-ai/corali-pms → **Settings** → **Environments** → **corali-tv-signing**. Create it if it doesn't exist; the first run may already have created it.
   - **Required reviewers**: tick it and add **yourself**. From then on nothing is signed without your click.
   - **Deployment branches and tags** → «Selected branches» → add `claude/hotel-pms-booking-engine-hw69hr`.
   - Save.
2. **Copy the keystore as text, without saving any new file.** In Windows, open **PowerShell** (Start → type «PowerShell»), change the path to where the keystore is, and run:
   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\corali-tv.jks")) | Set-Clipboard
   ```
   The keystore is now in the clipboard as text. PowerShell is part of Windows; nothing is installed.
3. **Add the environment secrets.** In the same environment page → **Environment secrets** → **Add secret**:

   | Name | Value |
   |---|---|
   | `CORALI_TV_KEYSTORE_B64` | paste (Ctrl+V) the clipboard |
   | `CORALI_TV_KEYSTORE_PASS` | the keystore password |
   | `CORALI_TV_KEY_ALIAS` | only if the keystore has several keys or the build asks for it |
   | `CORALI_TV_KEY_PASS` | only if the key password differs from the keystore password |

   GitHub stores them encrypted. They are not visible afterwards, are masked in logs, and are given only to the approved signing job of this branch. Clear the clipboard afterwards by copying any other text.

## Build and download (each time)

1. Open **Actions** → «Corali TV APK» → the latest run. Or tell me and I start a new run with a push.
2. The job «Sign with the hotel key (requires approval)» shows **Review deployments** → tick `corali-tv-signing` → **Approve and deploy**.
3. After about 3–5 minutes the run is green. At the bottom, under **Artifacts**, download **corali-tv-1.21** (a zip, kept 3 days). It contains:
   - `corali-tv-1.21.apk`;
   - `corali-tv-1.21.apk.sha256`;
   - `VERIFICATION.txt`: package, versionName 1.21, versionCode 22, signing certificate DN and SHA-256 (must be CE:E3:…:DB:81), APK SHA-256, the commit and run link.
4. Send me the contents of `VERIFICATION.txt`. I cross-check it before you install.
5. Optional, after the pilot: delete the two or four secrets in the environment. The key stays wherever it lives today.

**Security notes**
- The repository is public. Workflow runs and artifacts can be seen by signed-in GitHub users for the 3 days they are kept. The signed APK contains no secret; the 1.20 APK is already downloadable from the hotel's `/tvapp` link. The **key** is never in an artifact or log.
- Only people with write access can change the workflow, and every signing needs your approval.

## Installing on TV 113 (keeps all data; never uninstall 1.20)

The APK has the same package (`gr.hotelcorali.tv`) and the same certificate, so Android installs it as an **update**. Room link, Device Admin, Self-ADB key, baseline and settings stay.

**Option 1 (no computer tools):** the same way 1.20 was installed on the Xiaomi.
1. Copy `corali-tv-1.21.apk` to a USB stick and plug it into TV 113.
2. Open it with the TV's file manager and choose **Install** / **Update**. If Play Protect asks, choose «Install anyway», as with 1.20.

**Option 2:** `adb install -r` from a computer that already has adb (see `TV-113-PILOT-v206.md` Part A).

**Never:**
- uninstall Corali TV first;
- put the APK on the server's `/tvapp` link;
- change `TV_APP_LATEST` (it stays 1.20, so no other TV updates).

Then continue with `TV-113-PILOT-v206.md` **Part A** (upgrade evidence against production v205).
