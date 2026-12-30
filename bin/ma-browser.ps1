# `ma-browser` for PowerShell on Windows: calls node directly without cmd.exe,
# so &, |, >, <, spaces and %VAR% inside arguments are not re-parsed by ma-browser.cmd.
$scriptPath = $MyInvocation.MyCommand.Path
for ($hops = 0; $hops -lt 40; $hops++) {
  $item = Get-Item -LiteralPath $scriptPath -ErrorAction SilentlyContinue
  if (-not $item -or $item.LinkType -ne 'SymbolicLink' -or -not $item.Target) { break }
  $target = @($item.Target)[0]
  if (-not [IO.Path]::IsPathRooted($target)) {
    $target = Join-Path (Split-Path -Parent $scriptPath) $target
  }
  $scriptPath = $target
}
$cli = Join-Path (Split-Path -Parent (Split-Path -Parent $scriptPath)) 'dist\cli.js'

function Format-LegacyNativeArg([string]$value) {
  if ($value.Length -eq 0) { return '""' }
  $escaped = [regex]::Replace($value, '(\\*)"', '$1$1\"')
  if ($escaped -match '\s' -and -not ($escaped.StartsWith('"') -and $escaped.EndsWith('"'))) {
    $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
  }
  return $escaped
}

$nativeMode = if (Test-Path Variable:PSNativeCommandArgumentPassing) { [string]$PSNativeCommandArgumentPassing } else { '' }
$useLegacy = (
  $PSVersionTable.PSVersion.Major -lt 7 -or
  ($PSVersionTable.PSVersion.Major -eq 7 -and $PSVersionTable.PSVersion.Minor -lt 3) -or
  ($nativeMode -eq 'Legacy')
)

$forwarded = @()
foreach ($a in $args) {
  $s = if ($null -eq $a) { '' } else { [string]$a }
  if ($useLegacy) {
    $forwarded += (Format-LegacyNativeArg $s)
  } else {
    $forwarded += $s
  }
}

if ($MyInvocation.ExpectingInput) {
  $prevEncoding = $OutputEncoding
  $OutputEncoding = New-Object System.Text.UTF8Encoding $false
  try {
    $input | & node $cli @forwarded
  } finally {
    $OutputEncoding = $prevEncoding
  }
} else {
  & node $cli @forwarded
}
exit $LASTEXITCODE
