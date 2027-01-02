param(
  [Parameter(Mandatory = $true)][string]$Repo,
  # The commit scripts/deploy-windows.sh pushed from omega to refs/remotes/omega/main.
  [Parameter(Mandatory = $true)][string]$Commit,
  # Only the git part (refuse local changes, fast-forward, fix line endings): no tray, no build.
  [switch]$GitOnly
)
# The Windows half of a deploy. Run it through scripts/deploy-windows.sh on omega, which pushes the
# code here over ssh first: this machine never fetches from GitHub (a clone there times out).
#   1. stop, listing the files, when the checkout has local changes
#   2. ask the running tray to stop (tray-stopped) and wait, at most 15 s, for it to exit; when it
#      does not, take tray-stopped back and stop before anything changed. The tray is never ended
#      here: pid, name and start time from tray.pid only say which process to wait for
#   3. fast-forward to $Commit, then stop the daemon with the new tray script (the browser keeps
#      running; the 5-minute ensure stays paused until the last step)
#   4. check out again every file whose line endings do not match .gitattributes: git status
#      normalizes them, so a stale CRLF file looks clean
#   5. pnpm install --frozen-lockfile, pnpm build one package at a time (TURBO_CONCURRENCY=1: the
#      parallel build ran out of memory on a machine with 2 GB of commit left)
#   6. start the tray again, which starts the daemon
# Kept ASCII: deploy-windows.sh runs it from `git show`, which Windows PowerShell decodes as OEM.
$ErrorActionPreference = 'Stop'
# A native command's stderr is not an error here; exit codes are checked instead.
function Native([string]$what, [scriptblock]$run) {
  $eap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $out = & $run 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $eap }
  if ($LASTEXITCODE -ne 0) { $out | ForEach-Object { Write-Output "  $_" }; throw "$what failed (exit $LASTEXITCODE)" }
  return $out
}
$Repo = [IO.Path]::GetFullPath($Repo)

$dirty = @(Native 'git status' { git -C $Repo status --porcelain --untracked-files=all })
if ($dirty.Count) {
  Write-Output "deploy-windows: $Repo has local changes; nothing was deployed. Commit them elsewhere or discard them first:"
  $dirty | ForEach-Object { Write-Output "  $_" }
  exit 1
}
Native "commit $Commit (was it pushed?)" { git -C $Repo cat-file -e "$Commit^{commit}" } | Out-Null
$head = (Native 'git rev-parse' { git -C $Repo rev-parse HEAD }) | Select-Object -First 1
Native "fast-forward from $head" { git -C $Repo merge-base --is-ancestor HEAD $Commit } | Out-Null

$browserDir = Join-Path $(if ($env:BB_BROWSER_HOME) { $env:BB_BROWSER_HOME } else { Join-Path $env:USERPROFILE '.bb-browser' }) 'browser'
$stopFile = Join-Path $browserDir 'tray-stopped'
$pidFile = Join-Path $browserDir 'tray.pid'
if (-not $GitOnly -and (Test-Path -LiteralPath $pidFile)) {
  # tray.pid: "pid" (trays before batch 8) or "pid<TAB>program file<TAB>start time as FILETIME".
  $fields = @(([IO.File]::ReadAllText($pidFile)).Trim() -split "`t")
  $id = 0
  $old = if ([int]::TryParse($fields[0], [ref]$id)) { Get-Process -Id $id -ErrorAction SilentlyContinue }
  if ($old) {
    try { $null = $old.Handle; $start = "$($old.StartTime.ToFileTimeUtc())" } catch { $start = '' }
    if ($old.ProcessName -ne 'powershell' -or ($fields.Count -ge 3 -and $start -ne $fields[2])) { $old = $null }
  }
  if ($old) {
    $hadStop = Test-Path -LiteralPath $stopFile
    [IO.File]::WriteAllText($stopFile, [DateTime]::UtcNow.ToString('o'))
    if (-not $old.WaitForExit(15000)) {
      if (-not $hadStop) { Remove-Item -LiteralPath $stopFile -Force }
      Write-Output "deploy-windows: the tray (pid $($old.Id)) did not exit within 15 s of being asked to stop; nothing was deployed and nothing changed (code, daemon and tray as they were). End that tray or sign out and in again, then deploy again."
      exit 1
    }
    Write-Output "tray $($old.Id) exited"
  } else {
    # The process tray.pid names is gone, or is another program's now: the tray is not running.
    Remove-Item -LiteralPath $pidFile -Force
  }
}

Native 'git merge' { git -C $Repo merge --ff-only -q $Commit } | Out-Null
Write-Output "code: $head -> $Commit"
# Only scripts and sources changed so far: the running tray and daemon keep what they loaded.
$tray = Join-Path $Repo 'scripts\windows-tray.ps1'
if (-not $GitOnly) {
  try {
    Native 'tray stop' { powershell.exe -NoProfile -ExecutionPolicy Bypass -File $tray -Command stop } | ForEach-Object { Write-Output "  $_" }
  } catch {
    Write-Output "deploy-windows: $($_.Exception.Message). Already done: the code is at $Commit (was $head), not built, and tray-stopped is written, so ensure is paused. The lines above say which of the tray and the daemon stopped; stop the rest, then deploy again."
    exit 1
  }
}
# What this run has changed from here on: a later step that fails lists all of it.
$done = [Collections.Generic.List[string]]::new()
$done.Add("the code is at $Commit (was $head)")
if (-not $GitOnly) { $done.Add('the tray and the daemon are stopped and tray-stopped is written, so ensure is paused') }
try {
  $stale = @(Native 'git ls-files --eol' { git -C $Repo ls-files --eol } | ForEach-Object {
      if ($_ -match '^i/\S*\s+w/(\S*)\s+attr/.*\beol=(lf|crlf)\b.*\t(.+)$' -and $Matches[1] -ne $Matches[2]) { $Matches[3] }
    })
  foreach ($f in $stale) {
    Remove-Item -LiteralPath (Join-Path $Repo $f) -Force
    Native "git checkout $f" { git -C $Repo checkout -- $f } | Out-Null
    Write-Output "line endings: checked out $f again"
    $done.Add("checked out $f again")
  }
  if (-not $stale.Count) { Write-Output 'line endings: all match .gitattributes' }
  if ($GitOnly) { return }

  Native 'pnpm install' { cmd /c "pnpm.cmd -C `"$Repo`" install --frozen-lockfile" } | Select-Object -Last 3 | ForEach-Object { Write-Output "  $_" }
  $done.Add('installed the dependencies')
  $env:TURBO_CONCURRENCY = '1'
  Native 'pnpm build' { cmd /c "pnpm.cmd -C `"$Repo`" build" } | Select-Object -Last 3 | ForEach-Object { Write-Output "  $_" }
  $done.Add('built dist')
  Native 'tray start' { powershell.exe -NoProfile -ExecutionPolicy Bypass -File $tray -Command start } | ForEach-Object { Write-Output "  $_" }
} catch {
  $next = if ($GitOnly) { 'fix it, then deploy again' } else { 'fix it, then deploy again; until then no tray runs and ensure starts nothing (windows-tray.ps1 -Command start starts them)' }
  Write-Output "deploy-windows: $($_.Exception.Message). Already done: $($done -join '; '). $next."
  exit 1
}
Write-Output "deployed: $((Native 'version' { node (Join-Path $Repo 'dist\cli.js') --version }) -join ' ')"
