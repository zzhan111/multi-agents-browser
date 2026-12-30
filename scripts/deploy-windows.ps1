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
#   2. fast-forward to $Commit, then stop the tray and its daemon with the new tray script (the
#      browser keeps running; the 5-minute ensure stays paused until step 5)
#   3. check out again every file whose line endings do not match .gitattributes: git status
#      normalizes them, so a stale CRLF file looks clean
#   4. pnpm install --frozen-lockfile, pnpm build
#   5. start the tray again, which starts the daemon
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

Native 'git merge' { git -C $Repo merge --ff-only -q $Commit } | Out-Null
Write-Output "code: $head -> $Commit"
# Only scripts and sources changed so far: the running tray and daemon keep what they loaded.
$tray = Join-Path $Repo 'scripts\windows-tray.ps1'
if (-not $GitOnly) {
  Native 'tray stop' { powershell.exe -NoProfile -ExecutionPolicy Bypass -File $tray -Command stop } | ForEach-Object { Write-Output "  $_" }
}
$stale = @(Native 'git ls-files --eol' { git -C $Repo ls-files --eol } | ForEach-Object {
    if ($_ -match '^i/\S*\s+w/(\S*)\s+attr/.*\beol=(lf|crlf)\b.*\t(.+)$' -and $Matches[1] -ne $Matches[2]) { $Matches[3] }
  })
foreach ($f in $stale) {
  Remove-Item -LiteralPath (Join-Path $Repo $f) -Force
  Native "git checkout $f" { git -C $Repo checkout -- $f } | Out-Null
  Write-Output "line endings: checked out $f again"
}
if (-not $stale.Count) { Write-Output 'line endings: all match .gitattributes' }
if ($GitOnly) { return }

Native 'pnpm install' { cmd /c "pnpm.cmd -C `"$Repo`" install --frozen-lockfile" } | Select-Object -Last 3 | ForEach-Object { Write-Output "  $_" }
Native 'pnpm build' { cmd /c "pnpm.cmd -C `"$Repo`" build" } | Select-Object -Last 3 | ForEach-Object { Write-Output "  $_" }
Native 'tray start' { powershell.exe -NoProfile -ExecutionPolicy Bypass -File $tray -Command start } | ForEach-Object { Write-Output "  $_" }
Write-Output "deployed: $((Native 'version' { node (Join-Path $Repo 'dist\cli.js') --version }) -join ' ')"
