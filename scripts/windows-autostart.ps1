param(
  [ValidateSet('Enable', 'Disable', 'Status', 'Report')][string]$Action = 'Report',
  # One task per tray instance; a test tray passes its own names so the real autostart stays untouched.
  [string]$TaskName = 'ma-browser-tray',
  [string]$TrayScript = (Join-Path $PSScriptRoot 'windows-tray.ps1'),
  # Older autostart places that Enable removes, so sign-in starts the tray from exactly one place.
  [string]$RunValueName = 'ma-browser-tray',
  [string[]]$LegacyTaskNames = @('ma-browser-tray-oneshot'),
  [ValidateRange(1, 60)][int]$IntervalMinutes = 5
)
# Sign-in autostart for the Windows tray: one scheduled task that starts the tray at sign-in and
# re-checks every $IntervalMinutes minutes. The tray's single-instance mutex makes a check a no-op
# while a tray runs (-Command ensure also leaves a hidden tray hidden).
#
# Run it from a real user session or over ssh, never from a process inside an MSIX app container
# (such as one started by the Amp app): registry writes there are virtualized and lost at sign-in.
$ErrorActionPreference = 'Stop'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'

function Get-TrayTaskArguments {
  return "--headless powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$TrayScript`" -Command ensure"
}

function Test-TrayTask {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if (-not $task) { return $false }
  $logon = @($task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' -and $_.Enabled })
  $check = @($task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger' -and $_.Enabled -and $_.Repetition.Interval -eq "PT$($IntervalMinutes)M" })
  $exec = @($task.Actions | Where-Object { $_.Arguments -and $_.Arguments.ToLowerInvariant().Contains($TrayScript.ToLowerInvariant()) -and $_.Arguments.Contains('-Command ensure') })
  return $task.State -ne 'Disabled' -and $logon.Count -ge 1 -and $check.Count -ge 1 -and $exec.Count -ge 1
}

function New-TrayTaskXml {
  $esc = { param($s) [Security.SecurityElement]::Escape([string]$s) }
  $me = [Security.Principal.WindowsIdentity]::GetCurrent()
  $sid = $me.User.Value
  # COMPUTER\user; $env:USERDOMAIN reads WorkGroup in an ssh session and does not resolve.
  $user = $me.Name
  $start = (Get-Date).ToString('s')
  return @"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>ma-browser tray: start at sign-in, check every $IntervalMinutes minutes (one tray at a time).</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>$(& $esc $user)</UserId>
    </LogonTrigger>
    <TimeTrigger>
      <Enabled>true</Enabled>
      <StartBoundary>$start</StartBoundary>
      <Repetition>
        <Interval>PT$($IntervalMinutes)M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>$sid</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>$(& $esc (Get-TrayTaskArguments))</Arguments>
    </Exec>
  </Actions>
</Task>
"@
}

function Get-Report {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  $runValue = (Get-ItemProperty -Path $runKey -ErrorAction SilentlyContinue).$RunValueName
  [ordered]@{
    task = $TaskName
    taskOk = Test-TrayTask
    taskState = if ($task) { [string]$task.State } else { 'missing' }
    triggers = if ($task) { @($task.Triggers | ForEach-Object { "$($_.CimClass.CimClassName -replace '^MSFT_Task', '') every=$($_.Repetition.Interval)" }) } else { @() }
    action = if ($task) { @($task.Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) } else { @() }
    runValue = if ($runValue) { [string]$runValue } else { $null }
    legacyTasks = @($LegacyTaskNames | Where-Object { Get-ScheduledTask -TaskName $_ -ErrorAction SilentlyContinue })
  }
}

switch ($Action) {
  'Status' { return (Test-TrayTask) }
  'Report' { return ([pscustomobject](Get-Report) | ConvertTo-Json -Depth 4) }
  'Enable' {
    if (-not (Test-Path -LiteralPath $TrayScript)) { throw "Tray script not found: $TrayScript" }
    Register-ScheduledTask -TaskName $TaskName -Xml (New-TrayTaskXml) -Force | Out-Null
    if (-not (Test-TrayTask)) { throw "Scheduled task $TaskName was registered but does not look right." }
    Remove-ItemProperty -Path $runKey -Name $RunValueName -ErrorAction SilentlyContinue
    # Removing a task leaves a tray it already started running.
    foreach ($legacy in $LegacyTaskNames) { Unregister-ScheduledTask -TaskName $legacy -Confirm:$false -ErrorAction SilentlyContinue }
    return ([pscustomobject](Get-Report) | ConvertTo-Json -Depth 4)
  }
  'Disable' {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path $runKey -Name $RunValueName -ErrorAction SilentlyContinue
    return ([pscustomobject](Get-Report) | ConvertTo-Json -Depth 4)
  }
}
