# TEST ONLY (CI emulator, after the account-cleanup check): runs the EXACT Φ0 read-only commands of
# docs/V207-FINAL-VALIDATION-PLAN.md through PowerShell — as the owner types them at the hotel — against an emulator
# that has Corali TV + the account-cleanup component installed, and checks:
#   * every command line is a read-only one (allow-list) and none uses double quotes (Windows PowerShell 5.1 mangles
#     embedded double quotes when it calls a native program such as adb.exe);
#   * each returns what the plan's PASS criteria read (fingerprint, versionCode, two SHA-256, users, Ambient settings);
#   * nothing changed: the packages' paths, SHA-256, install times and the user list are identical before and after.
#   pwsh -NoProfile -File android-tv/test/phi0-readonly-check.ps1 <plan.md> <out dir>
param([Parameter(Mandatory)][string]$Plan, [Parameter(Mandatory)][string]$Out)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Out | Out-Null
$R = Join-Path $Out 'PHI0-READONLY.txt'
$fails = 0
function Ok($m) { "PASS  $m" | Tee-Object -FilePath $R -Append }
function Bad($m) { "FAIL  $m" | Tee-Object -FilePath $R -Append; $script:fails++ }

$lines = @(Get-Content $Plan | Where-Object { $_ -match '^\.\\adb ' })
if ($lines.Count -ne 7) { Bad "expected 7 adb lines in the plan, found $($lines.Count)" }
$allowed = @(
  '^\.\\adb connect [0-9.]+:5555$',
  '^\.\\adb shell getprop ro\.build\.fingerprint$',
  "^\.\\adb shell 'dumpsys package gr\.hotelcorali\.tv \| grep -e versionCode -e versionName -e lastUpdateTime -e signatures'$",
  "^\.\\adb shell 'sha256sum \`$\(pm path gr\.hotelcorali\.tv \| cut -d: -f2\)'$",
  "^\.\\adb shell 'sha256sum \`$\(pm path gr\.hotelcorali\.tv\.accountcleanup \| cut -d: -f2\)'$",
  '^\.\\adb shell pm list users$',
  "^\.\\adb shell 'settings get secure screensaver_components; settings get secure screensaver_enabled'$"
)
foreach ($l in $lines) {
  if ($l.Contains('"')) { Bad "double quote in: $l" }
  if (-not ($allowed | Where-Object { $l -match $_ })) { Bad "not an allow-listed read-only command: $l" }
}

function State {
  $s = ''
  foreach ($p in 'gr.hotelcorali.tv', 'gr.hotelcorali.tv.accountcleanup') {
    $path = (((& adb shell pm path $p) -join '') -replace '^package:', '').Trim()
    $s += "$p $path $((& adb shell sha256sum $path) -join '') $((& adb shell dumpsys package $p | Select-String 'lastUpdateTime') -join '')`n"
  }
  $s + ((& adb shell pm list users) -join "`n")
}
$before = State

$outs = [System.Collections.Generic.List[string]]::new()
foreach ($l in $lines) {
  if ($l -match '^\.\\adb connect') { continue }           # CI: the emulator is already connected
  $cmd = $l -replace '^\.\\adb', 'adb'                      # same parsing as typed at the prompt
  $o = (Invoke-Expression $cmd 2>&1 | Out-String).Trim()
  "---- $l`n$o" | Out-File -FilePath $R -Append
  $outs.Add($o)
}
$v = @($outs)
if ($v[0] -match '^[^/\s]+/[^/\s]+/[^/\s]+:[0-9]+/') { Ok 'fingerprint read' } else { Bad "fingerprint: $($v[0])" }
if ($v[1] -match 'versionCode=[0-9]+' -and $v[1] -match 'versionName=' -and $v[1] -match 'lastUpdateTime=') { Ok 'versionCode / versionName / lastUpdateTime read' } else { Bad "dumpsys: $($v[1])" }
if ($v[2] -match '^[0-9a-f]{64}\s+/\S*gr\.hotelcorali\.tv-\S*/base\.apk$') { Ok 'Corali TV SHA-256 read' } else { Bad "app sha256: $($v[2])" }
if ($v[3] -match '^[0-9a-f]{64}\s+/\S*gr\.hotelcorali\.tv\.accountcleanup-\S*/base\.apk$') { Ok 'cleanup component SHA-256 read' } else { Bad "component sha256: $($v[3])" }
if ($v[4] -match 'UserInfo\{0:') { Ok 'users read (user 0 present)' } else { Bad "users: $($v[4])" }
if (@($v[5] -split "`n").Count -eq 2) { Ok 'Ambient settings read (2 values)' } else { Bad "screensaver: $($v[5])" }
# the SHA-256 the plan reads equals the one of the installed file (no other file hashed by mistake)
$ref = ((& adb shell sha256sum ((& adb shell pm path gr.hotelcorali.tv) -join '' -replace '^package:', '')) -join '').Split(' ')[0]
if ($v[2].StartsWith($ref)) { Ok 'SHA-256 is the installed base.apk' } else { Bad 'SHA-256 differs from the installed base.apk' }

$after = State
if ($before -eq $after) { Ok 'read only: packages, SHA-256, install times and users unchanged' } else { Bad "state changed:`n$before`n---`n$after" }
if ($fails -eq 0) { 'PHI0 READ-ONLY COMMANDS: PASS' | Tee-Object -FilePath $R -Append; exit 0 }
"PHI0 READ-ONLY COMMANDS: FAIL ($fails)" | Tee-Object -FilePath $R -Append; exit 1
