# Point the ma-browser skill of the agents used on this Windows machine at this
# checkout's skills\ma-browser (a directory junction: no admin rights needed), so
# there is one copy and it matches the installed commands.
#
# Run from omega over ssh, not from an Amp thread on Windows (writes there land in
# Amp's MSIX layer):
#   ssh <win> powershell -NoProfile -ExecutionPolicy Bypass -File D:/ma-browser/scripts/install/skill-links.ps1 [-DryRun]
# (forward slashes: the ssh login shell on WIN is bash, which eats backslashes)
#
# Default targets: pi (~\.pi\agent\skills\ma-browser) and Amp
# (~\.config\agents\skills\ma-browser). Codex, Gemini and Claude Desktop are not
# used on this machine (batch 3, decision 5) and get nothing.
# A target that is a real directory is renamed to <target>.bak-<timestamp> first.
param(
  [switch]$DryRun,
  [string[]]$Targets
)
$ErrorActionPreference = "Stop"

$skill = Join-Path (Resolve-Path (Join-Path $PSScriptRoot "..\..")) "skills\ma-browser"
if (-not (Test-Path (Join-Path $skill "SKILL.md"))) { Write-Error "skill-links: $skill\SKILL.md is missing"; exit 1 }
if (-not $Targets) {
  $Targets = @(
    (Join-Path $env:USERPROFILE ".pi\agent\skills\ma-browser"),
    (Join-Path $env:USERPROFILE ".config\agents\skills\ma-browser")
  )
}
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"

foreach ($t in $Targets) {
  $item = Get-Item -LiteralPath $t -Force -ErrorAction SilentlyContinue
  $isLink = $item -and $item.LinkType
  if ($isLink -and ((@($item.Target)[0]).TrimEnd('\') -eq $skill.TrimEnd('\'))) { "  up to date: $t"; continue }
  if ($DryRun) {
    if ($isLink) { "  would: relink $t -> $skill (was -> $(@($item.Target)[0]))" }
    elseif ($item) { "  would: move $t to $t.bak-$stamp, then link it -> $skill" }
    else { "  would: link $t -> $skill" }
    continue
  }
  New-Item -ItemType Directory -Force -Path (Split-Path $t) | Out-Null
  if ($isLink) { [System.IO.Directory]::Delete($t) }  # removes the junction only, never its target
  elseif ($item) { Rename-Item -LiteralPath $t -NewName ((Split-Path $t -Leaf) + ".bak-$stamp"); "  moved: $t -> $t.bak-$stamp" }
  New-Item -ItemType Junction -Path $t -Target $skill | Out-Null
  "  linked: $t -> $skill"
}
