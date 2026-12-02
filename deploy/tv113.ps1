# Corali TV v207 — READ-ONLY snapshot / compare of the test TV from a Windows PC (PowerShell, adb in this folder).
# Nothing is installed, changed, cleared or rebooted: getprop, dumpsys, pm list, settings get/list, appops get, pidof.
# Account NAMES are never written (count only). Output is ASCII on purpose (Greek is garbled in some consoles).
#   powershell -executionpolicy bypass -file .\tv113.ps1 snap <name>            e.g.  snap after-1.25
#   powershell -executionpolicy bypass -file .\tv113.ps1 compare <dirA> <dirB>  e.g.  compare tv113-after-1.24 tv113-after-1.25
param([string]$mode, [string]$a, [string]$b, [string]$tv = "192.168.10.24:5555")
$files = [ordered]@{
  'device.txt' = 'getprop ro.product.manufacturer; getprop ro.product.model; getprop ro.build.fingerprint; getprop ro.build.version.release; getprop ro.build.version.sdk'
  'app.txt' = 'dumpsys package gr.hotelcorali.tv | grep -e versionCode -e versionName -e appId= -e userId= -e firstInstallTime -e lastUpdateTime -e dataDir -e signatures'
  'packages.txt' = 'pm list packages | sort'
  'packages-disabled.txt' = 'pm list packages -d | sort'
  'packages-3rdparty.txt' = 'pm list packages -3 | sort'
  'users.txt' = 'pm list users'
  'settings-global.txt' = 'settings list global | sort'
  'settings-secure.txt' = 'settings list secure | sort'
  'settings-system.txt' = 'settings list system | sort'
  'hotel.txt' = 'for k in hotel_enable hotel_menu_key_lock verifier_verify_adb_installs package_verifier_enable; do echo $k=$(settings get global $k); done'
  'accounts.txt' = 'echo accounts=$(dumpsys account | grep -c Account.{)'
  'admin.txt' = 'dumpsys device_policy | grep -i hotelcorali'
  'overlay.txt' = 'appops get gr.hotelcorali.tv SYSTEM_ALERT_WINDOW | cut -d\; -f1'
  'running.txt' = 'pidof gr.hotelcorali.tv'
  # 1.26 pre-install baseline (owner CONDITIONAL GO 2/12/2026): EVERY Android user, its disabled packages, Settings /
  # Play Store state, the user restrictions and who owns the device — read only
  'users-disabled.txt' = 'for u in $(pm list users | sed -n ''s/.*UserInfo{\([0-9]*\):.*/\1/p''); do echo == user $u; pm list packages -d --user $u | sort; done'
  'users-settings-store.txt' = 'for u in $(pm list users | sed -n ''s/.*UserInfo{\([0-9]*\):.*/\1/p''); do echo == user $u; pm list packages --user $u | grep -e com.android.tv.settings -e com.android.vending; done'
  'restrictions.txt' = 'dumpsys user | grep -e UserInfo{ -e no_ -e Restrictions'
  'owners.txt' = 'dumpsys device_policy | grep -i -e owner -e admin'
}
# values that change by themselves (foreground app, minutes on, "x seconds ago"): shown, not counted as a difference
$volatile = 'pre_package_name|running_package_name|mitv_resume_|tv_life_time|lastUpdateTime|versionCode|versionName|time=\+'
if ($mode -eq 'snap') {
  if (-not $a) { "usage: snap <name>"; exit 2 }
  $d = "tv113-$a"; New-Item -ItemType Directory -Force $d | Out-Null
  if (-not ((& .\adb.exe -s $tv get-state 2>$null) -eq 'device')) { "STOP: TV $tv not connected (run: .\adb connect $tv)"; exit 1 }
  foreach ($k in $files.Keys) { & .\adb.exe -s $tv shell $files[$k] | Out-File -Encoding ascii "$d\$k" }
  "SNAPSHOT $d :"; Get-Content "$d\app.txt"; Get-Content "$d\accounts.txt"; "users: " + (Get-Content "$d\users.txt" | Select-String UserInfo).Count; "packages: " + (Get-Content "$d\packages.txt").Count; "disabled: " + ((Get-Content "$d\packages-disabled.txt") -join ' ')
  exit 0
}
if ($mode -eq 'compare') {
  if (-not $a -or -not $b) { "usage: compare <dirA> <dirB>"; exit 2 }
  $diffs = 0
  foreach ($k in $files.Keys) {
    if ($k -eq 'running.txt') { continue }
    if (-not (Test-Path "$a\$k") -or -not (Test-Path "$b\$k")) { "MISSING  $k"; $diffs++; continue }
    $x = Compare-Object (Get-Content "$a\$k") (Get-Content "$b\$k")
    if (-not $x) { "SAME     $k"; continue }
    $real = @($x | Where-Object { $_.InputObject -notmatch $volatile })
    if ($real.Count -eq 0) { "SAME*    $k   (only version / foreground-app / counters)" } else { "CHANGED  $k"; $diffs++ }
    $x | ForEach-Object { "           " + $_.SideIndicator + " " + $_.InputObject }
  }
  if ($diffs -eq 0) { "RESULT: PASS - nothing changed except the version" } else { "RESULT: $diffs file(s) changed beyond the version - STOP, send this output" }
  exit 0
}
"usage: snap <name> | compare <dirA> <dirB>"
