# ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
param(
  # A scratch directory this run owns. The repo this script lives in must already be built
  # (dist\ and node_modules\ws); the real tray, daemon and browsers are never touched.
  [Parameter(Mandatory = $true)][string]$TestDir,
  [int]$DaemonPort = 29890,
  [int]$ChromePort = 39825,
  [int]$ProxyPort = 39827,
  # Item 5 watches a crash-on-start daemon this long.
  [int]$ObserveSeconds = 600,
  # Item 6 waits this long for the scheduled task to bring a killed tray back.
  [int]$AutostartWaitSeconds = 360,
  [string]$ReportDir = (Join-Path $env:TEMP ("ma-tray-e2e-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))),
  # Run only batch 6 item 5 (-Command stop / start), not the batch 3 items.
  [switch]$StopStartOnly,
  [switch]$Keep
)
# Windows tray end-to-end checks for batch 3 items 5, 6, 7, the tray half of item 8, and batch 6
# item 5 (-Command stop pauses the 5-minute ensure until -Command start).
# Runs an isolated tray + daemon (own BB_BROWSER_HOME, BB_DAEMON_PORT, mutex and task names)
# against a throwaway headless Chrome behind a CDP proxy that can freeze its open sockets.
#
# From omega:  ssh zzhan111-work powershell -NoProfile -ExecutionPolicy Bypass -File <TestDir>\repo\scripts\windows-tray-e2e.ps1 -TestDir <TestDir>
# Run it over ssh or from a normal console, not from inside an MSIX app (e.g. the Amp app).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$TestDir = [IO.Path]::GetFullPath($TestDir)
$repo = Split-Path -Parent $PSScriptRoot
$realHome = Join-Path $env:USERPROFILE '.bb-browser'
foreach ($p in @($TestDir, $repo)) {
  if ($p.TrimEnd('\') -ieq 'D:\ma-browser' -or $p.StartsWith($realHome, [StringComparison]::OrdinalIgnoreCase)) { throw "Refusing to run against $p" }
}
$home2 = Join-Path $TestDir 'home'
$logs = Join-Path $home2 'logs'
$instance = 'ma-browser-tray-test-e2e'
$wrapper = Join-Path $TestDir 'launch-tray.ps1'
$stallFile = Join-Path $TestDir 'stall'
$crashLog = Join-Path $TestDir 'crash-starts.log'
$daemonJs = Join-Path $repo 'dist\daemon.js'
$cli = Join-Path $repo 'dist\cli.js'
$node = (Get-Command node.exe).Source
# Start clean: a kept earlier run must not count its crashes or logs into this one.
Remove-Item -LiteralPath $home2, $crashLog, $stallFile, $wrapper -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $TestDir, $home2, $ReportDir | Out-Null

$results = New-Object System.Collections.Generic.List[object]
$tokens = New-Object System.Collections.Generic.HashSet[string]
function Check([string]$item, [string]$what, [bool]$ok, [string]$detail = '') {
  $results.Add([pscustomobject]@{ item = $item; ok = $ok; what = $what; detail = $detail }) | Out-Null
  Write-Output ("{0} [{1}] {2}{3}" -f $(if ($ok) { 'PASS' } else { 'FAIL' }), $item, $what, $(if ($detail) { " -- $detail" } else { '' }))
}
function Read-Shared([string]$file) {
  $fs = [IO.File]::Open($file, 'Open', 'Read', 'ReadWrite, Delete')
  try { (New-Object IO.StreamReader($fs)).ReadToEnd() } finally { $fs.Dispose() }
}
function Note([string]$text) { Write-Output ("{0} {1}" -f (Get-Date).ToString('HH:mm:ss'), $text) }

function Get-Procs([string]$name, [string]$needle) {
  @(Get-CimInstance Win32_Process -Filter "Name='$name'" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
}
# Short-lived launches (ensure/restart/reconnect forwarded to a running tray) exit within a second.
function Get-TestTrays { Get-Procs 'powershell.exe' $wrapper }
function Get-TestDaemons { Get-Procs 'node.exe' $daemonJs }

# What the run must never touch, by PID and start time: every ma-browser tray/daemon outside this
# run, the managed Chrome (.bb-browser profile) and the daily Chrome (no --user-data-dir).
# Other agents' throwaway browsers come and go on their own and are not counted.
function Get-Protected {
  @(Get-CimInstance Win32_Process | Where-Object {
      $_.CommandLine -and $_.CommandLine.IndexOf($TestDir, [StringComparison]::OrdinalIgnoreCase) -lt 0 -and (
        ($_.Name -eq 'chrome.exe' -and $_.CommandLine -notmatch '--type=' -and ($_.CommandLine -match '\\.bb-browser\\' -or $_.CommandLine -notmatch '--user-data-dir')) -or
        ($_.Name -in @('node.exe', 'powershell.exe') -and $_.CommandLine -match 'ma-browser'))
    } | ForEach-Object { "$($_.ProcessId)|$($_.Name)|$($_.CreationDate)" })
}

function Read-Daemon {
  $f = Join-Path $home2 'daemon.json'
  if (-not (Test-Path -LiteralPath $f)) { return $null }
  try { $info = Get-Content -Raw -LiteralPath $f | ConvertFrom-Json } catch { return $null }
  if ($info.token) { $tokens.Add([string]$info.token) | Out-Null }
  return $info
}
function Get-TrayStatus {
  $info = Read-Daemon
  if (-not $info) { return $null }
  try { Invoke-RestMethod -Uri "http://$($info.host):$($info.port)/api/tray-status" -Headers @{ Authorization = "Bearer $($info.token)" } -TimeoutSec 3 } catch { $null }
}
function Send-Command($body) {
  $info = Read-Daemon
  try {
    Invoke-RestMethod -Method Post -Uri "http://$($info.host):$($info.port)/command" -Headers @{ Authorization = "Bearer $($info.token)" } -ContentType 'application/json' -Body ($body | ConvertTo-Json -Compress) -TimeoutSec 15
  } catch { [pscustomobject]@{ success = $false; error = $_.Exception.Message } }
}
function Invoke-Cli([string[]]$cliArgs) {
  $old = $env:BB_BROWSER_HOME
  $oldInstance = $env:MA_BROWSER_TRAY_INSTANCE
  $env:BB_BROWSER_HOME = $home2
  $env:MA_BROWSER_TRAY_INSTANCE = $instance
  $eap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { return ((& $node $cli @cliArgs 2>&1) | ForEach-Object { "$_" } | Out-String).Trim() } finally { $env:BB_BROWSER_HOME = $old; $env:MA_BROWSER_TRAY_INSTANCE = $oldInstance; $ErrorActionPreference = $eap }
}
# tray.log.3 ... tray.log.1, tray.log: the whole tray log, oldest line first.
function Get-TrayLog { @(Get-ChildItem -LiteralPath $logs -Filter 'tray.log*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending | ForEach-Object { Get-Content -LiteralPath $_.FullName -Encoding UTF8 }) }
function Wait-Until([scriptblock]$cond, [int]$seconds, [int]$stepMs = 1000) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) { if (& $cond) { return $true }; Start-Sleep -Milliseconds $stepMs }
  return [bool](& $cond)
}

# Local\ mutexes and events are per session; the tray lives in the signed-in desktop session,
# ssh does not. Forward a tray command through a one-off interactive scheduled task.
function Invoke-InUserSession([string]$arguments) {
  $name = "ma-tray-e2e-once-" + [guid]::NewGuid().ToString('N').Substring(0, 8)
  $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$wrapper`" $arguments"
  $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive
  Register-ScheduledTask -TaskName $name -Action $action -Principal $principal -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries) | Out-Null
  try {
    Start-ScheduledTask -TaskName $name
    Start-Sleep -Seconds 2
    Wait-Until { (Get-ScheduledTask -TaskName $name).State -ne 'Running' } 30 | Out-Null
  } finally { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
}

# Batch 6 item 5: `-Command stop` from this ssh session ends the tray and its daemon, the
# scheduled task's ensure runs but starts nothing, and `-Command start` brings both back.
function Test-StopStart {
  if (-not (Get-ScheduledTask -TaskName $instance -ErrorAction SilentlyContinue)) {
    & "$repo\scripts\windows-autostart.ps1" -Action Enable -TaskName $instance -TrayScript $wrapper -RunValueName $instance -LegacyTaskNames @() | Out-Null
  }
  if (@(Get-TestTrays).Count -eq 0) { Start-ScheduledTask -TaskName $instance }
  Check 'b6-5' 'test tray and daemon run before stop' (Wait-Until { @(Get-TestTrays).Count -eq 1 -and ($s = Get-TrayStatus) -and $s.cdpConnected } 90)
  $trayPid = @(Get-TestTrays)[0].ProcessId
  $stoppedAt = Get-Date
  $stop = (powershell.exe -NoProfile -ExecutionPolicy Bypass -File $wrapper -Command stop 2>&1 | ForEach-Object { "$_" }) -join ' | '
  Note "stop: $stop"
  Check 'b6-5' 'stop ends the tray by itself (no kill) and the daemon' ($stop -match "tray $trayPid exited" -and (Wait-Until { @(Get-TestTrays).Count -eq 0 -and @(Get-TestDaemons).Count -eq 0 } 20)) $stop
  Check 'b6-5' 'the tray logged the stop request' (@(Get-TrayLog | Select-String '收到 -Command stop').Count -ge 1)
  Check 'b6-5' 'the browser keeps running' ([bool](Get-Process -Id $chromePid -ErrorAction SilentlyContinue))
  Note "watching $AutostartWaitSeconds s: the 5-minute ensure must start nothing"
  $seen = 0
  while (((Get-Date) - $stoppedAt).TotalSeconds -lt $AutostartWaitSeconds) {
    $seen += @(Get-TestTrays).Count + @(Get-TestDaemons).Count
    Start-Sleep -Seconds 5
  }
  $lastRun = (Get-ScheduledTaskInfo -TaskName $instance).LastRunTime
  Check 'b6-5' "ensure ran during the $AutostartWaitSeconds s and started neither tray nor daemon" ($seen -eq 0 -and $lastRun -gt $stoppedAt) "last run $($lastRun.ToString('HH:mm:ss')), stopped $($stoppedAt.ToString('HH:mm:ss')), seen=$seen"
  $start = (powershell.exe -NoProfile -ExecutionPolicy Bypass -File $wrapper -Command start 2>&1 | ForEach-Object { "$_" }) -join ' | '
  Note "start: $start"
  Check 'b6-5' 'start brings the tray back through its task, and the daemon connected' ($start -match 'started the scheduled task' -and (Wait-Until { @(Get-TestTrays).Count -eq 1 -and ($s = Get-TrayStatus) -and $s.cdpConnected } 90))
  Check 'b6-5' 'the stop file is gone and the browser was never restarted' (-not (Test-Path -LiteralPath (Join-Path $home2 'browser\tray-stopped')) -and (Get-Process -Id $chromePid -ErrorAction SilentlyContinue))
}

$protectedBefore = Get-Protected
$chrome = $proxy = $null
try {
  # ---------------------------------------------------------------- setup
  foreach ($port in @($DaemonPort, $ChromePort, $ProxyPort)) {
    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) { throw "Port $port is in use; pick another." }
  }
  Set-Content -LiteralPath $wrapper -Encoding UTF8 -Value @"
param([string]`$Command = '')
`$env:BB_BROWSER_HOME = '$home2'
`$env:BB_DAEMON_PORT = '$DaemonPort'
`$env:MA_BROWSER_TRAY_INSTANCE = '$instance'
`$env:MA_BROWSER_NO_LAUNCH = '1'
`$env:MA_BROWSER_TRAY_LOG_MAX_BYTES = '2048'
if (`$Command) { & '$repo\scripts\windows-tray.ps1' -Command `$Command } else { & '$repo\scripts\windows-tray.ps1' }
"@
  $chromeExe = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
  # A fresh profile makes Chrome 153+ try a blank-password logon (event 4625, account lockout);
  # the repo's shared seedNewProfileLocalState writes the Local State that turns that off.
  $seedModule = (New-Object System.Uri (Join-Path $repo 'packages\shared\src\chrome-local-state.mjs')).AbsoluteUri
  & $node --input-type=module -e "import { seedNewProfileLocalState } from '$seedModule'; seedNewProfileLocalState(process.argv[1]);" "$TestDir\chrome-profile"
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath "$TestDir\chrome-profile\Local State")) { throw 'Could not write Local State for the test Chrome profile' }
  $chrome = Start-Process -FilePath $chromeExe -PassThru -WindowStyle Hidden -ArgumentList @(
    '--headless=new', "--remote-debugging-port=$ChromePort", "--user-data-dir=`"$TestDir\chrome-profile`"",
    '--no-first-run', '--no-default-browser-check', 'about:blank')
  $proxy = Start-Process -FilePath $node -PassThru -WindowStyle Hidden -ArgumentList @("`"$repo\scripts\lib\cdp-stall-proxy.mjs`"", $ProxyPort, $ChromePort, "`"$stallFile`"") `
    -RedirectStandardOutput (Join-Path $TestDir 'proxy.out.log') -RedirectStandardError (Join-Path $TestDir 'proxy.err.log')
  if (-not (Wait-Until { try { Invoke-RestMethod "http://127.0.0.1:$ProxyPort/json/version" -TimeoutSec 2 | Out-Null; $true } catch { $false } } 30)) { throw 'Test Chrome is not reachable through the proxy' }
  # The isolated daemon takes this browser as its managed one (tray mode only drives the managed browser).
  $version = Invoke-RestMethod "http://127.0.0.1:$ProxyPort/json/version" -TimeoutSec 5
  New-Item -ItemType Directory -Force -Path (Join-Path $home2 'browser') | Out-Null
  [IO.File]::WriteAllText((Join-Path $home2 'browser\cdp-port'), "$ProxyPort")
  [IO.File]::WriteAllText((Join-Path $home2 'browser\debugger-url'), [string]$version.webSocketDebuggerUrl)
  [IO.File]::WriteAllText((Join-Path $home2 'browser\mode.json'), '{"mode":"headless"}')
  $chromePid = $chrome.Id
  Note "test Chrome $chromePid on $ChromePort, proxy $($proxy.Id) on $ProxyPort"
  if ($StopStartOnly) { Test-StopStart; return }

  # ------------------------------------------------- item 5: crash on start
  Copy-Item -LiteralPath $daemonJs -Destination "$daemonJs.orig" -Force
  $orig = [IO.File]::ReadAllText($daemonJs)
  $nl = $orig.IndexOf("`n")
  $counter = $crashLog.Replace('\', '\\')
  $inject = "import { appendFileSync as __maE2eAppend } from 'node:fs';`n__maE2eAppend('$counter', new Date().toISOString() + '\n');`nthrow new Error('ma-browser e2e: injected crash on start');`n"
  [IO.File]::WriteAllText($daemonJs, $orig.Substring(0, $nl + 1) + $inject + $orig.Substring($nl + 1))

  $enable = & "$repo\scripts\windows-autostart.ps1" -Action Enable -TaskName $instance -TrayScript $wrapper -RunValueName $instance -LegacyTaskNames @()
  Note "test autostart: $(($enable | ConvertFrom-Json).triggers -join ', ')"
  $trayStarted = Get-Date
  Start-ScheduledTask -TaskName $instance
  Check '6' 'test tray starts from its scheduled task' (Wait-Until { @(Get-TestTrays).Count -eq 1 } 30)
  Note "watching the crashing daemon for $ObserveSeconds s"
  while (((Get-Date) - $trayStarted).TotalSeconds -lt $ObserveSeconds) { Start-Sleep -Seconds 15; Read-Daemon | Out-Null }
  $starts = @(if (Test-Path $crashLog) { Get-Content $crashLog | ForEach-Object { [DateTime]::Parse($_) } })
  $gaps = @(for ($i = 1; $i -lt $starts.Count; $i++) { [int]($starts[$i] - $starts[$i - 1]).TotalSeconds })
  $log = Get-TrayLog
  Check '5' "at most 6 daemon starts in $ObserveSeconds s" ($starts.Count -ge 2 -and $starts.Count -le 6) "starts=$($starts.Count) gaps(s)=$($gaps -join ',')"
  $growing = $gaps.Count -ge 1
  for ($i = 1; $i -lt $gaps.Count; $i++) { if ($gaps[$i] -le $gaps[$i - 1]) { $growing = $false } }
  Check '5' 'gaps between restarts keep growing' $growing ($gaps -join ' < ')
  Check '5' 'tray stopped after 5 consecutive failed starts' (@($log | Select-String '停止自动重启').Count -ge 1 -and $starts.Count -eq 5)
  $stoppedLine = @($log | Select-String '状态：已停止：') | Select-Object -Last 1
  Check '5' 'tray shows 已停止 with the reason' ([bool]$stoppedLine) $(if ($stoppedLine) { $stoppedLine.Line.Substring($stoppedLine.Line.IndexOf('状态')) })
  Check '8' 'tray log records every restart with its count' (@(1..5 | Where-Object { $log -match "自动启动后台：连续第 $_ 次" }).Count -eq 5)

  # Remove the crash and use the tray's restart (the same function as the menu item).
  Copy-Item -LiteralPath "$daemonJs.orig" -Destination $daemonJs -Force
  Remove-Item -LiteralPath "$daemonJs.orig"
  $restartAt = Get-Date
  Invoke-InUserSession '-Command restart'
  $up = Wait-Until { $s = Get-TrayStatus; $s -and $s.cdpConnected } 60
  Check '5' 'after removing the crash, one restart brings the daemon back connected' $up "in $([int]((Get-Date) - $restartAt).TotalSeconds) s"
  Check '5' 'restart was logged as manual' (@(Get-TrayLog | Select-String '手动重启后台').Count -ge 1)
  Check '5' 'tray shows connected again' (Wait-Until { @(Get-TrayLog | Select-String '状态：浏览器已连接').Count -ge 1 } 15)
  Check '5' 'no crash after the crash was removed' (@(Get-Content $crashLog).Count -eq $starts.Count)

  # ------------------------------------------- item 7: degraded + reconnect
  $daemonPid = (Get-TestDaemons | Select-Object -First 1).ProcessId
  # A tab of our own on the test browser, so evals have a target.
  $tab = (Send-Command @{ id = 'e2e-tab'; action = 'tab_new' }).data.tab
  $before = Send-Command @{ id = 'e2e-1'; action = 'eval'; script = '1+1'; tabId = $tab; timeoutMs = 2000 }
  Check '7' 'command works before the socket stalls' ([bool]$before.success) ([string]$before.error)
  New-Item -ItemType File -Force -Path $stallFile | Out-Null
  Start-Sleep -Milliseconds 500
  foreach ($i in 1..3) { Send-Command @{ id = "e2e-stall-$i"; action = 'eval'; script = '1+1'; tabId = $tab; timeoutMs = 1000 } | Out-Null }
  $status = Get-TrayStatus
  Check '7' 'daemon still claims a connected browser while commands time out' ($status.cdpConnected -and $status.health.state -ne 'ok') "health=$($status.health.state): $($status.health.reasons -join '; ')"
  $degradedSeen = Wait-Until { @(Get-TrayLog | Select-String '状态：降级：').Count -ge 1 } 15
  $tail = @(Get-TrayLog)
  $degradedIdx = ($tail | Select-String '状态：降级：' | Select-Object -Last 1).LineNumber
  Check '7' 'tray shows 降级, not connected' ($degradedSeen -and -not (@($tail | Select-Object -Skip $degradedIdx) -match '状态：浏览器已连接')) $(if ($degradedIdx) { $tail[$degradedIdx - 1].Substring($tail[$degradedIdx - 1].IndexOf('状态')) })
  $modeStuck = Invoke-Cli @('mode', 'status', '--json')
  Note "mode status while stalled: $modeStuck"
  $stuck = try { $modeStuck | ConvertFrom-Json } catch { $null }
  Check '7' 'mode status says degraded, names the cause and the next step, no ECONNREFUSED' ($stuck -and $modeStuck -cnotmatch 'ECONNREFUSED' -and $stuck.connected -eq $false -and $stuck.health -and $stuck.reason -match 'time out' -and $stuck.action -eq 'ma-browser daemon reconnect')
  # This script runs in the ssh session, not the tray's desktop session.
  Check '7' 'mode status sees the tray from another session' ($stuck -and $stuck.trayRunning -eq $true) "trayRunning=$($stuck.trayRunning)"
  Invoke-InUserSession '-Command reconnect'
  $recovered = Wait-Until { $s = Get-TrayStatus; $s -and $s.health.state -eq 'ok' -and @(Get-TrayLog | Select-String '重新连接完成：1/1').Count -ge 1 } 30
  Check '7' 'reconnect recovers the connection' $recovered
  $after = Send-Command @{ id = 'e2e-2'; action = 'eval'; script = '1+1'; tabId = $tab; timeoutMs = 2000 }
  Check '7' 'commands work again after reconnect, same short tab ID' ([bool]$after.success -and $tab -and $after.data.tab -eq $tab) "$($after.error) tab=$tab->$($after.data.tab)"
  Check '7' 'browser was not restarted, daemon kept running' ((Get-Process -Id $chromePid -ErrorAction SilentlyContinue) -and @(Get-TestDaemons).Count -eq 1 -and @(Get-TestDaemons)[0].ProcessId -eq $daemonPid)
  Check '7' 'tray shows connected after reconnect' (Wait-Until { $l = @(Get-TrayLog); ($l | Select-String '状态：浏览器已连接' | Select-Object -Last 1).LineNumber -gt $degradedIdx } 15)
  Remove-Item -LiteralPath $stallFile -Force

  # Tray and daemon disagree: the daemon the tray started is gone.
  Get-TestDaemons | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  $modeGone = Invoke-Cli @('mode', 'status', '--json')
  $modeSwitch = Invoke-Cli @('mode', 'headed', '--json')
  Note "mode status, daemon gone: $modeGone"
  Note "mode headed, daemon gone: $modeSwitch"
  Check '7' 'mode reports why (no daemon listening) and what next, never ECONNREFUSED' ($modeGone -cnotmatch 'ECONNREFUSED' -and $modeSwitch -cnotmatch 'ECONNREFUSED' -and $modeGone -match 'No daemon is listening' -and $modeSwitch -match 'No daemon is listening' -and $modeSwitch -match '"code":"daemon_unreachable"' -and $modeGone -match '"hint"')
  Check '5' 'tray brings a killed daemon back by itself' (Wait-Until { $s = Get-TrayStatus; $s -and $s.cdpConnected } 60)

  # ------------------------------------------------- item 6: autostart
  $daemonPid = (Get-TestDaemons | Select-Object -First 1).ProcessId
  $killed = Get-TestTrays
  $killed | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  $killedAt = Get-Date
  Note "killed test tray $($killed.ProcessId -join ','); waiting up to $AutostartWaitSeconds s for the scheduled task"
  $maxTrays = 0
  $back = $false
  while (((Get-Date) - $killedAt).TotalSeconds -lt $AutostartWaitSeconds) {
    $n = @(Get-TestTrays).Count
    if ($n -gt $maxTrays) { $maxTrays = $n }
    if ($n -ge 1) { $back = $true; break }
    Start-Sleep -Seconds 5
  }
  $backAfter = [int]((Get-Date) - $killedAt).TotalSeconds
  Check '6' 'killed tray is back within 5 minutes' ($back -and $backAfter -le 310) "after $backAfter s"
  # A killed tray closes its only mutex handle, so Windows drops the mutex; the new tray just creates it.
  Check '6' 'the new tray found the daemon still running' (Wait-Until { @(Get-TrayLog | Select-Object -Last 5 | Select-String '状态：浏览器已连接').Count -ge 1 } 15)
  Invoke-InUserSession '-Command ensure'
  Invoke-InUserSession ''
  Start-Sleep -Seconds 3
  $n = @(Get-TestTrays).Count
  Check '6' 'still exactly one tray after two more launches' ($n -eq 1 -and $maxTrays -le 1) "trays=$n"
  $report = & "$repo\scripts\windows-autostart.ps1" -Action Report -TaskName $instance -TrayScript $wrapper -RunValueName $instance -LegacyTaskNames @() | ConvertFrom-Json
  Check '6' 'autostart lives only in the scheduled task (logon + every 5 min), no Run value' ($report.taskOk -and -not $report.runValue) ($report.triggers -join ', ')
  Check '6' 'daemon and browser untouched by the tray restart' ((Get-Process -Id $chromePid -ErrorAction SilentlyContinue) -and @(Get-TestDaemons)[0].ProcessId -eq $daemonPid)

  # --------------------------------------------------- item 8: tray log
  $logFiles = @(Get-ChildItem -LiteralPath $logs -Filter 'tray.log*')
  Check '8' 'tray log rolls over by size' (($logFiles | Where-Object Name -eq 'tray.log.1') -and -not ($logFiles | Where-Object { $_.Length -gt 2048 + 1024 })) (($logFiles | ForEach-Object { "$($_.Name)=$($_.Length)" }) -join ' ')
  Read-Daemon | Out-Null
  $leaks = @(Get-ChildItem -LiteralPath $logs -File | Where-Object { $text = Read-Shared $_.FullName; @($tokens | Where-Object { $text.Contains($_) }).Count -gt 0 } | ForEach-Object Name)
  Check '8' "no daemon token in any log ($($tokens.Count) tokens checked)" ($leaks.Count -eq 0 -and $tokens.Count -ge 1) ($leaks -join ',')

  Test-StopStart
} catch {
  Check 'run' 'e2e run completed' $false $_.ToString()
} finally {
  # ----------------------------------------------------------- cleanup
  try { Copy-Item -Path (Join-Path $logs '*') -Destination $ReportDir -Force -ErrorAction SilentlyContinue } catch { }
  try { Copy-Item -Path $crashLog -Destination $ReportDir -Force -ErrorAction SilentlyContinue } catch { }
  try { Unregister-ScheduledTask -TaskName $instance -Confirm:$false -ErrorAction SilentlyContinue } catch { }
  Get-Procs 'powershell.exe' $wrapper | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-TestDaemons | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  if ($proxy) { Stop-Process -Id $proxy.Id -Force -ErrorAction SilentlyContinue }
  Get-Procs 'chrome.exe' $TestDir | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
  if (Test-Path "$daemonJs.orig") { Copy-Item -LiteralPath "$daemonJs.orig" -Destination $daemonJs -Force }
  # The shells that launched this script (ssh bash, powershell) carry $TestDir on their command lines; skip them.
  $allProcs = @(Get-CimInstance Win32_Process)
  $ancestors = @{}
  for ($p = [uint32]$PID; $p -and -not $ancestors.ContainsKey($p); $p = ($allProcs | Where-Object ProcessId -eq $p | Select-Object -First 1).ParentProcessId) { $ancestors[$p] = $true }
  $leftovers = @($allProcs | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($TestDir, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and -not $ancestors.ContainsKey($_.ProcessId) })
  foreach ($l in $leftovers) { Note "leftover: $($l.ProcessId) $($l.Name) $($l.CommandLine)" }
  $listening = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in @($DaemonPort, $ChromePort, $ProxyPort) })
  Check 'cleanup' 'no test process or port left' ($leftovers.Count -eq 0 -and $listening.Count -eq 0) "procs=$($leftovers.Count) ports=$($listening.LocalPort -join ',')"
  $protectedAfter = Get-Protected
  $gone = @($protectedBefore | Where-Object { $protectedAfter -notcontains $_ })
  Check 'safety' "real tray, daemon and browsers untouched ($($protectedBefore.Count) processes)" ($gone.Count -eq 0) ($gone -join '; ')
  if (-not $Keep) {
    Set-Location $env:TEMP
    cmd /c rmdir /s /q "`"$TestDir`"" 2>$null
    Check 'cleanup' 'test directory removed' (-not (Test-Path -LiteralPath $TestDir))
  }
  $results | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $ReportDir 'results.json') -Encoding UTF8
  $failed = @($results | Where-Object { -not $_.ok }).Count
  Write-Output "SUMMARY: $($results.Count - $failed) passed, $failed failed; logs in $ReportDir"
  if ($failed) { exit 1 } else { exit 0 }
}
