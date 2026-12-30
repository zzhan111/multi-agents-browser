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

function Format-Win32Arg([string]$value) {
  if ($value.Length -eq 0) { return '""' }
  if ($value -notmatch '[\s"]') { return $value }
  $escaped = [regex]::Replace($value, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
  return '"' + $escaped + '"'
}

$nativeMode = if (Test-Path Variable:PSNativeCommandArgumentPassing) { [string]$PSNativeCommandArgumentPassing } else { '' }
$useLegacy = (
  $PSVersionTable.PSVersion.Major -lt 7 -or
  ($PSVersionTable.PSVersion.Major -eq 7 -and $PSVersionTable.PSVersion.Minor -lt 3) -or
  ($nativeMode -eq 'Legacy')
)

$rawArgs = @()
$needsDirectSpawn = $false
foreach ($a in $args) {
  $s = if ($null -eq $a) { '' } else { [string]$a }
  $rawArgs += $s
  if ($useLegacy -and ($s.Length -eq 0 -or $s.Contains('"'))) {
    $needsDirectSpawn = $true
  }
}

if ($needsDirectSpawn) {
  # PowerShell 5.1's native command binder mangles empty arguments and values
  # that combine quotes with whitespace (e.g. JSON bodies). Invoke node via
  # ProcessStartInfo with exact Win32 CommandLineToArgvW quoting instead.
  $nodeExe = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $nodeExe
  $allArgs = @($cli) + $rawArgs
  $psi.Arguments = ($allArgs | ForEach-Object { Format-Win32Arg $_ }) -join ' '
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding $false
  $psi.RedirectStandardError = $false
  $psi.RedirectStandardInput = $MyInvocation.ExpectingInput
  $proc = [System.Diagnostics.Process]::Start($psi)
  if ($MyInvocation.ExpectingInput) {
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $stdinLines = @($input)
    if ($stdinLines.Count -gt 0) {
      $utf8 = New-Object System.Text.UTF8Encoding $false
      $bytes = $utf8.GetBytes(($stdinLines -join "`n") + "`n")
      $proc.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
    }
    $proc.StandardInput.Close()
    $proc.WaitForExit()
    $outText = $outTask.GetAwaiter().GetResult()
    if ($outText.Length -gt 0) {
      ($outText -replace "\r?\n$", "") -split "\r?\n"
    }
  } else {
    while ($null -ne ($line = $proc.StandardOutput.ReadLine())) {
      Write-Output $line
    }
    $proc.WaitForExit()
  }
  $global:LASTEXITCODE = $proc.ExitCode
  exit $proc.ExitCode
}

if ($MyInvocation.ExpectingInput) {
  $prevEncoding = $OutputEncoding
  $OutputEncoding = New-Object System.Text.UTF8Encoding $false
  try {
    $input | & node $cli @rawArgs
  } finally {
    $OutputEncoding = $prevEncoding
  }
} else {
  & node $cli @rawArgs
}
exit $LASTEXITCODE
