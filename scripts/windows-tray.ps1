# -Command ensure: start a tray unless one already runs (the scheduled task's 5-minute check; never un-hides a hidden tray).
# -Command restart|reconnect: ask the running tray to do what its menu item does.
# -Command stop: end the tray and its daemon (the browser keeps running) and pause ensure, e.g. for a
#   deploy; works over ssh. -Command start: undo that and start the tray in the signed-in session.
param([ValidateSet('ensure', 'restart', 'reconnect', 'stop', 'start')][string]$Command)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function Initialize-TrayInterop {
  Add-Type -TypeDefinition @'
using System;
using System.Management.Automation;
using System.Management.Automation.Runspaces;
using System.Runtime.InteropServices;
public static class MaTrayResources {
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr icon);

  // PowerShell delegates cannot run on arbitrary completion threads. These callbacks
  // only release worker resources; they never touch a control or wait on the UI thread.
  public static void StopWorker(PowerShell ps) {
    ps.BeginStop(ar => { try { ps.EndStop(ar); } finally { ps.Dispose(); } }, null);
  }
  public static void ClosePool(RunspacePool pool) {
    pool.BeginClose(ar => { try { pool.EndClose(ar); } finally { pool.Dispose(); } }, null);
  }
}

public sealed class MaTrayHotkeyWindow : System.Windows.Forms.NativeWindow, IDisposable {
  public const int WM_HOTKEY = 0x0312;
  public const int HOTKEY_ID = 0x4D41;
  public const uint MOD_ALT = 0x0001;
  public const uint MOD_CONTROL = 0x0002;
  public const uint MOD_SHIFT = 0x0004;
  public const uint MOD_NOREPEAT = 0x4000;
  public const uint VK_M = 0x4D;

  [DllImport("user32.dll", SetLastError = true)]
  static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

  [DllImport("user32.dll", SetLastError = true)]
  static extern bool UnregisterHotKey(IntPtr hWnd, int id);

  public event EventHandler HotkeyPressed;
  public bool IsRegistered { get; private set; }

  public MaTrayHotkeyWindow() {
    CreateHandle(new System.Windows.Forms.CreateParams());
  }

  public bool Register(uint modifiers, uint vk) {
    Unregister();
    if (Handle == IntPtr.Zero) return false;
    IsRegistered = RegisterHotKey(Handle, HOTKEY_ID, modifiers, vk);
    return IsRegistered;
  }

  public void Unregister() {
    if (IsRegistered && Handle != IntPtr.Zero) {
      UnregisterHotKey(Handle, HOTKEY_ID);
      IsRegistered = false;
    }
  }

  protected override void WndProc(ref System.Windows.Forms.Message m) {
    if (m.Msg == WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID) {
      EventHandler handler = HotkeyPressed;
      if (handler != null) handler(this, EventArgs.Empty);
    }
    base.WndProc(ref m);
  }

  public void Dispose() {
    Unregister();
    if (Handle != IntPtr.Zero) DestroyHandle();
  }
}
'@ -ReferencedAssemblies System.Windows.Forms
}

function New-TrayIcon {
  $bitmap = New-Object System.Drawing.Bitmap 32, 32
  $graphics = $font = $wrapper = $null
  $handle = [IntPtr]::Zero
  try {
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $graphics.FillEllipse([System.Drawing.Brushes]::RoyalBlue, 0, 0, 31, 31)
    $font = New-Object System.Drawing.Font('Arial', 17, [System.Drawing.FontStyle]::Bold)
    $graphics.DrawString('M', $font, [System.Drawing.Brushes]::White, 0, 1)
    $handle = $bitmap.GetHicon()
    $wrapper = [System.Drawing.Icon]::FromHandle($handle)
    return $wrapper.Clone()
  } finally {
    if ($wrapper) { $wrapper.Dispose() }
    if ($handle -ne [IntPtr]::Zero) { [MaTrayResources]::DestroyIcon($handle) | Out-Null }
    if ($font) { $font.Dispose() }
    if ($graphics) { $graphics.Dispose() }
    $bitmap.Dispose()
  }
}

function Get-TrayNow { [DateTime]::UtcNow }

# tray.log next to daemon.log. Rolls over by size: tray.log -> tray.log.1 ... tray.log.$logKeep.
function Write-TrayLog([string]$level, [string]$message) {
  try {
    $file = Join-Path $script:logDir 'tray.log'
    if ((Test-Path -LiteralPath $file) -and (Get-Item -LiteralPath $file).Length -ge $script:logMaxBytes) {
      for ($i = $script:logKeep - 1; $i -ge 1; $i--) {
        if (Test-Path -LiteralPath "$file.$i") { Move-Item -LiteralPath "$file.$i" -Destination "$file.$($i + 1)" -Force }
      }
      Move-Item -LiteralPath $file -Destination "$file.1" -Force
    }
    # Callers log strings, never objects that hold the daemon token; mask anything that looks
    # like one anyway, including JSON with any spacing ('"token":  "…"' from PS 5.1 ConvertTo-Json).
    $safe = $message -replace '(?i)(bearer\s+|token[\s"''`:=]{1,8})[A-Za-z0-9._~+/=-]{8,}', '$1<redacted>'
    $line = '{0} [{1}] [tray {2}] {3}' -f (Get-Date).ToString('o'), $level, $PID, $safe
    [IO.File]::AppendAllText($file, $line + "`n", (New-Object System.Text.UTF8Encoding $false))
  } catch { }
}

function Show-Balloon([string]$title, [string]$text) {
  $tray.BalloonTipTitle = $title
  $tray.BalloonTipText = if ($text) { $text } else { '未知错误' }
  $tray.ShowBalloonTip(5000)
}

# These functions and the pending map belong exclusively to the WinForms thread.
# Repeated openings/ticks share the outstanding job. Poll only while there is work.
function Request-TrayWork([string]$operation, [string]$target = '', [string]$browser = '') {
  if ($script:closing -or $pending.ContainsKey($operation)) { return }
  $job = @{ Operation = $operation; Target = $target; Browser = $browser; ModeVersion = $script:modeVersion; CdpVersion = $script:cdpVersion }
  $ps = [PowerShell]::Create()
  try {
    $ps.RunspacePool = $pool
    $ps.AddCommand($workerPath).AddParameters(@{ Operation = $operation; Paths = $paths; Target = $target; Browser = $browser }) | Out-Null
    $job.Pipeline = $ps
    $job.Async = $ps.BeginInvoke()
    $pending[$operation] = $job
    $completionTimer.Start()
  } catch {
    $ps.Dispose()
    Complete-TrayWork $job @{ success = $false; error = $_.Exception.Message }
  }
}

function Receive-TrayWork {
  foreach ($operation in @($pending.Keys)) {
    $job = $pending[$operation]
    if (-not $job.Async.IsCompleted) { continue }
    $pending.Remove($operation)
    try {
      $result = $job.Pipeline.EndInvoke($job.Async) | Select-Object -Last 1
      if ($null -eq $result) { throw '后台操作没有返回结果' }
    } catch { $result = @{ success = $false; error = $_.Exception.Message } }
    finally { $job.Pipeline.Dispose() }
    Complete-TrayWork $job $result
  }
  if ($pending.Count -eq 0) { $completionTimer.Stop() }
}

function Reset-BrowserItems {
  if (-not $script:dynamicBrowserItems) { return }
  foreach ($item in @($script:dynamicBrowserItems)) {
    if ($menu -and $menu.Items.Contains($item)) { $menu.Items.Remove($item) }
    $item.Dispose()
  }
  $script:dynamicBrowserItems.Clear()
}

function Add-DynamicMenuItem([string]$text, [bool]$enabled = $true, [bool]$checked = $false, [string]$tooltip = '', $tag = $null, [scriptblock]$onClick = $null) {
  $item = New-Object System.Windows.Forms.ToolStripMenuItem($text)
  $item.Enabled = $enabled
  $item.Checked = $checked
  if ($tooltip) { $item.ToolTipText = $tooltip }
  if ($null -ne $tag) { $item.Tag = $tag }
  if ($onClick) { $item.Add_Click($onClick) }
  $insertAt = if ($menu -and $sepMgmt) { $menu.Items.IndexOf($sepMgmt) } else { -1 }
  if ($insertAt -ge 0) { $menu.Items.Insert($insertAt, $item) }
  elseif ($menu) { $menu.Items.Add($item) | Out-Null }
  if ($null -ne $script:dynamicBrowserItems) { $script:dynamicBrowserItems.Add($item) | Out-Null }
}

function Update-ModeMenu {
  Reset-BrowserItems
  $isSwitching = $pending.ContainsKey('Switch') -or $pending.ContainsKey('ToggleAll')
  $browsers = @($script:cachedBrowsers | Where-Object { $_ })
  $controllable = @($browsers | Where-Object { $_.connected -and $_.canToggle })

  if ($showAllItem -and $hideAllItem -and $sepBulk) {
    if ($controllable.Count -ge 2) {
      $visibleCount = @($controllable | Where-Object { $_.mode -eq 'headed' }).Count
      $hiddenCount = @($controllable | Where-Object { $_.mode -eq 'headless' }).Count
      $showAllItem.Visible = $true
      $hideAllItem.Visible = $true
      $sepBulk.Visible = $true
      $showAllItem.Text = "显示全部浏览器 ($($controllable.Count))"
      $hideAllItem.Text = "隐藏全部浏览器 ($($controllable.Count))"
      $showAllItem.Enabled = (-not $isSwitching) -and ($hiddenCount -gt 0)
      $hideAllItem.Enabled = (-not $isSwitching) -and ($visibleCount -gt 0)
    } else {
      $showAllItem.Visible = $false
      $hideAllItem.Visible = $false
      $sepBulk.Visible = $false
    }
  }

  if (-not $menu) { return }

  if ($isSwitching) {
    Add-DynamicMenuItem '正在切换浏览器窗口…' $false $false
    return
  }

  if ($browsers.Count -gt 0) {
    foreach ($b in $browsers) {
      $tipParts = @()
      if ($b.readonlyReason) { $tipParts += [string]$b.readonlyReason }
      if ($b.userDataDir) { $tipParts += [string]$b.userDataDir }
      $tip = $tipParts -join "`n"
      $baseText = "$($b.id) · $($b.label) · $($b.tabs) 页"
      if ($b.offline) {
        Add-DynamicMenuItem "◌ $($b.id)  （$($b.readonlyReason)）" $false $false $tip
      } elseif (-not $b.connected) {
        Add-DynamicMenuItem "◌ $baseText  （重连中…）" $false $false $tip
      } elseif (-not $b.canToggle) {
        Add-DynamicMenuItem "◌ $baseText  （外部窗口 · 仅查看）" $false $false $tip
      } elseif ($b.mode -eq 'headless') {
        $tag = @{ Action = 'headed'; Browser = [string]$b.id }
        Add-DynamicMenuItem "○ $baseText  （点击显示）" $true $false $tip $tag {
          param($sender)
          Switch-BrowserMode $sender.Tag.Action $sender.Tag.Browser
        }
      } else {
        $tag = @{ Action = 'headless'; Browser = [string]$b.id }
        Add-DynamicMenuItem "● $baseText  （点击隐藏）" $true $true $tip $tag {
          param($sender)
          Switch-BrowserMode $sender.Tag.Action $sender.Tag.Browser
        }
      }
    }
    return
  }

  $mode = $script:cachedMode
  if ($mode -and $mode.connected -and $mode.mode -eq 'headless') {
    $hint = if ($mode.backend -eq 'native') { '热切换，保留标签页' } else { '显示窗口' }
    Add-DynamicMenuItem "切换为有头浏览器（$hint）" $true $false '' $null { Switch-BrowserMode 'headed' }
  } elseif ($mode -and $mode.connected -and $mode.mode -eq 'headed') {
    Add-DynamicMenuItem '切换为无头浏览器（隐藏窗口）' $true $true '' $null { Switch-BrowserMode 'headless' }
  } else {
    Add-DynamicMenuItem '切换浏览器窗口（未就绪）' $false $false
  }
}

function Switch-BrowserMode([string]$target, [string]$browser = '') {
  if ($pending.ContainsKey('Switch') -or $pending.ContainsKey('ToggleAll')) { return }
  $script:modeVersion++  # Ignore a menu query issued before this user action.
  Request-TrayWork 'Switch' $target $browser
  Update-ModeMenu
}

function Toggle-AllBrowsers {
  if ($pending.ContainsKey('Switch') -or $pending.ContainsKey('ToggleAll')) { return }
  $script:modeVersion++
  Request-TrayWork 'ToggleAll'
  Update-ModeMenu
}

function Set-StatusText([string]$message) {
  if ($statusItem.Text -ne $message) { Write-TrayLog info "状态：$message" }
  $statusItem.Text = $message
  $tip = "ma-browser - $message"
  $tray.Text = if ($tip.Length -gt 63) { $tip.Substring(0, 63) } else { $tip }
}

# Restart policy: a start counts until the daemon has stayed healthy for $stableSeconds.
# Waits between consecutive starts grow (startBackoffSeconds); after maxStartAttempts the
# tray stops restarting and says why, so a daemon that crashes on start cannot storm.
function Get-StartDelaySeconds([int]$attempts) {
  $i = [Math]::Min([Math]::Max($attempts - 1, 0), $script:startBackoffSeconds.Count - 1)
  return $script:startBackoffSeconds[$i]
}

function Update-RecoveryItems {
  if ($restartItem) {
    $restartItem.Visible = $script:stopped -or $script:healthFailures -gt 0
    $restartItem.Enabled = -not $pending.ContainsKey('Start')
  }
  if ($reconnectItem) {
    $reconnectItem.Visible = $script:degraded
    $reconnectItem.Enabled = -not $pending.ContainsKey('Reconnect')
  }
}

function Set-TrayHealth($result) {
  $status = $result.data
  $now = Get-TrayNow
  if ($result.success -and $status.running) {
    if ($script:healthFailures -ge 2 -or $script:stopped) { Write-TrayLog info '后台恢复响应' }
    $script:healthFailures = 0
    if ($script:stopped) { $script:stopped = $false; $script:stopReason = '' }
    $n = $status.connectedBrowserCount
    # A daemon that lists tabs while every command times out is not "connected".
    $health = $status.health
    $sick = $health -and $health.state -in @('degraded', 'stalled')
    # Only a daemon that is connected and healthy for a full minute clears the start count. A
    # daemon that answers but is degraded, or never reaches the browser, keeps it, so a daemon
    # that limps for a while and then crashes again still runs into the 5-start limit.
    if ($status.cdpConnected -and -not $sick) {
      if ($null -eq $script:healthySince) { $script:healthySince = $now }
      if ($script:startAttempts -gt 0 -and ($now - $script:healthySince).TotalSeconds -ge $script:stableSeconds) {
        Write-TrayLog info "后台已稳定运行 $($script:stableSeconds) 秒，连续启动计数清零（此前 $($script:startAttempts) 次）"
        $script:startAttempts = 0
      }
    } else { $script:healthySince = $null }
    if ($status.cdpConnected -and $sick) {
      $reason = (@($health.reasons) | Where-Object { $_ }) -join '; '
      if (-not $script:degraded) { Write-TrayLog warn "后台降级（$($health.state)）：$reason" }
      $script:degraded = $true
      Update-RecoveryItems
      Set-StatusText "降级：$reason（可点「重新连接」）"
      return
    }
    if ($script:degraded) { Write-TrayLog info '后台不再降级' }
    $script:degraded = $false
    Update-RecoveryItems
    if (-not $status.cdpConnected) {
      $script:cachedMode = $null
      if ($n -eq 0) { $script:cachedBrowsers = @() }
      $script:modeVersion++
      Update-ModeMenu
      if ($n -gt 0) { Set-StatusText "已连接 $n 个浏览器（默认浏览器重连中）" } else { Set-StatusText '正在连接浏览器' }
    } elseif ($n -gt 1) { Set-StatusText "已连接 $n 个浏览器" } else { Set-StatusText '浏览器已连接' }
    return
  }
  $script:healthySince = $null
  $script:degraded = $false
  $script:cachedMode = $null
  $script:cachedBrowsers = @()
  $script:modeVersion++
  Update-ModeMenu
  if (-not $result.retryable) {
    $script:healthFailures = 0
    Update-RecoveryItems
    Set-StatusText $result.error
    return
  }
  $script:healthFailures++
  Update-RecoveryItems
  # Allow a transient timeout. A reused PID must never veto recovery. The CLI owns startup.
  if (-not $result.missing -and $script:healthFailures -lt 2) { Set-StatusText '后台暂未响应'; return }
  if ($script:healthFailures -eq 2 -or ($result.missing -and $script:healthFailures -eq 1)) { Write-TrayLog warn "后台无响应：$($result.error)" }
  if ($script:stopped) { Set-StatusText "已停止：$($script:stopReason)"; return }
  if ($pending.ContainsKey('Start')) { Set-StatusText '正在启动后台'; return }
  if ($script:startAttempts -ge $script:maxStartAttempts) {
    $script:stopped = $true
    $script:stopReason = "后台连续启动 $($script:startAttempts) 次仍无响应"
    if ($script:lastStartError) { $script:stopReason += "（$($script:lastStartError)）" }
    Write-TrayLog error "停止自动重启：$($script:stopReason)。详见 daemon.log；修好后右键点「重启后台」。"
    Update-RecoveryItems
    Set-StatusText "已停止：$($script:stopReason)"
    Show-Balloon 'ma-browser 已停止自动重启' "$($script:stopReason)。修好后右键点「重启后台」。"
    return
  }
  if ($now -lt $script:nextStartAt) {
    Set-StatusText "后台未响应，$($script:nextStartAt.ToLocalTime().ToString('HH:mm:ss')) 第 $($script:startAttempts + 1) 次启动"
    return
  }
  $script:startAttempts++
  Write-TrayLog warn "自动启动后台：连续第 $($script:startAttempts) 次（上限 $($script:maxStartAttempts) 次）"
  Set-StatusText "后台未响应，正在启动（第 $($script:startAttempts) 次）"
  Request-TrayWork 'Start'
  Update-RecoveryItems
}

# Menu "重启后台" (and `windows-tray.ps1 -Command restart`): clear the stop, start now.
function Invoke-TrayRestart {
  if ($pending.ContainsKey('Start')) { return }
  Write-TrayLog info "手动重启后台（此前连续启动 $($script:startAttempts) 次$(if ($script:stopped) { '，已停止' })）"
  $script:stopped = $false
  $script:stopReason = ''
  $script:startAttempts = 1
  Set-StatusText '正在启动后台'
  Request-TrayWork 'Start'
  Update-RecoveryItems
}

# Menu "重新连接" (and `-Command reconnect`): new CDP sockets to the same browsers, no browser restart.
function Invoke-TrayReconnect {
  if ($pending.ContainsKey('Reconnect')) { return }
  Write-TrayLog info '手动重新连接浏览器'
  Set-StatusText '正在重新连接浏览器'
  Request-TrayWork 'Reconnect'
  Update-RecoveryItems
}

function Reset-CdpMenu {
  while ($cdpMenu.DropDownItems.Count -gt 0) { $cdpMenu.DropDownItems[0].Dispose() }
}

function Set-CdpMenu($result) {
  Reset-CdpMenu
  if (-not $result.success) {
    $cdpMenu.DropDownItems.Add('发现失败（见通知）').Enabled = $false
    Show-Balloon 'ma-browser 发现浏览器失败' $result.error
    return
  }
  $browsers = @($result.data.browsers | Where-Object { $_ })
  if ($browsers.Count -eq 0) {
    $cdpMenu.DropDownItems.Add('未发现：请用 --remote-debugging-port=9222 和独立 --user-data-dir 启动 Chrome').Enabled = $false
    return
  }
  $unattached = @($browsers | Where-Object { -not $_.attached })
  $attached = @($browsers | Where-Object { $_.attached })

  foreach ($b in $unattached) {
    $kind = if ($b.managed) { '受管' } else { '用户' }
    $item = New-Object System.Windows.Forms.ToolStripMenuItem("+ 接管 $($b.id)  $kind $($b.browser)  $($b.tabs) 页")
    $item.Tag = [string]$b.id
    if ($b.userDataDir) { $item.ToolTipText = [string]$b.userDataDir }
    $item.Add_Click({ param($sender) Request-CdpAttach ([string]$sender.Tag) })
    $cdpMenu.DropDownItems.Add($item) | Out-Null
  }
  if ($unattached.Count -gt 1) {
    $cdpMenu.DropDownItems.Add("+ 全部接管 ($($unattached.Count))").Add_Click({ Request-CdpAttach '--all' })
  }
  if ($unattached.Count -gt 0 -and $attached.Count -gt 0) {
    $cdpMenu.DropDownItems.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null
  }
  foreach ($b in $attached) {
    if ($b.origin -eq 'attached') {
      $cached = $script:cachedBrowsers | Where-Object { $_.id -eq $b.id } | Select-Object -First 1
      $isHidden = $cached -and $cached.mode -eq 'headless' -and $cached.backend -eq 'stealth'
      $label = if ($isHidden) { "− 恢复窗口并停止接管 $($b.id)  ($($b.tabs) 页)" } else { "− 停止接管 $($b.id)  ($($b.tabs) 页)" }
      $item = New-Object System.Windows.Forms.ToolStripMenuItem($label)
      $item.Checked = $true
      $item.Tag = [string]$b.id
      if ($b.userDataDir) { $item.ToolTipText = [string]$b.userDataDir }
      $item.Add_Click({ param($sender) Request-CdpDetach ([string]$sender.Tag) })
      $cdpMenu.DropDownItems.Add($item) | Out-Null
    } else {
      $kind = if ($b.managed) { '受管' } else { '默认' }
      $state = if ($b.connected) { '默认·不可断开' } else { '重连中' }
      $item = New-Object System.Windows.Forms.ToolStripMenuItem("✓ $($b.id)  $kind  $($b.tabs) 页  [$state]")
      $item.Checked = $true
      $item.Enabled = $false
      if ($b.userDataDir) { $item.ToolTipText = [string]$b.userDataDir }
      $cdpMenu.DropDownItems.Add($item) | Out-Null
    }
  }
}

function Request-CdpAttach([string]$target) {
  if ($pending.ContainsKey('Attach') -or $pending.ContainsKey('Detach')) { return }
  $script:cdpVersion++
  $cdpMenu.Enabled = $false
  Request-TrayWork 'Attach' $target
}

function Request-CdpDetach([string]$target) {
  if ($pending.ContainsKey('Attach') -or $pending.ContainsKey('Detach')) { return }
  $script:cdpVersion++
  $cdpMenu.Enabled = $false
  Request-TrayWork 'Detach' $target
}

function Complete-TrayWork($job, $result) {
  switch ($job.Operation) {
    'Health' { Set-TrayHealth $result }
    'Start' {
      $script:nextStartAt = (Get-TrayNow).AddSeconds((Get-StartDelaySeconds $script:startAttempts))
      if ($result.success) {
        $script:lastStartError = ''
        Write-TrayLog info "第 $($script:startAttempts) 次启动命令已完成，等待后台稳定运行 $($script:stableSeconds) 秒"
      } else {
        $script:lastStartError = [string]$result.error
        Write-TrayLog error "第 $($script:startAttempts) 次启动失败：$($result.error)"
        Set-StatusText "启动失败：$($result.error)"
      }
      Update-RecoveryItems
    }
    'Reconnect' {
      if ($result.success) {
        $d = $result.data
        Write-TrayLog info "重新连接完成：$($d.reconnected)/$($d.total) 个浏览器，健康状态 $($d.health.state)"
        Show-Balloon 'ma-browser 已重新连接' "已重新连接 $($d.reconnected)/$($d.total) 个浏览器，浏览器没有重启。"
      } else {
        Write-TrayLog error "重新连接失败：$($result.error)"
        Show-Balloon 'ma-browser 重新连接失败' $result.error
      }
      Update-RecoveryItems
      Request-TrayWork 'Health'
    }
    'ModeStatus' {
      if ($job.ModeVersion -eq $script:modeVersion) {
        $script:cachedMode = if ($result.success) { $result.data.browserMode }
        $script:cachedBrowsers = if ($result.success -and $result.data.browserModes) { @($result.data.browserModes) } else { @() }
        Update-ModeMenu
      }
    }
    { $_ -in @('Switch', 'ToggleAll') } {
      if ($result.success) {
        $script:cachedMode = $result.data.browserMode
        $script:cachedBrowsers = if ($result.data.browserModes) { @($result.data.browserModes) } else { @() }
      }
      Update-ModeMenu
      $applied = if ($job.Operation -eq 'ToggleAll') { $result.appliedAction } else { $job.Target }
      if (-not $result.success) {
        $title = if ($applied -eq 'headed') { '无法显示 ma-browser 窗口' } else { 'ma-browser 模式切换失败' }
        Show-Balloon $title $result.error
      } elseif ($applied -eq 'headed' -and -not $script:cachedMode.windowFocused) {
        Show-Balloon 'ma-browser 窗口置前' '后台未确认窗口已置前，请稍后再点一次。'
      }
      Request-TrayWork 'Health'
    }
    'Discover' {
      if ($job.CdpVersion -eq $script:cdpVersion) { Set-CdpMenu $result }
      elseif ($cdpMenu.DropDown.Visible -and -not $pending.ContainsKey('Attach') -and -not $pending.ContainsKey('Detach')) { Request-TrayWork 'Discover' }
    }
    'Attach' {
      $cdpMenu.Enabled = $true
      Reset-CdpMenu
      $cdpMenu.DropDownItems.Add('正在扫描…').Enabled = $false
      if (-not $result.success) { Show-Balloon 'ma-browser 接管失败' $result.error } else {
        $failed = @($result.data.failed | Where-Object { $_ } | ForEach-Object { "$($_.id): $($_.error)" })
        if ($failed.Count) { Show-Balloon 'ma-browser 部分接管失败' ($failed -join "`n") }
        elseif ($result.data.attached) { Show-Balloon 'ma-browser 已接管' ("浏览器 " + ($result.data.attached -join ', ')) }
        else { Show-Balloon 'ma-browser' '浏览器已在接管中' }
      }
      Request-TrayWork 'Health'
      Request-TrayWork 'ModeStatus'
    }
    'Detach' {
      $cdpMenu.Enabled = $true
      Reset-CdpMenu
      $cdpMenu.DropDownItems.Add('正在扫描…').Enabled = $false
      if (-not $result.success) { Show-Balloon 'ma-browser 停止接管失败' $result.error }
      else { Show-Balloon 'ma-browser 已停止接管' ("浏览器 $($result.data.detached) 已恢复并断开") }
      Request-TrayWork 'Health'
      Request-TrayWork 'ModeStatus'
    }
    'RestoreExternal' {
      [System.Windows.Forms.Application]::ExitThread()
    }
  }
}

# Sign-in autostart is one scheduled task (start at sign-in, check every 5 minutes); see windows-autostart.ps1.
function Test-TrayAutostart {
  try { return [bool](& $script:autostartScript -Action Status -TaskName $script:instance) } catch { return $false }
}

function Set-TrayAutostart([bool]$enable) {
  $action = if ($enable) { 'Enable' } else { 'Disable' }
  & $script:autostartScript -Action $action -TaskName $script:instance -RunValueName $script:instance | Out-Null
}

function Toggle-TrayAutostart {
  $target = -not (Test-TrayAutostart)
  try {
    Set-TrayAutostart $target
    $autostartItem.Checked = Test-TrayAutostart
    if ($autostartItem.Checked) {
      Show-Balloon 'ma-browser 开机自启已开启' 'Windows 登录后自动启动托盘，之后每 5 分钟检查一次，托盘不在就拉起。'
    } else {
      Show-Balloon 'ma-browser 开机自启已关闭' '下次登录将不会自动启动托盘。'
    }
  } catch {
    Show-Balloon '无法更新开机自启设置' $_.Exception.Message
  }
}

function Ensure-RestoreHotkey {
  if (-not $script:hotkeyWindow) { return $false }
  if ($script:hotkeyWindow.IsRegistered) { return $true }
  return [bool]$script:hotkeyWindow.Register($script:hotkeyModifiers, $script:hotkeyKey)
}

function Enter-HiddenMode {
  if (-not (Ensure-RestoreHotkey)) {
    Show-Balloon '无法进入隐藏模式' '全局快捷键 Ctrl+Alt+Shift+M 已被其他程序占用，为避免无法恢复，已取消隐藏托盘图标。'
    return
  }
  $script:trayHidden = $true
  $tray.Visible = $false
  if ($restorePollTimer) { $restorePollTimer.Start() }
}

function Restore-TrayIcon {
  $wasHidden = $script:trayHidden
  $script:trayHidden = $false
  if ($restorePollTimer) { $restorePollTimer.Stop() }
  if (-not $tray.Visible) { $tray.Visible = $true }
  if ($wasHidden) {
    Show-Balloon 'ma-browser 已恢复常驻' '托盘图标已恢复显示（右键可再次进入隐藏模式）。'
  }
}

# MA_BROWSER_TRAY_INSTANCE names the mutex, signals and autostart task, so an isolated
# test tray (own BB_BROWSER_HOME and BB_DAEMON_PORT) can run beside the real one.
$script:instance = if ($env:MA_BROWSER_TRAY_INSTANCE) { $env:MA_BROWSER_TRAY_INSTANCE } else { 'ma-browser-tray' }
$root = Split-Path -Parent $PSScriptRoot
$browserHome = if ($env:BB_BROWSER_HOME) { $env:BB_BROWSER_HOME } else { Join-Path $env:USERPROFILE '.bb-browser' }
$browserDir = Join-Path $browserHome 'browser'
# Files, not Local\ events: ssh runs outside the desktop session the tray lives in.
# tray-stopped: written by -Command stop; the tray exits when it appears, ensure starts nothing while it exists.
$stopFile = Join-Path $browserDir 'tray-stopped'
$trayPidFile = Join-Path $browserDir 'tray.pid'
if ($Command -eq 'stop') {
  New-Item -ItemType Directory -Force -Path $browserDir | Out-Null
  # A process is ended only when it is the tray that wrote tray.pid: its name, program file and start
  # time (written by the tray as "pid<TAB>path<TAB>start as FILETIME") must all match. Windows gives
  # an ended process's pid to the next one, so a pid alone may name another program's process.
  # The process handle is taken first and kept: the checks, the wait and the end all go to it.
  # The identity is read before tray-stopped is written: a tray that has begun to exit no longer
  # reports its program file, and would look like another process.
  function Get-TrayIdentity($p) { try { "$($p.ProcessName)`t$($p.Path)`t$($p.StartTime.ToFileTimeUtc())" } catch { "$($p.ProcessName)`t?`t?" } }
  $mismatch = $false
  $trays = @()
  # @() around the whole if: PowerShell unrolls its output, and one field would become a string.
  $fields = @(if (Test-Path -LiteralPath $trayPidFile) { ([IO.File]::ReadAllText($trayPidFile)).Trim() -split "`t" })
  $trayPid = 0
  if ($fields.Count -ge 1) { [int]::TryParse($fields[0], [ref]$trayPid) | Out-Null }
  $p = if ($trayPid) { Get-Process -Id $trayPid -ErrorAction SilentlyContinue }
  if ($p) {
    $null = $p.Handle
    $expected = if ($fields.Count -ge 3) { "powershell`t$($fields[1])`t$($fields[2])" } else { $null }
    $actual = Get-TrayIdentity $p
    if ($expected -and $actual -eq $expected) { $trays += ,@{ Process = $p; Proven = $true } }
    elseif (-not $expected -and $p.ProcessName -eq 'powershell') {
      # tray.pid from a version that wrote only the pid: wait for the tray to exit, never end it.
      $trays += ,@{ Process = $p; Proven = $false }
    } else {
      Write-Output "tray.pid names pid $trayPid, but that process is not the tray that wrote it (now: $($actual -replace "`t", ', '); tray.pid: $($fields -join ', ')); not ended"
      $mismatch = $true
    }
  } elseif ($script:instance -eq 'ma-browser-tray') {
    # A tray from before tray.pid existed: find it by this script on its command line.
    foreach ($w in @(([wmisearcher]"SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name='powershell.exe'").Get() |
        Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.IndexOf($PSCommandPath, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -notmatch '-Command\s+(stop|start|restart|reconnect)' })) {
      $q = Get-Process -Id $w.ProcessId -ErrorAction SilentlyContinue
      if (-not $q) { continue }
      $null = $q.Handle
      # Found by its command line with the handle held: the same process until it is closed.
      if ($q.ProcessName -eq 'powershell') { $trays += ,@{ Process = $q; Proven = $true } }
    }
  }
  [IO.File]::WriteAllText($stopFile, [DateTime]::UtcNow.ToString('o'))
  foreach ($t in $trays) {
    $q = $t.Process
    if ($q.WaitForExit(15000)) { Write-Output "tray $($q.Id) exited" }
    elseif ($t.Proven) { $q.Kill(); [void]$q.WaitForExit(5000); Write-Output "tray $($q.Id) did not exit in 15 s; ended it" }
    else {
      Write-Output "tray $($q.Id) did not exit in 15 s; tray.pid holds only its pid, which cannot show it is the tray; not ended"
      $mismatch = $true
    }
  }
  if ($trays.Count -eq 0) { Write-Output 'no tray was running' }
  # Windows PowerShell 5.1 turns a native command's stderr into errors, which 'Stop' would throw.
  $ErrorActionPreference = 'Continue'
  & (Get-Command node.exe).Source (Join-Path $root 'dist\cli.js') daemon shutdown 2>&1 | ForEach-Object { "daemon: $_" }
  $shutdownExit = $LASTEXITCODE
  if ($shutdownExit -ne 0) {
    # The tray is already stopped and ensure paused; only the daemon is left as it was.
    Write-Output "daemon shutdown failed (exit $shutdownExit): the daemon still runs. Already done: the tray is stopped and ensure starts nothing until: windows-tray.ps1 -Command start"
    exit 1
  }
  Write-Output "stopped; ensure starts nothing until: windows-tray.ps1 -Command start"
  if ($mismatch) { exit 1 }
  return
}
if ($Command -eq 'start') {
  Remove-Item -LiteralPath $stopFile -Force -ErrorAction SilentlyContinue
  # The tray belongs in the signed-in desktop session, which ssh is not: run the autostart task there.
  cmd /c "schtasks /Query /TN `"$($script:instance)`" >nul 2>&1"
  if ($LASTEXITCODE -eq 0) {
    cmd /c "schtasks /Run /TN `"$($script:instance)`" >nul 2>&1"
    Write-Output "started the scheduled task $($script:instance)"
    return
  }
  # No autostart task: start the tray as a plain launch of its own, and return as the task does.
  # Start-Process without redirection creates it through the shell, which hands it none of this
  # process's handles: a tray run here would pass the caller's pipe (deploy-windows.ps1 reads this
  # command's output to its end) on to its daemon and the browser, which outlive it.
  $tray = Start-Process -FilePath powershell.exe -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$PSCommandPath`"") -WindowStyle Hidden -PassThru
  Write-Output "started the tray (pid $($tray.Id))"
  return
}
if ($Command -eq 'ensure' -and (Test-Path -LiteralPath $stopFile)) { return }
$mutex = New-Object System.Threading.Mutex($false, "Local\$($script:instance)")
$script:abandonedMutex = $false
try { $acquired = $mutex.WaitOne(0) }
catch [System.Threading.AbandonedMutexException] {
  # The previous tray was killed while holding it; the wait still grants ownership.
  $acquired = $true
  $script:abandonedMutex = $true
}
if (-not $acquired) {
  # Another tray runs. Plain launch: show its icon again. -Command: forward to it. ensure: nothing.
  if ($Command -ne 'ensure') {
    $signalName = if ($Command) { "Local\$($script:instance)-$Command" } else { "Local\$($script:instance)-restore" }
    try {
      $signal = [System.Threading.EventWaitHandle]::OpenExisting($signalName)
      $signal.Set() | Out-Null
      $signal.Dispose()
    } catch { }
  }
  $mutex.Dispose()
  return
}
# Local\ is per session; this Global\ marker lets `ma-browser mode` over ssh see the tray too.
try { $globalMarker = New-Object System.Threading.Mutex($false, "Global\$($script:instance)") } catch { $globalMarker = $null }
try {
  Initialize-TrayInterop
  $modeFile = Join-Path $browserDir 'mode.json'
  $logDir = Join-Path $browserHome 'logs'
  New-Item -ItemType Directory -Force -Path $browserDir | Out-Null
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  $script:logDir = $logDir
  $script:logMaxBytes = if ($env:MA_BROWSER_TRAY_LOG_MAX_BYTES) { [int64]$env:MA_BROWSER_TRAY_LOG_MAX_BYTES } else { 1MB }
  $script:logKeep = 3
  # -Command stop ends only the process these three name (pid, program file, start time).
  $me = [Diagnostics.Process]::GetCurrentProcess()
  [IO.File]::WriteAllText($trayPidFile, "$PID`t$($me.Path)`t$($me.StartTime.ToFileTimeUtc())")
  Write-TrayLog info "托盘启动（实例 $($script:instance)，命令 '$Command'，脚本 $PSCommandPath）"
  if ($script:abandonedMutex) { Write-TrayLog warn '上一个托盘没有正常退出（互斥锁被遗弃），本托盘已接管' }

  # Migrate legacy user env preference once into mode.json; default to headless under the tray.
  if (-not (Test-Path -LiteralPath $modeFile)) {
    $legacy = [Environment]::GetEnvironmentVariable('MA_BROWSER_HEADLESS', 'User')
    $initialMode = if ($legacy -eq '0') { 'headed' } else { 'headless' }
    $payload = @{ mode = $initialMode; updatedAt = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($modeFile, $payload, (New-Object System.Text.UTF8Encoding $false))
  }
  Remove-Item Env:\MA_BROWSER_HEADLESS -ErrorAction SilentlyContinue
  $env:MA_BROWSER_DEFAULT_MODE = 'headless'
  $env:MA_BROWSER_RESTORE_SESSION = '1'
  $env:MA_BROWSER_TRAY_MANAGED = '1'

  $paths = @{ Node = (Get-Command node.exe).Source; Cli = (Join-Path $root 'dist\cli.js'); DaemonFile = (Join-Path $browserHome 'daemon.json'); LogDir = $logDir }
  $workerPath = Join-Path $PSScriptRoot 'windows-tray-worker.ps1'
  $pool = [RunspaceFactory]::CreateRunspacePool(1, 4)
  $pool.Open()
  $pending = @{}
  $script:closing = $false
  $script:exiting = $false
  $script:startBackoffSeconds = @(15, 30, 60, 120)
  $script:maxStartAttempts = 5
  $script:stableSeconds = 60
  $script:startAttempts = 0
  $script:nextStartAt = [DateTime]::MinValue
  $script:healthySince = $null
  $script:lastStartError = ''
  $script:stopped = $false
  $script:stopReason = ''
  $script:degraded = $false
  $script:healthFailures = $script:modeVersion = $script:cdpVersion = 0
  $script:cachedMode = $null
  $script:cachedBrowsers = @()
  $script:dynamicBrowserItems = New-Object System.Collections.Generic.List[System.Windows.Forms.ToolStripItem]
  $script:trayHidden = $false
  $script:autostartScript = Join-Path $PSScriptRoot 'windows-autostart.ps1'
  $script:hotkeyModifiers = [MaTrayHotkeyWindow]::MOD_CONTROL -bor [MaTrayHotkeyWindow]::MOD_ALT -bor [MaTrayHotkeyWindow]::MOD_SHIFT -bor [MaTrayHotkeyWindow]::MOD_NOREPEAT
  $script:hotkeyKey = [MaTrayHotkeyWindow]::VK_M

  $menu = New-Object System.Windows.Forms.ContextMenuStrip
  $statusItem = $menu.Items.Add('正在启动')
  $statusItem.Enabled = $false
  $reconnectItem = $menu.Items.Add('重新连接（不重启浏览器）')
  $reconnectItem.Visible = $false
  $reconnectItem.Add_Click({ Invoke-TrayReconnect })
  $restartItem = $menu.Items.Add('重启后台')
  $restartItem.Visible = $false
  $restartItem.Add_Click({ Invoke-TrayRestart })
  $menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

  $showAllItem = $menu.Items.Add('显示全部浏览器')
  $showAllItem.Visible = $false
  $showAllItem.Add_Click({ Switch-BrowserMode 'headed' 'all' })
  $hideAllItem = $menu.Items.Add('隐藏全部浏览器')
  $hideAllItem.Visible = $false
  $hideAllItem.Add_Click({ Switch-BrowserMode 'headless' 'all' })
  $sepBulk = New-Object System.Windows.Forms.ToolStripSeparator
  $sepBulk.Visible = $false
  $menu.Items.Add($sepBulk) | Out-Null

  $sepMgmt = New-Object System.Windows.Forms.ToolStripSeparator
  $menu.Items.Add($sepMgmt) | Out-Null
  $menu.Add_Opening({ if (-not $pending.ContainsKey('Switch') -and -not $pending.ContainsKey('ToggleAll')) { Request-TrayWork 'ModeStatus' } })

  $cdpMenu = New-Object System.Windows.Forms.ToolStripMenuItem('管理与接管 Chrome')
  $cdpMenu.DropDownItems.Add('正在扫描…').Enabled = $false
  $cdpMenu.Add_DropDownOpening({ Request-TrayWork 'Discover' })
  $menu.Items.Add($cdpMenu) | Out-Null
  $autostartItem = $menu.Items.Add('开机自启')
  $autostartItem.Checked = Test-TrayAutostart
  $autostartItem.Add_Click({ Toggle-TrayAutostart })
  $hideTrayItem = $menu.Items.Add('隐藏托盘图标（Ctrl+Alt+Shift+M 恢复）')
  $hideTrayItem.Add_Click({ Enter-HiddenMode })
  $logItem = $menu.Items.Add('打开日志目录')
  $logItem.Add_Click({ Start-Process explorer.exe -ArgumentList "`"$logDir`"" })
  $exitItem = $menu.Items.Add('退出托盘（后台继续运行）')
  $exitItem.Add_Click({
    if ($script:exiting) { [System.Windows.Forms.Application]::ExitThread(); return }
    $script:exiting = $true
    $exitItem.Enabled = $false
    $exitItem.Text = '正在恢复外部窗口并退出…'
    if (Test-Path -LiteralPath $paths.DaemonFile) { Request-TrayWork 'RestoreExternal' }
    else { [System.Windows.Forms.Application]::ExitThread() }
  })

  $tray = New-Object System.Windows.Forms.NotifyIcon
  $icon = New-TrayIcon
  $tray.Icon = $icon
  $tray.ContextMenuStrip = $menu
  $tray.Text = 'ma-browser'
  $tray.Add_MouseClick({
    param($sender, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Toggle-AllBrowsers }
  })
  $restoreEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, "Local\$($script:instance)-restore")
  $restartEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, "Local\$($script:instance)-restart")
  $reconnectEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, "Local\$($script:instance)-reconnect")
  $commandTimer = New-Object System.Windows.Forms.Timer
  $commandTimer.Interval = 500
  $commandTimer.Add_Tick({
    if (Test-Path -LiteralPath $stopFile) {
      $commandTimer.Stop()
      Write-TrayLog info '收到 -Command stop：托盘退出，daemon 由 stop 关闭；-Command start 之前 ensure 不会再启动托盘'
      [System.Windows.Forms.Application]::ExitThread()
      return
    }
    if ($restartEvent.WaitOne(0)) { Invoke-TrayRestart }
    if ($reconnectEvent.WaitOne(0)) { Invoke-TrayReconnect }
  })
  $restorePollTimer = New-Object System.Windows.Forms.Timer
  $restorePollTimer.Interval = 300
  $restorePollTimer.Add_Tick({
    if ($restoreEvent.WaitOne(0)) { Restore-TrayIcon }
  })
  $script:hotkeyWindow = New-Object MaTrayHotkeyWindow
  $script:hotkeyWindow.Add_HotkeyPressed({ Restore-TrayIcon })
  Ensure-RestoreHotkey | Out-Null
  $completionTimer = New-Object System.Windows.Forms.Timer
  $completionTimer.Interval = 120
  $completionTimer.Add_Tick({ Receive-TrayWork })
  $timer = New-Object System.Windows.Forms.Timer
  $timer.Interval = 5000
  $timer.Add_Tick({ Request-TrayWork 'Health' })
  $tray.Visible = $true
  Request-TrayWork 'Health'
  $timer.Start()
  $commandTimer.Start()
  [System.Windows.Forms.Application]::Run()
} finally {
  $script:closing = $true
  Write-TrayLog info '托盘退出'
  if ($commandTimer) { $commandTimer.Dispose() }
  if ($restartEvent) { $restartEvent.Dispose() }
  if ($reconnectEvent) { $reconnectEvent.Dispose() }
  if ($timer) { $timer.Dispose() }
  if ($completionTimer) { $completionTimer.Dispose() }
  if ($restorePollTimer) { $restorePollTimer.Stop(); $restorePollTimer.Dispose() }
  if ($script:hotkeyWindow) { $script:hotkeyWindow.Dispose() }
  if ($restoreEvent) { $restoreEvent.Dispose() }
  if ($tray) { $tray.Visible = $false; $tray.Dispose() }
  if ($icon) { $icon.Dispose() }
  if ($menu) { Reset-BrowserItems; $menu.Dispose() }
  foreach ($job in $pending.Values) { [MaTrayResources]::StopWorker($job.Pipeline) }
  if ($pool) { [MaTrayResources]::ClosePool($pool) }
  if ($globalMarker) { $globalMarker.Dispose() }
  try { if ((Test-Path -LiteralPath $trayPidFile) -and (([IO.File]::ReadAllText($trayPidFile)).Trim() -split "`t")[0] -eq "$PID") { Remove-Item -LiteralPath $trayPidFile -Force } } catch { }
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
