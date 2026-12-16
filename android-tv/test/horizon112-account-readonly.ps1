# READ-ONLY — needs separate owner approval before running.
#
# Corali TV v207 — HORIZON 112 compatibility evidence for the account-cleanup selector pack
# (docs/V207-TV-112-HORIZON-ONBOARDING.md; same procedure as the Xiaomi 113). Windows PowerShell, adb from platform-tools.
#
# What it does: getprop, pm list, pm path, dumpsys, settings get, cmd package resolve-activity, am get-current-user.
# Every «adb shell» command passes the allow-list below; besides it only read-only adb verbs are used: get-state,
# exec-out uiautomator dump /dev/tty and exec-out screencap (opt-in), adb pull (opt-in, copies TO this PC).
# What it NEVER does: install / uninstall, pm disable / enable / clear, settings put, setprop, am start / broadcast /
# instrument, input keyevent, reboot, account or user changes. It does not unlock Settings.
#
# Account names / e-mails are never written: they become acct#<hash8> (salted SHA-256; salt.txt stays on this PC,
# do NOT send it). Android user names other than Owner / new_user become name#<hash8>.
# The script STOPS unless the device is the Expressluck HORIZON with a 'HORIZON/...' fingerprint.
#
# Opt-in switches (each one needs the owner's explicit yes):
#   -WithUiDump -Screen <label>  dump the screen the technician opened BY HAND with the remote.
#                                Only «uiautomator dump /dev/tty» (no file is ever written on the TV); if the
#                                firmware does not support it, the UI dump is skipped.
#   -WithScreenshot              with -WithUiDump: screencap to this PC. NOT redacted — black out names before sending.
#   -WithApkPull                 adb pull of the Settings and launcherx APKs to this PC (read on the TV, written here)
#                                so their el / en strings can be read off-device (aapt2 dump resources).
#
# Usage (from the platform-tools folder that holds adb.exe):
#   powershell -executionpolicy bypass -file .\horizon112-account-readonly.ps1
#   powershell -executionpolicy bypass -file .\horizon112-account-readonly.ps1 -WithApkPull
#   powershell -executionpolicy bypass -file .\horizon112-account-readonly.ps1 -WithUiDump -Screen 02-accounts-list
#   powershell -executionpolicy bypass -file .\horizon112-account-readonly.ps1 -Out horizon112-ro-after
param(
  [string]$Tv = "192.168.10.120:5555",
  [string]$Adb = (Join-Path $PSScriptRoot "adb.exe"),
  [string]$Out = ("horizon112-ro-" + (Get-Date -Format "yyyyMMdd")),
  [switch]$WithUiDump,
  [string]$Screen = "",
  [switch]$WithScreenshot,
  [switch]$WithApkPull
)
$ErrorActionPreference = 'Continue'   # Windows PowerShell 5.1: 'Stop' turns adb stderr into a crash; checks are explicit
$KnownFingerprint = 'HORIZON/HORIZON_4K_RATV3/cottongreen:14/UKRE.260524.089/16573712'   # manufacturer update seen 16/12/2026 (was UKRC.260302.020/15128738 on 12/12)
$SettingsPkg = 'com.android.tv.settings'
$LauncherPkg = 'com.google.android.apps.tv.launcherx'

function Stop-Run([string]$why) { Write-Host "STOP: $why"; Write-Host "Nothing was changed on the TV. Send this output."; exit 1 }

if (-not (Test-Path $Adb)) { Stop-Run "adb not found at $Adb" }
$prevEnc = [Console]::OutputEncoding
[Console]::OutputEncoding = [Text.Encoding]::UTF8   # Greek UI texts must survive the pipe

# ------------------------------------------------------------------ allow-list (the ONLY shell commands sent)
$Allow = @(
  '^getprop [a-z0-9._]+$',
  '^pm list (packages|users)( -[a-z0-9])*( --user \d{1,4})?$',
  '^pm path [a-z0-9._]+$',
  '^dumpsys (package [a-z0-9._]+|account|user|device_policy|connectivity|dreams|activity activities|window)$',
  '^settings get (system|secure|global) [a-z0-9_]+$',
  '^cmd package resolve-activity --brief --user 0 -a [A-Za-z0-9._]+( -c [A-Za-z0-9._]+)?$',
  '^am get-current-user$'
)
$Deny = '\b(install|uninstall|disable|disable-user|enable|clear|put|delete|setprop|reboot|start|broadcast|instrument|force-stop|input|grant|revoke|hide|create-user|remove-user|wipe|reset)\b'

function Sh([string]$cmd) {
  if ($cmd -match '[;&|<>`$\\]') { Stop-Run "refused (shell metacharacter): $cmd" }
  $ok = $false; foreach ($re in $Allow) { if ($cmd -cmatch $re) { $ok = $true; break } }
  if (-not $ok) { Stop-Run "refused (not on the read-only allow-list): $cmd" }
  if ($cmd -match $Deny) { Stop-Run "refused (deny word): $cmd" }
  $r = & $Adb -s $Tv shell $cmd 2>&1
  return @($r | ForEach-Object { "$_" })
}

# ------------------------------------------------------------------ redaction
New-Item -ItemType Directory -Force $Out | Out-Null
# review: the salt is kept OUTSIDE the evidence folder (so it is never sent with it by mistake)
$saltDir = Join-Path $PSScriptRoot 'corali-ro-salt'
New-Item -ItemType Directory -Force $saltDir | Out-Null
$saltFile = Join-Path $saltDir 'salt.txt'
# review: the salt must never end up inside the evidence folder (e.g. -Out .)
$outFull = (Resolve-Path $Out).Path; $saltFull = (Resolve-Path $saltDir).Path
if ($saltFull.StartsWith($outFull, [StringComparison]::OrdinalIgnoreCase)) { throw "STOP: -Out must not contain the salt folder ($saltFull). Use a separate output folder." }
if (Test-Path $saltFile) { $Salt = (Get-Content $saltFile -Raw).Trim() }
else {
  $bytes = New-Object byte[] 16; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $Salt = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  Set-Content -Encoding ascii $saltFile $Salt
}
$Sha = [Security.Cryptography.SHA256]::Create()
function H8([string]$s) {
  $b = $Sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Salt + '|' + $s.Trim().ToLowerInvariant()))
  return -join ($b[0..3] | ForEach-Object { $_.ToString('x2') })
}
$EmailRe = '[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}'
$SafeUserNames = @('Owner', 'new_user', 'Guest')
function Redact([string]$t) {
  if ($null -eq $t) { return $t }
  $t = [regex]::Replace($t, $EmailRe, { param($m) 'acct#' + (H8 $m.Value) })
  $t = [regex]::Replace($t, 'Account \{name=([^,}]+)', { param($m) 'Account {name=acct#' + (H8 $m.Groups[1].Value) })
  $t = [regex]::Replace($t, 'UserInfo\{(\d+):([^:}]*):', {
      param($m) $n = $m.Groups[2].Value
      if ($SafeUserNames -contains $n -or $n -eq '') { $m.Value } else { 'UserInfo{' + $m.Groups[1].Value + ':name#' + (H8 $n) + ':' } })
  return $t
}
function Save([string]$name, $lines) {
  $p = Join-Path $Out $name
  $red = @($lines | ForEach-Object { Redact "$_" })
  [IO.File]::WriteAllLines((Resolve-Path -LiteralPath $Out).Path + '\' + $name, [string[]]$red, (New-Object Text.UTF8Encoding $false))
  return $p
}

# ------------------------------------------------------------------ connection + HORIZON guard
if (-not ((& $Adb -s $Tv get-state 2>$null) -eq 'device')) { Stop-Run "TV $Tv not connected (run: .\adb connect $Tv)" }
$manu = (Sh 'getprop ro.product.manufacturer' | Select-Object -First 1).Trim()
$fp = (Sh 'getprop ro.build.fingerprint' | Select-Object -First 1).Trim()
if ($manu -ne 'Expressluck' -or -not $fp.StartsWith('HORIZON/')) { Stop-Run "not the HORIZON 112 (manufacturer '$manu', fingerprint '$fp')" }
"Device: $manu  $fp"
if (-not $fp.StartsWith($KnownFingerprint + ':')) {   # the full fingerprint ends with :user/release-keys
  "WARNING: fingerprint differs from the last known build ($KnownFingerprint, seen 16/12/2026). Firmware changed? Note it; a pack is per firmware." }
$cur = (Sh 'am get-current-user' | Select-Object -First 1).Trim()
if ($cur -ne '0') { Stop-Run "foreground Android user is '$cur', not 0" }

# ------------------------------------------------------------------ UI dump mode (opt-in)
if ($WithUiDump) {
  if ($Screen -notmatch '^[A-Za-z0-9_-]{1,40}$') { Stop-Run "-WithUiDump needs -Screen <label> (letters, digits, - _)" }
  "UI DUMP of the screen now shown ('$Screen'). Nothing is pressed by this script."
  $xml = $null
  $txt = (& $Adb -s $Tv exec-out uiautomator dump /dev/tty 2>$null) -join "`n"
  $i = $txt.IndexOf('<?xml'); $j = $txt.LastIndexOf('</hierarchy>')
  if ($i -ge 0 -and $j -gt $i) { $xml = $txt.Substring($i, $j - $i + '</hierarchy>'.Length) }
  else {
    # review: strictly read-only — no temp file is ever written on the TV; without /dev/tty there is no UI dump
    "NOTE: uiautomator dump /dev/tty is not available on this firmware: UI dump SKIPPED (nothing is written on the TV)."
  }
  if (-not $xml) { Stop-Run "uiautomator dump returned nothing (screen animating? try again once)" }
  $doc = New-Object Xml.XmlDocument; $doc.LoadXml($xml)
  $nodes = @($doc.SelectNodes('//node'))
  # display names: (a) the non-e-mail parts of an attribute holding an e-mail («Name , e-mail» row content-desc),
  # (b) every text inside a row whose content-desc holds an e-mail, (c) the texts next to an e-mail text. From the ORIGINAL
  # dump, then replaced EVERYWHERE (also inside longer texts such as «… του λογαριασμού <name>» and decor_title).
  $names = New-Object 'System.Collections.Generic.HashSet[string]'
  foreach ($n in $nodes) {
    foreach ($a in 'text', 'content-desc') {
      $v = $n.GetAttribute($a)
      if (-not ($v -and $v -match $EmailRe)) { continue }
      foreach ($p in ($v -split ',')) { $p = $p.Trim(); if ($p -and $p -notmatch $EmailRe) { [void]$names.Add($p) } }
      # (b) the row's texts (inside a content-desc row) / (c) the texts next to an e-mail text (decor_title)
      $scope = if ($a -eq 'content-desc') { @($n.SelectNodes('.//node')) } elseif ($n.ParentNode -ne $null) { @($n.ParentNode.ChildNodes | Where-Object { $_.NodeType -eq 'Element' -and $_ -ne $n }) } else { @() }
      foreach ($s in $scope) {
        $w = $s.GetAttribute('text'); if ($w) { $w = $w.Trim() }
        if ($w -and $w -notmatch $EmailRe) { [void]$names.Add($w) }
      }
    }
  }
  $sorted = @($names | Where-Object { $_.Length -ge 2 } | Sort-Object Length -Descending)
  foreach ($n in $nodes) {
    foreach ($a in @($n.Attributes)) {
      $v = Redact $a.Value   # e-mails first, so a name never cuts into an e-mail (acct# stays the same on every screen)
      foreach ($nm in $sorted) {
        if ($v.IndexOf($nm, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
          $v = [regex]::Replace($v, [regex]::Escape($nm), ('name#' + (H8 $nm)), [Text.RegularExpressions.RegexOptions]::IgnoreCase)
        }
      }
      $a.Value = $v
    }
  }
  # the texts next to an e-mail (display name of the person) are hashed too
  foreach ($n in $nodes) {
    if (("" + $n.GetAttribute('text') + " " + $n.GetAttribute('content-desc')) -match $EmailRe -and $n.ParentNode -ne $null) {
      foreach ($s in @($n.ParentNode.ChildNodes)) {
        if ($s -eq $n -or $s.NodeType -ne 'Element') { continue }
        foreach ($a in 'text', 'content-desc') {
          $v = $s.GetAttribute($a)
          if ($v -and $v -notmatch $EmailRe -and $v -notlike 'name#*') { $s.SetAttribute($a, 'name#' + (H8 $v)) }
        }
      }
    }
  }
  foreach ($n in $nodes) { foreach ($a in @($n.Attributes)) { $a.Value = Redact $a.Value } }
  $xmlPath = Join-Path (Resolve-Path -LiteralPath $Out).Path "ui-$Screen.xml"
  $doc.Save($xmlPath)
  $sum = @("screen=$Screen", "fingerprint=$fp")
  $sum += Sh 'dumpsys window' | Where-Object { $_ -match 'mCurrentFocus|mFocusedApp' } | ForEach-Object { $_.Trim() }
  $sum += Sh 'dumpsys activity activities' | Where-Object { $_ -match 'ResumedActivity' } | ForEach-Object { $_.Trim() }
  $sum += "packages on screen: " + ((@($nodes | ForEach-Object { $_.GetAttribute('package') }) | Sort-Object -Unique) -join ', ')
  $sum += "--- resource-id | class | text | content-desc | focused (redacted)"
  foreach ($n in $nodes) {
    $rid = $n.GetAttribute('resource-id'); $t = $n.GetAttribute('text'); $d = $n.GetAttribute('content-desc')
    if ($rid -or $t -or $d) { $sum += "$rid | $($n.GetAttribute('class')) | $t | $d | $($n.GetAttribute('focused'))" }
  }
  $deny = @($nodes | Where-Object { ($_.GetAttribute('text') + ' ' + $_.GetAttribute('content-desc')) -match '(?i)reset|erase|factory|\bwipe|offline|basic|\u03b5\u03c0\u03b1\u03bd\u03b1\u03c6\u03bf\u03c1|\u03b4\u03b9\u03b1\u03b3\u03c1\u03b1\u03c6|\u03b5\u03c1\u03b3\u03bf\u03c3\u03c4\u03b1\u03c3|\u03b5\u03ba\u03c4\u03cc\u03c2|\u03b2\u03b1\u03c3\u03b9\u03ba' })   # Greek: epanafor, diagraf, ergostas, ektos, vasik
  if ($deny.Count -gt 0) { $sum += "!!! WHOLE-DEVICE WORDING ON THIS SCREEN: press BACK only." }
  Save "ui-$Screen-summary.txt" $sum | Out-Null
  if ($WithScreenshot) {
    $png = Join-Path (Resolve-Path -LiteralPath $Out).Path "SCREENSHOT-UNREDACTED-$Screen.png"
    cmd /c "`"$Adb`" -s $Tv exec-out screencap -p > `"$png`""
    "Screenshot: $png  (NOT redacted - black out names/e-mails before sending)"
  }
  "Saved: $xmlPath and ui-$Screen-summary.txt"
  if ($deny.Count -gt 0) {
    "!!! Whole-device wording on screen (reset / offline / basic ...). STOP: press BACK only. Matched text:"
    foreach ($d in $deny) { $x = ($d.GetAttribute('text') + ' ' + $d.GetAttribute('content-desc')).Trim(); if ($x.Length -gt 120) { $x = $x.Substring(0, 120) + '...' }; "    $x" }
  }
  "Check the redacted files for any visible name before sending."
  [Console]::OutputEncoding = $prevEnc
  exit 0
}

# ------------------------------------------------------------------ part A: read-only collection
$props = 'ro.product.manufacturer', 'ro.product.model', 'ro.product.name', 'ro.product.device', 'ro.build.fingerprint',
         'ro.build.id', 'ro.build.version.incremental', 'ro.build.version.release', 'ro.build.version.sdk',
         'ro.build.version.security_patch', 'persist.sys.locale', 'ro.product.locale'
Save 'A1-A3-device-locale.txt' (@($props | ForEach-Object { "$_=" + ((Sh "getprop $_") -join ' ') }) +
  @("settings system system_locales=" + ((Sh 'settings get system system_locales') -join ' '))) | Out-Null

$sp = Sh "pm path $SettingsPkg"
$spd = Sh "dumpsys package $SettingsPkg"
Save 'A4-settings-package.txt' (@("pm path: " + ($sp -join ' '), "twoPanel=" + [bool](($sp -join ' ') -match 'TwoPanel'), '--- summary') +
  @($spd | Where-Object { $_ -match 'versionName|versionCode|codePath|resourcePath| User \d+:|enabled=|installed=' } | ForEach-Object { $_.Trim() } | Select-Object -Unique) +
  @('--- activities') + @($spd | ForEach-Object { if ($_ -match ('(' + [regex]::Escape($SettingsPkg) + '/[A-Za-z0-9_.$]+)')) { $Matches[1] } } | Sort-Object -Unique)) | Out-Null
Save 'A4-settings-dumpsys-full.txt' $spd | Out-Null

Save 'A5-settings-launcher-packages.txt' (Sh 'pm list packages -f' | Where-Object { $_ -match '(?i)settings|launcher|horizon|expressluck|tvsettings|setup' } | Sort-Object) | Out-Null

$res = @()
foreach ($a in 'android.settings.SETTINGS', 'android.settings.SYNC_SETTINGS', 'android.settings.ADD_ACCOUNT_SETTINGS') {
  $res += "== $a"; $res += Sh "cmd package resolve-activity --brief --user 0 -a $a"
}
$res += "== HOME"; $res += Sh 'cmd package resolve-activity --brief --user 0 -a android.intent.action.MAIN -c android.intent.category.HOME'
Save 'A6-A7-intents-home.txt' $res | Out-Null
$lp = Sh "pm path $LauncherPkg"
Save 'A7-launcher.txt' (@("pm path: " + ($lp -join ' '), "launcherx=" + [bool](($lp -join ' ') -match '\.apk')) +
  @(Sh "dumpsys package $LauncherPkg" | Where-Object { $_ -match 'versionName|versionCode|codePath| User \d+:' } | ForEach-Object { $_.Trim() } | Select-Object -Unique)) | Out-Null

# accounts: only counts, types and hashes; the raw dump is never written
$acc = @(); $u = '?'; $per = @{}
foreach ($l in (Sh 'dumpsys account')) {
  if ($l -match '^\s*User UserInfo\{(\d+):') { $u = $Matches[1]; $acc += "user $u"; continue }
  if ($l -match '^\s*Accounts: (\d+)') { $acc += "  accounts=$($Matches[1])"; continue }
  if ($l -match 'Account \{name=(.*?), type=([^}]+)\}') { $acc += "  acct#$(H8 $Matches[1]) type=$($Matches[2])"; $k = "$u/$($Matches[2])"; $per[$k] = 1 + [int]$per[$k]; continue }
  if ($l -match 'AuthenticatorDescription \{type=([^}]+)\}, ComponentInfo\{([^/}]+)') { $acc += "  authenticator type=$($Matches[1]) pkg=$($Matches[2])" }
}
$acc += '--- per user/type'; $acc += @($per.Keys | Sort-Object | ForEach-Object { "$_ = $($per[$_])" })
Save 'A8-accounts-redacted.txt' $acc | Out-Null

$users = Sh 'pm list users'
$ids = @($users | ForEach-Object { if ($_ -match '^\s*UserInfo\{(\d{1,4}):') { $Matches[1] } })
Save 'A9-users.txt' (@($users) + @("current-user=$cur") +
  @(Sh 'dumpsys user' | Where-Object { $_ -match 'UserInfo\{|no_|Restrictions' } | ForEach-Object { $_.Trim() })) | Out-Null

$lk = @()
foreach ($id in $ids) {
  $lk += "== user $id disabled:"; $lk += @(Sh "pm list packages -d --user $id" | Sort-Object)
  $lk += "== user $id settings/store:"; $lk += @(Sh "pm list packages --user $id" | Where-Object { $_ -match 'com\.android\.tv\.settings$|com\.android\.vending$' })
}
Save 'A10-locks-per-user.txt' $lk | Out-Null

$all = Sh 'pm list packages'
Save 'A11-packages.txt' (@("count=" + $all.Count, "third-party:") + @(Sh 'pm list packages -3' | Sort-Object) +
  @("accountcleanup installed=" + [bool]($all -match 'gr\.hotelcorali\.tv\.accountcleanup'), '--- corali') +
  @(Sh 'dumpsys package gr.hotelcorali.tv' | Where-Object { $_ -match 'versionName|versionCode|firstInstallTime|signatures' } | ForEach-Object { $_.Trim() } | Select-Object -Unique)) | Out-Null
Save 'A11-packages-all.txt' ($all | Sort-Object) | Out-Null

Save 'A12-device-policy.txt' (Sh 'dumpsys device_policy' | Where-Object { $_ -match '(?i)owner|admin|hotelcorali' } | ForEach-Object { $_.Trim() }) | Out-Null

Save 'A13-network.txt' (Sh 'dumpsys connectivity' | Where-Object { $_ -match 'Active default network|NetworkAgentInfo\{' } |
  ForEach-Object { $x = $_.Trim(); if ($x.Length -gt 300) { $x.Substring(0, 300) } else { $x } } |
  ForEach-Object { $_ ; if ($_ -match 'NetworkAgentInfo') { "   validated=" + [bool]($_ -match 'VALIDATED') } }) | Out-Null
$pms = try { $r = Invoke-WebRequest -UseBasicParsing -Method Head -TimeoutSec 10 -ErrorAction Stop 'https://booking-test.hotelcorali.gr'; "PMS (test) from this PC: HTTP $($r.StatusCode)" } catch { "PMS from this PC: FAILED $($_.Exception.Message)" }
Save 'A14-pms.txt' @($pms, "Check by eye: PMS > Room screens > 112 online.") | Out-Null

$amb = @()
foreach ($k in 'screensaver_enabled', 'screensaver_components', 'screensaver_default_component', 'screensaver_activate_on_sleep', 'screensaver_activate_on_dock') {
  $amb += "secure $k=" + ((Sh "settings get secure $k") -join ' ')
}
$amb += '--- packages'; $amb += @($all | Where-Object { $_ -match '(?i)photos|dreamx|backdrop|ambient|screensaver' } | Sort-Object)
$amb += '--- dumpsys dreams'; $amb += Sh 'dumpsys dreams'
Save 'A15-ambient.txt' $amb | Out-Null

Save 'A16-foreground.txt' (@(Sh 'dumpsys activity activities' | Where-Object { $_ -match 'ResumedActivity' } | ForEach-Object { $_.Trim() }) +
  @(Sh 'dumpsys window' | Where-Object { $_ -match 'mCurrentFocus|mFocusedApp' } | ForEach-Object { $_.Trim() })) | Out-Null

if ($WithApkPull) {
  "APK PULL (reads on the TV, writes on this PC only)"
  foreach ($pkg in $SettingsPkg, $LauncherPkg) {
    $dir = Join-Path $Out "apk\$pkg"; New-Item -ItemType Directory -Force $dir | Out-Null
    foreach ($line in (Sh "pm path $pkg")) {
      $path = $line -replace '^package:', ''
      if ($path -notmatch '^/(system|system_ext|product|vendor|data/app)/[A-Za-z0-9._/~=+-]+\.apk$') { "  skipped: $line"; continue }
      & $Adb -s $Tv pull $path (Join-Path $dir (Split-Path $path -Leaf)) 2>&1 | ForEach-Object { "  $_" }
    }
  }
}

# ------------------------------------------------------------------ short report (ASCII)
""
"READ-ONLY EVIDENCE in $Out  (the salt stays in $saltDir — do NOT send it)"
"fingerprint: $fp"
"sdk: " + ((Sh 'getprop ro.build.version.sdk') -join ' ') + "   locale: " + ((Sh 'getprop persist.sys.locale') -join ' ')
"settings twoPanel: " + [bool](($sp -join ' ') -match 'TwoPanel') + "   launcherx: " + [bool](($lp -join ' ') -match '\.apk')
"users: " + ($ids -join ',') + "   current: $cur"
"accounts per user/type: " + (@($per.Keys | Sort-Object | ForEach-Object { "$_=$($per[$_])" }) -join '  ')
"accountcleanup installed: " + [bool]($all -match 'gr\.hotelcorali\.tv\.accountcleanup')
"Nothing was installed, enabled, disabled, cleared or changed."
[Console]::OutputEncoding = $prevEnc
