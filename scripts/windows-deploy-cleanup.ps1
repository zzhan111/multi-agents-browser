param(
  # Report what would change, change nothing. Run once with -DryRun, read it, then run without.
  [switch]$DryRun,
  [string]$Repo = (Split-Path -Parent $PSScriptRoot),
  [string]$OldDir = 'D:\ma-browser-tray-multi.bak-20261216',
  [string]$BackupDir = (Join-Path $env:USERPROFILE (".ma-browser-cleanup-backup-" + (Get-Date -Format 'yyyyMMdd-HHmmss')))
)
# Batch 3 item 4 on WIN: a clean install where `ma-browser` just works.
#   1. Put <repo>\bin (ma-browser.cmd) on the user PATH.
#   2. Back up, then remove the agent MCP entries that point at the retired Magpie gateway
#      (127.0.0.1:3425): Codex config.toml, Gemini settings.json, Antigravity mcp_config.json.
#      Only those entries are removed; the rest of each file stays.
#   3. Delete the old tray directory, but only when no Run value, scheduled task, shortcut or
#      agent config still names it.
# Run it over ssh from omega (never from inside an MSIX app such as Amp: those writes are lost).
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$Repo = [IO.Path]::GetFullPath($Repo)
$changes = New-Object System.Collections.Generic.List[string]
function Say([string]$text) { Write-Output $text }
function Change([string]$text, [scriptblock]$do) {
  $changes.Add($text) | Out-Null
  if ($DryRun) { Say "WOULD $text" } else { & $do; Say "DONE  $text" }
}
function Backup([string]$file) {
  if ($DryRun) { return }
  New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null
  $dest = Join-Path $BackupDir (($file -replace '^[A-Za-z]:\\', '') -replace '[\\/]', '__')
  Copy-Item -LiteralPath $file -Destination $dest -Force
}
function Write-Utf8NoBom([string]$file, [string]$text) {
  [IO.File]::WriteAllText($file, $text, (New-Object System.Text.UTF8Encoding $false))
}
$dead = '127\.0\.0\.1:3425|localhost:3425'

# Codex config.toml: a table (and its comments) runs until the next table header. A server is
# [mcp_servers.<name>] plus subtables such as [mcp_servers.<name>.env]; a dead server goes with
# all of them, and every other table stays as it was.
function Remove-DeadMcpTables([string]$text, [string]$deadPattern) {
  $pattern = '(?ms)^\[mcp_servers\.("[^"\r\n]+"|[A-Za-z0-9_-]+)(?:\.[^\]\r\n]*)?\](?:(?!^\[).)*'
  $tables = @([regex]::Matches($text, $pattern))
  $deadServers = @($tables | Where-Object { $_.Value -match $deadPattern } | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)
  $hits = @($tables | Where-Object { $deadServers -contains $_.Groups[1].Value })
  $new = $text
  foreach ($h in $hits) { $new = $new.Replace($h.Value, '') }
  return @{ Text = $new.TrimStart("`r", "`n"); Removed = @($hits | ForEach-Object { ($_.Value -split "`n")[0].Trim() }) }
}

# ---------------------------------------------------------------- 1. PATH
$bin = Join-Path $Repo 'bin'
if (-not (Test-Path -LiteralPath (Join-Path $bin 'ma-browser.cmd'))) { throw "$bin\ma-browser.cmd missing; pull and build $Repo first." }
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @($userPath -split ';' | Where-Object { $_ })
if ($parts | Where-Object { $_.TrimEnd('\') -ieq $bin }) { Say "OK    $bin already on the user PATH" }
else {
  Change "add $bin to the user PATH" {
    [Environment]::SetEnvironmentVariable('Path', (($parts + $bin) -join ';'), 'User')
  }
}

# ------------------------------------------------- 2. dead Magpie MCP entries
$codex = Join-Path $env:USERPROFILE '.codex\config.toml'
if (Test-Path -LiteralPath $codex) {
  $text = [IO.File]::ReadAllText($codex)
  $result = Remove-DeadMcpTables $text $dead
  if ($result.Removed.Count) {
    Change "remove $($result.Removed -join ', ') from $codex (backup in $BackupDir)" {
      Backup $codex
      Write-Utf8NoBom $codex $result.Text
    }
  } else { Say "OK    $codex has no entry for port 3425" }
}

foreach ($json in @((Join-Path $env:USERPROFILE '.gemini\settings.json'), (Join-Path $env:USERPROFILE '.gemini\config\mcp_config.json'), (Join-Path $env:APPDATA 'Claude\claude_desktop_config.json'))) {
  if (-not (Test-Path -LiteralPath $json)) { Say "OK    $json does not exist"; continue }
  $raw = [IO.File]::ReadAllText($json)
  $obj = $raw | ConvertFrom-Json
  if (-not $obj.mcpServers) { Say "OK    $json has no mcpServers"; continue }
  $deadNames = @($obj.mcpServers.PSObject.Properties | Where-Object { ($_.Value | ConvertTo-Json -Compress -Depth 6) -match $dead } | ForEach-Object Name)
  if (-not $deadNames.Count) { Say "OK    $json has no entry for port 3425"; continue }
  Change "remove mcpServers $($deadNames -join ', ') from $json (backup in $BackupDir)" {
    Backup $json
    foreach ($n in $deadNames) { $obj.mcpServers.PSObject.Properties.Remove($n) }
    if (-not @($obj.mcpServers.PSObject.Properties).Count) { $obj.PSObject.Properties.Remove('mcpServers') }
    Write-Utf8NoBom $json ($obj | ConvertTo-Json -Depth 20)
  }
}

# ------------------------------------------------------ 3. old tray directory
if (Test-Path -LiteralPath $OldDir) {
  $needle = [regex]::Escape((Split-Path -Leaf $OldDir))
  $refs = New-Object System.Collections.Generic.List[string]
  foreach ($k in 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run', 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run') {
    (Get-ItemProperty $k -ErrorAction SilentlyContinue).PSObject.Properties | Where-Object { "$($_.Value)" -match $needle } | ForEach-Object { $refs.Add("registry $k\$($_.Name)") | Out-Null }
  }
  Get-ScheduledTask | ForEach-Object { $t = $_; $t.Actions | Where-Object { "$($_.Execute) $($_.Arguments) $($_.WorkingDirectory)" -match $needle } | ForEach-Object { $refs.Add("task $($t.TaskPath)$($t.TaskName)") | Out-Null } }
  $shell = New-Object -ComObject WScript.Shell
  # Shortcuts, and launcher scripts (Startup folder, desktop) that name the directory in their text.
  Get-ChildItem "$env:APPDATA\Microsoft\Windows\Start Menu", "$env:USERPROFILE\Desktop", 'C:\ProgramData\Microsoft\Windows\Start Menu' -Recurse -File -Include *.lnk, *.cmd, *.bat, *.vbs, *.ps1 -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.Extension -ieq '.lnk') {
      $s = $shell.CreateShortcut($_.FullName)
      if ("$($s.TargetPath) $($s.Arguments) $($s.WorkingDirectory)" -match $needle) { $refs.Add("shortcut $($_.FullName)") | Out-Null }
    } elseif ([IO.File]::ReadAllText($_.FullName) -match $needle) { $refs.Add("script $($_.FullName)") | Out-Null }
  }
  $configs = @("$env:USERPROFILE\.codex\config.toml", "$env:USERPROFILE\.gemini\settings.json", "$env:USERPROFILE\.gemini\config\mcp_config.json", "$env:APPDATA\Claude\claude_desktop_config.json", "$env:USERPROFILE\.config\magpie\library.json", "$env:USERPROFILE\.claude.json")
  foreach ($c in $configs) { if ((Test-Path -LiteralPath $c) -and ([IO.File]::ReadAllText($c) -match $needle)) { $refs.Add("config $c") | Out-Null } }
  $running = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match $needle -and $_.ProcessId -ne $PID })
  foreach ($p in $running) { $refs.Add("process $($p.ProcessId) $($p.Name)") | Out-Null }
  if ($refs.Count) {
    Say "KEEP  $OldDir is still referenced; fix these first:"
    $refs | ForEach-Object { Say "        $_" }
  } else {
    Change "delete $OldDir (nothing references it)" {
      # The \\?\ prefix lifts the 260-character limit for paths deep inside it.
      cmd /c rmdir /s /q "\\?\$([IO.Path]::GetFullPath($OldDir))" | Out-Null
      # rmdir can leave files a process still holds; only a directory that is really gone counts.
      if ($LASTEXITCODE -ne 0 -or (Test-Path -LiteralPath $OldDir)) { throw "could not delete $OldDir (rmdir exit $LASTEXITCODE); close whatever holds it and rerun" }
    }
  }
} else { Say "OK    $OldDir already gone" }

$left = @(Get-ChildItem D:\ -Directory | Where-Object Name -like '*ma-browser*' | ForEach-Object FullName)
Say "INFO  ma-browser directories on D:\ now: $($left -join ', ')"
Say "SUMMARY: $($changes.Count) change(s) $(if ($DryRun) { 'pending (dry run)' } else { 'applied' }). Open a new PowerShell and run: ma-browser --version"
