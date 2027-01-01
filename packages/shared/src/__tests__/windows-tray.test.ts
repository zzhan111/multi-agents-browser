import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const trayPath = fileURLToPath(new URL("../../../../scripts/windows-tray.ps1", import.meta.url));
const workerPath = fileURLToPath(new URL("../../../../scripts/windows-tray-worker.ps1", import.meta.url));
const modePath = fileURLToPath(new URL("../../../../scripts/windows-mode.ps1", import.meta.url));
const checkPath = fileURLToPath(new URL("../../../../scripts/check-windows-tray.ps1", import.meta.url));
const autostartPath = fileURLToPath(new URL("../../../../scripts/windows-autostart.ps1", import.meta.url));
const e2ePath = fileURLToPath(new URL("../../../../scripts/windows-tray-e2e.ps1", import.meta.url));
const cleanupPath = fileURLToPath(new URL("../../../../scripts/windows-deploy-cleanup.ps1", import.meta.url));
const psLauncherPath = fileURLToPath(new URL("../../../../bin/ma-browser.ps1", import.meta.url));
const packagePath = fileURLToPath(new URL("../../../../package.json", import.meta.url));
const tray = readFileSync(trayPath, "utf8").replace(/^\uFEFF/, "");
const worker = readFileSync(workerPath, "utf8").replace(/^\uFEFF/, "");
const autostart = readFileSync(autostartPath, "utf8").replace(/^\uFEFF/, "");
const windows = process.platform === "win32";
// Tray logic without WinForms (restart backoff, degraded state, log rollover) also runs on
// PowerShell 7 (pwsh), which GitHub's Linux runners have; the WinForms tests stay Windows-only.
const shell = windows ? "powershell.exe" : ["pwsh", "/usr/bin/pwsh", "/usr/local/bin/pwsh"].find((p) => {
  try { execFileSync(p, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore", timeout: 20000 }); return true; } catch { return false; }
});
const psLiteral = (s: string) => `'${s.replace(/'/g, "''")}'`;

function cleanPs5Env(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (k.toLowerCase() !== "psmodulepath") env[k] = v;
  }
  if (windows) {
    const sysRoot = base.SystemRoot ?? base.SYSTEMROOT ?? "C:\\Windows";
    env.PSModulePath = `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\Modules`;
  }
  return env;
}

function powershell(source: string, timeout = 45000): void {
  const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'\n${source}`, "utf16le").toString("base64");
  execFileSync(shell ?? "powershell.exe", [
    "-NoProfile", "-NonInteractive",
    // A fresh Windows user has the Restricted policy, which refuses to dot-source the tray script.
    ...(windows ? ["-InputFormat", "None", "-ExecutionPolicy", "Bypass"] : []),
    "-EncodedCommand", encoded,
  ], {
    env: cleanPs5Env(),
    timeout,
    windowsHide: true,
    stdio: "pipe",
  });
}

const loadFunctions = `
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${psLiteral(trayPath)}, [ref]$null, [ref]$parseErrors)
if ($parseErrors) { throw ($parseErrors | Out-String) }
foreach ($fn in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
  . ([scriptblock]::Create($fn.Extent.Text))
}
`;

test("tray scripts keep UTF-8 BOM and LF and ship their worker", () => {
  for (const path of [trayPath, workerPath, modePath, checkPath, autostartPath, e2ePath, cleanupPath, psLauncherPath]) {
    const raw = readFileSync(path);
    assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], path);
    assert.equal(raw.includes(0x0d), false, path);
  }
  const files = JSON.parse(readFileSync(packagePath, "utf8")).files;
  assert.ok(files.includes("scripts/windows-tray-worker.ps1"));
  assert.ok(files.includes("scripts/windows-autostart.ps1"), "the tray menu runs it");
  assert.ok(files.includes("bin/ma-browser.cmd"), "the Windows PATH entry");
  assert.ok(files.includes("bin/ma-browser.ps1"), "the PowerShell PATH entry");
  assert.ok(files.includes("bin/ma-browser"), "the same for Git Bash");
  // The tray shows "启动失败：<worker error>", so the worker must not say 启动失败 itself.
  assert.doesNotMatch(worker, /throw "启动失败/);
  assert.match(tray, /Set-StatusText "启动失败：\$\(\$result\.error\)"/);
});

test("bin/ma-browser, the launcher for Git Bash, stays an executable sh script with LF line ends", () => {
  const repo = dirname(packagePath);
  assert.match(readFileSync(join(repo, "bin/ma-browser"), "utf8"), /^#!\/bin\/sh\n[^\r]*$/);
  assert.match(readFileSync(join(repo, ".gitattributes"), "utf8"), /^bin\/ma-browser text eol=lf$/m);
  if (!windows) assert.equal(statSync(join(repo, "bin/ma-browser")).mode & 0o111, 0o111, "executable");
});

test("bin/ma-browser runs the CLI next to it, follows symlinks (including spaces), and passes arguments as they are (#66)", { skip: windows }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ma launcher "));
  try {
    for (const d of ["bin", "dist", "elsewhere", "tools", "link dir 1", "link dir 2"]) mkdirSync(join(dir, d));
    cpSync(join(dirname(packagePath), "bin/ma-browser"), join(dir, "bin/ma-browser"));
    writeFileSync(join(dir, "dist/cli.js"), "console.log(JSON.stringify(process.argv.slice(1))); process.exitCode = 3;");
    writeFileSync(join(dir, "package.json"), "{}");
    const args = ["fetch", "/api/me.json", "--body", '{"q":"a&b|c>d e<f"}', "", "@5"];
    const run = (path: string, cmd = "ma-browser") => {
      try {
        execFileSync(cmd, args, { cwd: join(dir, "elsewhere"), env: { ...process.env, PATH: path }, stdio: "pipe" });
      } catch (e) {
        const { status, stdout } = e as { status: number; stdout: Buffer };
        return { status, argv: JSON.parse(String(stdout)) as string[] };
      }
      return assert.fail("the exit code of the CLI is lost");
    };
    const found = [join(dir, "bin"), dirname(process.execPath), process.env.PATH].join(delimiter);
    assert.deepEqual(run(found), { status: 3, argv: [join(dir, "dist/cli.js"), ...args] });
    // Single-level absolute symlink in a directory with spaces.
    const link1 = join(dir, "link dir 1", "ma-browser");
    symlinkSync(join(dir, "bin/ma-browser"), link1);
    assert.deepEqual(run(found, link1), { status: 3, argv: [join(dir, "dist/cli.js"), ...args] });
    assert.deepEqual(run([join(dir, "link dir 1"), dirname(process.execPath), process.env.PATH].join(delimiter)), { status: 3, argv: [join(dir, "dist/cli.js"), ...args] });
    // Multi-level relative symlink chain across directories with spaces.
    const link2 = join(dir, "link dir 2", "ma-browser-chain");
    symlinkSync(relative(join(dir, "link dir 2"), link1), link2);
    assert.deepEqual(run(found, link2), { status: 3, argv: [join(dir, "dist/cli.js"), ...args] });
    // Git Bash has cygpath; this one maps to another copy, so that the answer shows that it was asked.
    cpSync(join(dir, "dist"), join(dir, "windows/dist"), { recursive: true });
    writeFileSync(join(dir, "tools/cygpath"), `#!/bin/sh\n[ "$1" = -m ] && echo "$2/windows"\n`, { mode: 0o755 });
    assert.deepEqual(run([join(dir, "tools"), found].join(delimiter)), { status: 3, argv: [join(dir, "windows/dist/cli.js"), ...args] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bin/ma-browser.ps1 preserves special JSON characters and piped stdin (#63)", { skip: !shell }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ma ps launcher "));
  try {
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "dist"));
    cpSync(psLauncherPath, join(dir, "bin/ma-browser.ps1"));
    writeFileSync(
      join(dir, "dist/cli.js"),
      `const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  console.log(JSON.stringify({ argv: process.argv.slice(2), stdin: Buffer.concat(chunks).toString('utf8') }));
  process.exitCode = 4;
});`,
    );
    const outFile = join(dir, "out.json");
    const psBin = join(dir, "bin/ma-browser.ps1");
    powershell(`
$payload = '{"q":"a&b|c>d e<f"}'
$r1 = & ${psLiteral(psBin)} fetch /echo --body $payload
if ($LASTEXITCODE -ne 4) { throw "expected exit 4, got $LASTEXITCODE" }
$p1 = $r1 | ConvertFrom-Json
if ($p1.argv[0] -ne 'fetch' -or $p1.argv[3] -ne $payload) { throw "arg mismatch: $r1" }
$r2 = $payload | & ${psLiteral(psBin)} fetch /echo --body-file -
if ($LASTEXITCODE -ne 4) { throw "expected stdin exit 4, got $LASTEXITCODE" }
$p2 = $r2 | ConvertFrom-Json
if ($p2.stdin.Trim() -ne $payload) { throw "stdin mismatch: $r2" }
Set-Content -Path ${psLiteral(outFile)} -Value 'ok' -Encoding UTF8
`, 120_000); // Three cold PowerShell and node starts: on a GitHub Windows runner this once took over 45 s (usually ~14 s).
    assert.equal(readFileSync(outFile, "utf8").replace(/^\uFEFF/, "").trim(), "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no PowerShell script uses typographic quotes, which PowerShell reads as string delimiters", () => {
  // Windows PowerShell 5.1 ends a "..." string at “ or ” (and a '...' string at ‘ or ’), so
  // Chinese text like 点“重启后台” silently breaks the script. Use 「」 instead.
  const dir = dirname(trayPath);
  const scripts = [...readdirSync(dir).filter((n) => n.endsWith(".ps1")).map((n) => join(dir, n)), psLauncherPath];
  assert.ok(scripts.length >= 8);
  for (const path of scripts) {
    readFileSync(path, "utf8").split("\n").forEach((line, i) => {
      assert.doesNotMatch(line, /[\u2018\u2019\u201A\u201B\u201C\u201D\u201E]/, `${path}:${i + 1}`);
    });
  }
});

test("tray delegates multi-browser focus/toggle, coalesces work, restores external windows, and polls authenticated summary", () => {
  assert.match(tray, /MouseButtons\]::Left\) \{ Toggle-AllBrowsers \}/);
  assert.match(tray, /function Toggle-AllBrowsers \{[\s\S]*?Request-TrayWork 'ToggleAll'/);
  assert.match(tray, /function Switch-BrowserMode\(\[string\]\$target, \[string\]\$browser = ''\)/);
  assert.match(tray, /Request-TrayWork 'RestoreExternal'/);
  assert.match(tray, /Request-TrayWork 'Detach'/);
  assert.match(tray, /\$pending\.ContainsKey\(\$operation\)/);
  assert.match(tray, /Add_Opening\(\{[^\n]*Request-TrayWork 'ModeStatus'/);
  assert.match(tray, /Add_Tick\(\{ Request-TrayWork 'Health' \}\)/);
  assert.match(worker, /Method Get -Uri "\$url\/api\/tray-status" -Headers \$headers/);
  assert.match(worker, /Authorization = "Bearer \$\(\$info\.token\)"/);
  assert.match(worker, /\$command\.focus = \$true/);
  assert.match(worker, /\$cmd\.browser = \$targetBrowser/);
  assert.match(worker, /\$Operation -eq 'RestoreExternal'/);
  // `-Command stop` (batch 6) ends the tray's own process and asks the CLI to stop the daemon;
  // nothing else in the tray looks at processes, and nothing at all touches a browser.
  const stop = /^if \(\$Command -eq 'stop'\) \{\n[\s\S]*?^\}\n/m.exec(tray)?.[0] ?? "";
  assert.match(stop, /\$trayPidFile/);
  assert.doesNotMatch(stop, /browser-pid|Browser\.close|chrome|\/shutdown/i);
  assert.doesNotMatch(tray.replace(stop, "") + worker, /Get-Process|Get-CimInstance|wmisearcher|browser-pid|SetForegroundWindow|\/shutdown|Browser\.close/);
  assert.doesNotMatch(worker, /\$url\/status/);
  assert.match(tray, /DestroyIcon\(\$handle\)/);
  assert.match(tray, /\$icon\.Dispose\(\)/);
});

test("-Command stop ends only the tray that wrote tray.pid, never a same-named process that got its pid", { skip: !windows }, () => {
  const home = mkdtempSync(join(tmpdir(), "ma-traystop-"));
  mkdirSync(join(home, "browser"));
  const out = join(home, "out.json");
  try {
    powershell(`
$env:BB_BROWSER_HOME = ${psLiteral(home)}
$env:MA_BROWSER_TRAY_INSTANCE = 'ma-browser-tray-test-stop-' + $PID
$file = Join-Path $env:BB_BROWSER_HOME 'browser\\tray.pid'
# The decoy: a powershell.exe like the tray, which never exits on its own.
$decoy = Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile', '-Command', 'Start-Sleep -Seconds 120' -WindowStyle Hidden -PassThru
$null = $decoy.Handle
function Stop-Tray { $o = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${psLiteral(trayPath)} -Command stop 2>&1 | Out-String); @{ code = $LASTEXITCODE; out = $o; alive = -not $decoy.HasExited } }
try {
  $start = $decoy.StartTime.ToFileTimeUtc()
  # A tray that has ended, whose pid the decoy now has: same name and program, another start time.
  [IO.File]::WriteAllText($file, "$($decoy.Id)\`t$($decoy.Path)\`t$($start - 10000000)")
  $reused = Stop-Tray
  # tray.pid of an older tray, the pid alone: it waits for the tray to exit and never ends it.
  [IO.File]::WriteAllText($file, "$($decoy.Id)")
  $legacy = Stop-Tray
  # The tray that wrote it (the decoy stands in for a tray that does not exit): ended after 15 s.
  [IO.File]::WriteAllText($file, "$($decoy.Id)\`t$($decoy.Path)\`t$start")
  $proven = Stop-Tray
} finally { if (-not $decoy.HasExited) { $decoy.Kill() } }
@{ reused = $reused; legacy = $legacy; proven = $proven } | ConvertTo-Json -Depth 3 | Set-Content -Encoding UTF8 ${psLiteral(out)}
`, 120000);
    const r = JSON.parse(readFileSync(out, "utf8").replace(/^\uFEFF/, ""));
    assert.equal(r.reused.alive, true, `a same-named process with another start time is left:\n${r.reused.out}`);
    assert.notEqual(r.reused.code, 0, "and stop says so with a failing exit code");
    assert.match(r.reused.out, /not the tray that wrote it.*not ended/);
    assert.equal(r.legacy.alive, true, `a pid alone is never ended:\n${r.legacy.out}`);
    assert.notEqual(r.legacy.code, 0);
    assert.equal(r.proven.alive, false, `the tray that wrote tray.pid is ended:\n${r.proven.out}`);
    assert.equal(r.proven.code, 0, r.proven.out);
    assert.match(r.proven.out, /did not exit in 15 s; ended it/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("worker uses authenticated summary, classifies failures, toggles all controllable browsers, and restores external windows", { skip: !windows }, () => {
  powershell(`
$state = @{ scenario = 'ok'; requests = (New-Object System.Collections.Generic.List[object]) }
$requests = $state.requests
function Get-Content { param([switch]$Raw, $LiteralPath) '{"host":"fixture.invalid","port":12345,"token":"fixture"}' }
function Invoke-RestMethod {
  param($Method, $Uri, $Headers, $TimeoutSec, $Body, $ContentType)
  $requests.Add(@{ method = $Method; uri = $Uri; headers = $Headers; body = $Body }) | Out-Null
  if ($state.scenario -eq 'timeout') { throw 'fixture timeout' }
  if ($state.scenario -eq '404') {
    $e = New-Object System.Exception('fixture old daemon')
    $e | Add-Member -NotePropertyName Response -NotePropertyValue ([pscustomobject]@{ StatusCode = 404 })
    throw $e
  }
  if ($Method -eq 'Get') { return @{ running = $true; cdpConnected = $true; connectedBrowserCount = 3 } }
  $parsed = if ($Body) { $Body | ConvertFrom-Json } else { $null }
  if ($parsed -and $parsed.modeAction -eq 'status') {
    if ($state.scenario -eq 'restore') {
      return @{
        success = $true
        data = @{
          browserModes = @(
            @{ id = '19825'; managed = $true; connected = $true; canStealth = $true; canToggle = $true; mode = 'headless' },
            @{ id = '9222'; managed = $false; connected = $true; canStealth = $true; canToggle = $true; mode = 'headless' }
          )
        }
      }
    }
    return @{
      success = $true
      data = @{
        browserMode = @{ mode = 'headless'; connected = $true }
        browserModes = @(
          @{ id = '19825'; managed = $true; connected = $true; canStealth = $true; canToggle = $true; mode = 'headless' },
          @{ id = '9222'; managed = $false; connected = $true; canStealth = $true; canToggle = $true; mode = 'headed' },
          @{ id = '9333'; managed = $false; connected = $true; canStealth = $false; canToggle = $false; mode = 'headed' }
        )
      }
    }
  }
  return @{ success = $true; data = @{ browserMode = @{ mode = $parsed.modeAction; connected = $true; windowFocused = $false } } }
}
$paths = @{ DaemonFile = 'fixture' }
$r = & ${psLiteral(workerPath)} -Operation Health -Paths $paths
if (-not $r.success -or $r.data.connectedBrowserCount -ne 3) { throw 'health result' }
if ($requests.Count -ne 1 -or $requests[0].uri -ne 'http://fixture.invalid:12345/api/tray-status' -or $requests[0].headers.Authorization -ne 'Bearer fixture') { throw 'health request' }

$r = & ${psLiteral(workerPath)} -Operation Switch -Target headed -Browser 9222 -Paths $paths
$body = $requests[$requests.Count - 1].body | ConvertFrom-Json
if (-not $body.focus -or $body.modeAction -ne 'headed' -or $body.browser -ne '9222' -or $r.data.browserMode.windowFocused) { throw 'focus response' }

$r = & ${psLiteral(workerPath)} -Operation ToggleAll -Paths $paths
$toggleBody = $requests[$requests.Count - 1].body | ConvertFrom-Json
if (-not $r.success -or $r.appliedAction -ne 'headless' -or $toggleBody.modeAction -ne 'headless' -or $toggleBody.browser -ne 'all') { throw 'toggleAll should hide when any controllable browser is visible' }

$state.scenario = 'restore'
$r = & ${psLiteral(workerPath)} -Operation RestoreExternal -Paths $paths
$restoreBody = $requests[$requests.Count - 1].body | ConvertFrom-Json
if (-not $r.success -or $r.restoredCount -ne 1 -or $restoreBody.browser -ne '9222' -or $restoreBody.modeAction -ne 'headed' -or $restoreBody.focus) { throw 'restoreExternal must only unhide external stealth browsers without stealing focus' }

$state.scenario = 'timeout'
$r = & ${psLiteral(workerPath)} -Operation Health -Paths $paths
if ($r.success -or -not $r.retryable) { throw 'timeout classification' }
$state.scenario = '404'
$r = & ${psLiteral(workerPath)} -Operation Health -Paths $paths
if ($r.success -or $r.retryable -or $r.error -notmatch '不支持') { throw 'old daemon classification' }
`);
});

test("delayed substitute jobs keep the UI thread responsive, coalesce, discard stale results, and render multi-browser menu", { skip: !windows }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-tray-fixture-"));
  try {
    const fakeWorker = join(dir, "fake-worker.ps1");
    // With a BOM, as every .ps1 in the repo: Windows PowerShell 5.1 reads a BOM-less file in the ANSI code page.
    writeFileSync(
      fakeWorker,
      `\uFEFFparam($Operation, $Paths, $Target, $Browser)
Start-Sleep -Milliseconds 900
@{
  success = $true
  data = @{
    browserMode = @{ connected = $true; mode = 'headless'; backend = 'stealth' }
    browserModes = @(
      @{ id = '19825'; label = '受管'; tabs = 2; connected = $true; canToggle = $true; mode = 'headless' },
      @{ id = '9222'; label = 'Chrome-7890'; tabs = 1; connected = $true; canToggle = $true; mode = 'headed' },
      @{ id = '9333'; label = 'User Data'; tabs = 3; connected = $true; canToggle = $false; mode = 'headed'; readonlyReason = '共用目录' },
      @{ id = '9444'; label = '离线'; tabs = 0; connected = $false; canToggle = $false; mode = $null; offline = $true; readonlyReason = '离线，10:00:00 重试' }
    )
  }
}
`,
    );
    powershell(`${loadFunctions}
Add-Type -AssemblyName System.Windows.Forms
Initialize-TrayInterop
$pool = [RunspaceFactory]::CreateRunspacePool(1, 4); $pool.Open()
$workerPath = ${psLiteral(fakeWorker)}; $paths = @{}; $pending = @{}
$script:closing = $false; $script:modeVersion = 0; $script:cdpVersion = 0
$script:cachedMode = $null; $script:cachedBrowsers = @()
$script:dynamicBrowserItems = New-Object System.Collections.Generic.List[System.Windows.Forms.ToolStripItem]
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$showAllItem = $menu.Items.Add('显示全部浏览器')
$hideAllItem = $menu.Items.Add('隐藏全部浏览器')
$sepBulk = New-Object System.Windows.Forms.ToolStripSeparator
$menu.Items.Add($sepBulk) | Out-Null
$sepMgmt = New-Object System.Windows.Forms.ToolStripSeparator
$menu.Items.Add($sepMgmt) | Out-Null
$completionTimer = [pscustomobject]@{}
$completionTimer | Add-Member ScriptMethod Start { }
$completionTimer | Add-Member ScriptMethod Stop { }
$clock = [Diagnostics.Stopwatch]::StartNew()
Request-TrayWork 'ModeStatus'
Request-TrayWork 'ModeStatus'
if ($clock.ElapsedMilliseconds -gt 700 -or $pending.Count -ne 1) { throw 'UI blocked or duplicate work started' }
$script:modeVersion++
while (-not $pending.ModeStatus.Async.IsCompleted) { Start-Sleep -Milliseconds 20 }
Receive-TrayWork
if ($script:cachedMode -or $script:cachedBrowsers.Count -ne 0) { throw 'stale mode overwrote current state' }
Request-TrayWork 'ModeStatus'
while (-not $pending.ModeStatus.Async.IsCompleted) { Start-Sleep -Milliseconds 20 }
Receive-TrayWork
if ($script:cachedMode.mode -ne 'headless' -or $script:dynamicBrowserItems.Count -ne 4) { throw 'fresh mode not applied on UI thread' }
if (-not $showAllItem.Available -or -not $showAllItem.Enabled -or -not $hideAllItem.Enabled) { throw 'bulk toggle items not updated' }
if (-not $script:dynamicBrowserItems[0].Enabled -or $script:dynamicBrowserItems[2].Enabled) { throw 'controllable vs readonly browser item state wrong' }
# #65: an offline saved browser is listed, not clickable, with its next retry.
if ($script:dynamicBrowserItems[3].Enabled -or $script:dynamicBrowserItems[3].Text -ne '◌ 9444  （离线，10:00:00 重试）') { throw "offline browser item wrong: $($script:dynamicBrowserItems[3].Text)" }
Request-TrayWork 'ModeStatus'
$watch = [Diagnostics.Stopwatch]::StartNew()
foreach ($job in $pending.Values) { [MaTrayResources]::StopWorker($job.Pipeline) }
[MaTrayResources]::ClosePool($pool)
$menu.Dispose()
if ($watch.ElapsedMilliseconds -gt 700) { throw 'exit blocked by background work' }
`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Shared fixture for the tray's restart policy: fake clock, stubbed work queue, real log.
const healthHarness = (logDir: string) => `${loadFunctions}
$pending = @{}; $script:closing = $false; $script:cachedMode = $null; $script:cachedBrowsers = @()
$script:modeVersion = 0; $script:healthFailures = 0
$script:startBackoffSeconds = @(15, 30, 60, 120); $script:maxStartAttempts = 5; $script:stableSeconds = 60
$script:startAttempts = 0; $script:nextStartAt = [DateTime]::MinValue; $script:healthySince = $null
$script:lastStartError = ''; $script:stopped = $false; $script:stopReason = ''; $script:degraded = $false
$script:logDir = ${psLiteral(logDir)}; $script:logMaxBytes = 1MB; $script:logKeep = 3
$statusItem = [pscustomobject]@{ Text = '' }; $tray = [pscustomobject]@{ Text = '' }
$restartItem = [pscustomobject]@{ Visible = $false; Enabled = $true }
$reconnectItem = [pscustomobject]@{ Visible = $false; Enabled = $true }
$script:t0 = [DateTime]::new(2026, 1, 1, 0, 0, 0, [DateTimeKind]::Utc); $script:now = $script:t0
function Get-TrayNow { $script:now }
function Show-Balloon { }
$script:starts = New-Object System.Collections.Generic.List[int]
$script:work = New-Object System.Collections.Generic.List[string]
function Request-TrayWork([string]$operation) {
  $script:work.Add($operation) | Out-Null
  if ($operation -eq 'Start') { $script:starts.Add([int]($script:now - $script:t0).TotalSeconds) | Out-Null; $pending['Start'] = $script:now }
}
$down = @{ success = $false; retryable = $true; error = 'timeout' }
$up = @{ success = $true; data = @{ running = $true; cdpConnected = $true; connectedBrowserCount = 1; health = @{ state = 'ok'; reasons = @() } } }
# One 5 s health tick; a start the tray asked for fails 10 s later, like 'daemon start' giving up.
function Step($health) {
  $script:now = $script:now.AddSeconds(5)
  if ($pending.ContainsKey('Start') -and ($script:now - $pending['Start']).TotalSeconds -ge 10) {
    $pending.Remove('Start')
    Complete-TrayWork @{ Operation = 'Start' } @{ success = $false; error = '退出码 1，injected crash' }
  }
  Set-TrayHealth $health
}
`;

test("a daemon that crashes on start is restarted with growing gaps, then the tray stops and says why", { skip: !shell }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-tray-backoff-"));
  try {
    powershell(`${healthHarness(dir)}
# A 404 (older daemon answering) and one transient timeout must not start anything.
Set-TrayHealth @{ success = $false; retryable = $false; error = '后台不支持此接口，请更新后台' }
Set-TrayHealth $down
if ($script:starts.Count -ne 0) { throw "started too early: $($script:starts -join ',')" }
for ($i = 0; $i -lt 120; $i++) { Step $down }   # 10 minutes of a crashing daemon
$gaps = @(for ($i = 1; $i -lt $script:starts.Count; $i++) { $script:starts[$i] - $script:starts[$i - 1] })
if ($script:starts.Count -ne 5) { throw "expected 5 starts in 10 min, got $($script:starts -join ',')" }
for ($i = 1; $i -lt $gaps.Count; $i++) { if ($gaps[$i] -le $gaps[$i - 1]) { throw "gaps do not grow: $($gaps -join ',')" } }
if (-not $script:stopped -or $statusItem.Text -notmatch '^已停止：.*5 次.*injected crash') { throw "not stopped with reason: $($statusItem.Text)" }
if (-not $restartItem.Visible) { throw 'restart item hidden while stopped' }
$log = Get-Content -Raw -Encoding UTF8 (Join-Path ${psLiteral(dir)} 'tray.log')
foreach ($n in 1..5) { if ($log -notmatch "自动启动后台：连续第 $n 次") { throw "restart $n not logged" } }
if ($log -notmatch '停止自动重启') { throw 'stop not logged' }

# Menu "重启后台": starts at once, clears the stop.
Invoke-TrayRestart
if ($script:starts.Count -ne 6 -or $script:stopped) { throw 'manual restart did not start' }
$pending.Remove('Start')
# Answering but degraded (or without a browser) for minutes does not clear the count.
$limping = @{ success = $true; data = @{ running = $true; cdpConnected = $true; connectedBrowserCount = 1; health = @{ state = 'stalled'; reasons = @('timeouts') } } }
for ($i = 0; $i -lt 30; $i++) { Step $limping }
for ($i = 0; $i -lt 30; $i++) { Step @{ success = $true; data = @{ running = $true; cdpConnected = $false; connectedBrowserCount = 0 } } }
if ($script:startAttempts -ne 1) { throw "count cleared while not healthy: $($script:startAttempts)" }
# Healthy for a minute: the next crash starts again right away.
for ($i = 0; $i -lt 13; $i++) { Step $up }
if ($script:startAttempts -ne 0 -or $statusItem.Text -ne '浏览器已连接' -or $restartItem.Visible) { throw "not reset after a stable minute: $($script:startAttempts) $($statusItem.Text)" }
Step $down; Step $down
if ($script:starts.Count -ne 7) { throw 'a stable daemon that dies later was not restarted at once' }
`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a daemon whose commands keep timing out shows as degraded with a reconnect item", { skip: !shell }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-tray-degraded-"));
  try {
    powershell(`${healthHarness(dir)}
$stalled = @{ success = $true; data = @{ running = $true; cdpConnected = $true; connectedBrowserCount = 1; health = @{ state = 'stalled'; reasons = @('3 consecutive command timeouts') } } }
Set-TrayHealth $stalled
if ($statusItem.Text -notmatch '^降级：3 consecutive command timeouts' -or -not $reconnectItem.Visible) { throw "degraded not shown: $($statusItem.Text)" }
Invoke-TrayReconnect
if ($script:work[-1] -ne 'Reconnect' -or $script:starts.Count -ne 0) { throw 'reconnect must not restart anything' }
Set-TrayHealth $up
if ($statusItem.Text -ne '浏览器已连接' -or $reconnectItem.Visible) { throw "recovery not shown: $($statusItem.Text)" }
# A daemon without the health field (older build) still reads as connected.
Set-TrayHealth @{ success = $true; data = @{ running = $true; cdpConnected = $true; connectedBrowserCount = 2 } }
if ($statusItem.Text -ne '已连接 2 个浏览器') { throw "old daemon: $($statusItem.Text)" }
`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("tray log rolls over by size, keeps three old files and masks tokens", { skip: !shell }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-tray-log-"));
  try {
    powershell(`${loadFunctions}
$script:logDir = ${psLiteral(dir)}; $script:logMaxBytes = 400; $script:logKeep = 3
for ($i = 0; $i -lt 40; $i++) { Write-TrayLog info "line $i ................................" }
Write-TrayLog warn 'Authorization: Bearer 0123456789abcdef0123456789abcdef token=fedcba9876543210'
Write-TrayLog warn '{"token": "aaaabbbbccccdddd1111"}'
Write-TrayLog warn '{ "host":  "127.0.0.1", "token":  "eeeeffff00002222" }'
Write-TrayLog warn (@{ host = '127.0.0.1'; token = 'gggghhhh33334444' } | ConvertTo-Json)
Write-TrayLog warn (@{ token = 'iiiijjjj55556666' } | ConvertTo-Json -Compress)
$names = @(Get-ChildItem -LiteralPath ${psLiteral(dir)} | ForEach-Object Name | Sort-Object)
if (($names -join ',') -ne 'tray.log,tray.log.1,tray.log.2,tray.log.3') { throw "files: $($names -join ',')" }
foreach ($f in Get-ChildItem -LiteralPath ${psLiteral(dir)}) { if ($f.Length -gt 400 + 200) { throw "$($f.Name) too big: $($f.Length)" } }
$all = (Get-ChildItem -LiteralPath ${psLiteral(dir)} | ForEach-Object { Get-Content -Raw -LiteralPath $_.FullName }) -join ''
if ($all -match '0123456789abcdef0123|fedcba9876543210|aaaabbbb|eeeeffff|gggghhhh|iiiijjjj') { throw "token written to the log: $all" }
if ($all -notmatch 'Bearer <redacted>') { throw 'mask missing' }
if ((Get-Content -Raw ${psLiteral(join(dir, "tray.log"))}) -notmatch 'line 39|redacted') { throw 'newest lines not in tray.log' }
`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("deploy cleanup drops a dead Codex MCP server with its subtables and keeps the rest", { skip: !shell }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-cleanup-"));
  try {
    const before = [
      'model = "o4"',
      "",
      "[mcp_servers.magpie]",
      'url = "http://127.0.0.1:3425/mcp/magpie/hub/codex"',
      "",
      "[mcp_servers.magpie.env]",
      'MAGPIE_TOKEN = "x"',
      "",
      "[mcp_servers.\"other-tool\"]",
      'command = "other"',
      "",
      "[mcp_servers.\"other-tool\".env]",
      'A = "1"',
      "",
      "[profiles.fast]",
      'model = "o4-mini"',
      "",
    ].join("\n");
    const toml = join(dir, "config.toml");
    writeFileSync(toml, before);
    powershell(`
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${psLiteral(cleanupPath)}, [ref]$null, [ref]$null)
$fn = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Remove-DeadMcpTables' }, $false) | Select-Object -First 1
. ([scriptblock]::Create($fn.Extent.Text))
$r = Remove-DeadMcpTables ([IO.File]::ReadAllText(${psLiteral(toml)})) '127\\.0\\.0\\.1:3425'
[IO.File]::WriteAllText(${psLiteral(toml)}, $r.Text)
if (($r.Removed -join '|') -ne '[mcp_servers.magpie]|[mcp_servers.magpie.env]') { throw "removed: $($r.Removed -join '|')" }
`);
    const after = readFileSync(toml, "utf8");
    assert.doesNotMatch(after, /magpie|3425|MAGPIE_TOKEN/);
    for (const kept of ['model = "o4"', '[mcp_servers."other-tool"]', '[mcp_servers."other-tool".env]', 'A = "1"', "[profiles.fast]"]) {
      assert.ok(after.includes(kept), `${kept} lost:\n${after}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Text of a top-level tray function, from its header to its closing brace. */
function fnBody(name: string): string {
  const m = tray.match(new RegExp(`\\nfunction ${name}(?:\\([^)]*\\))? \\{[\\s\\S]*?\\n\\}`));
  assert.ok(m, `function ${name} not found`);
  return m[0];
}

test("hidden tray mode registers global Ctrl+Alt+Shift+M hotkey and single-instance restore signal", () => {
  assert.ok(tray.includes("'隐藏托盘图标（Ctrl+Alt+Shift+M 恢复）'"));
  assert.ok(tray.includes("RegisterHotKey"));
  assert.ok(tray.includes("UnregisterHotKey"));
  assert.ok(tray.includes("WM_HOTKEY = 0x0312"));
  assert.ok(tray.includes('"Local\\$($script:instance)-restore"'));
  assert.ok(tray.includes("catch [System.Threading.AbandonedMutexException]"), "a killed tray must not block the next one");
  // `ma-browser mode` over ssh runs in another session, where Local\ names are invisible.
  assert.ok(tray.includes('"Global\\$($script:instance)"'), "the tray must hold a cross-session marker");
  const stealth = readFileSync(fileURLToPath(new URL("../windows-stealth.ts", import.meta.url)), "utf8");
  assert.match(stealth, /IsTrayRunning\(\$env:MA_BROWSER_TRAY_INSTANCE\)/);
  assert.match(stealth, /"Global\\\\"/);

  const enterFn = fnBody("Enter-HiddenMode");
  assert.ok(enterFn.includes("Ensure-RestoreHotkey"), "must verify hotkey registration before hiding");
  assert.ok(enterFn.includes("$tray.Visible = $false"), "must hide the tray icon");
  assert.ok(enterFn.includes("Show-Balloon '无法进入隐藏模式'"), "must warn and abort if hotkey fails");

  const restoreFn = fnBody("Restore-TrayIcon");
  assert.ok(restoreFn.includes("$tray.Visible = $true"), "must restore the tray icon");
  assert.ok(restoreFn.includes("ma-browser 已恢复常驻"), "must notify when restored from hidden mode");

  assert.match(tray, /finally\s*\{[\s\S]*?\$script:hotkeyWindow\.Dispose\(\)/);
});

test("sign-in autostart is one scheduled task: at sign-in and every 5 minutes, one tray at a time", () => {
  assert.ok(tray.includes("'开机自启'"));
  assert.ok(fnBody("Test-TrayAutostart").includes("$script:autostartScript -Action Status"));
  assert.ok(fnBody("Set-TrayAutostart").includes("$script:autostartScript -Action $action"));
  assert.doesNotMatch(tray, /CurrentVersion\\Run/, "the tray no longer writes the Run key");
  assert.match(autostart, /<LogonTrigger>/);
  assert.match(autostart, /<Interval>PT\$\(\$IntervalMinutes\)M<\/Interval>/);
  assert.match(autostart, /\[int\]\$IntervalMinutes = 5/);
  assert.match(autostart, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(autostart, /-Command ensure/);
  assert.match(autostart, /Remove-ItemProperty -Path \$runKey -Name \$RunValueName/);
  // ensure never un-hides a hidden tray; only a plain launch signals restore.
  assert.match(tray, /if \(\$Command -ne 'ensure'\)/);
});

test("windows-stealth uses MonitorFromWindow + GetMonitorInfoW rcWork instead of SPI_GETWORKAREA (#67)", () => {
  const stealth = readFileSync(fileURLToPath(new URL("../windows-stealth.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(stealth, /SPI_GETWORKAREA|SystemParametersInfo/);
  assert.match(stealth, /MonitorFromWindow\(/);
  assert.match(stealth, /GetMonitorInfoW\(/);
  assert.match(stealth, /work = mi\.rcWork/);
  assert.match(stealth, /ResolveNoFocusRestoreRect\(/);
});

test("windows-stealth restores a maximized secondary-monitor window to its monitor rcWork without --focus (#67)", { skip: !windows }, () => {
  const stealth = readFileSync(fileURLToPath(new URL("../windows-stealth.ts", import.meta.url)), "utf8");
  const match = stealth.match(/Add-Type -TypeDefinition @'\r?\n([\s\S]*?)\r?\n'@/);
  assert.ok(match, "expected MaBrowserStealthWin32 C# block");
  const dir = mkdtempSync(join(tmpdir(), "ma-stealth-mon-"));
  try {
    const csPath = join(dir, "stealth.cs");
    const probeCs = `
public static class MaRectProbe {
  [System.Runtime.InteropServices.DllImport("user32.dll")]
  public static extern bool GetWindowRect(System.IntPtr hWnd, out MaBrowserStealthWin32.RECT rect);
  public static void UseSecondaryMonitor(int left, int top, int right, int bottom) {
    MaBrowserStealthWin32.GetWorkAreaOverride = delegate(System.IntPtr hWnd, out MaBrowserStealthWin32.RECT work) {
      work = new MaBrowserStealthWin32.RECT { Left = left, Top = top, Right = right, Bottom = bottom };
      return true;
    };
  }
}
`;
    writeFileSync(csPath, `${match[1]}\n${probeCs}`, "utf8");
    const outFile = join(dir, "rect.json");
    powershell(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition (Get-Content -Raw -Path ${psLiteral(csPath)})
$normal = New-Object MaBrowserStealthWin32+RECT
$normal.Left = 1100; $normal.Top = 60; $normal.Right = 1600; $normal.Bottom = 460
$secondary = New-Object MaBrowserStealthWin32+RECT
$secondary.Left = 1024; $secondary.Top = 0; $secondary.Right = 1824; $secondary.Bottom = 600
$resolvedMax = [MaBrowserStealthWin32]::ResolveNoFocusRestoreRect($normal, $true, $secondary)
if ($resolvedMax.Left -ne 1024 -or $resolvedMax.Right -ne 1824 -or $resolvedMax.Bottom -ne 600) {
  throw "ResolveNoFocusRestoreRect(max) mismatch: $($resolvedMax | ConvertTo-Json -Compress)"
}
$resolvedNormal = [MaBrowserStealthWin32]::ResolveNoFocusRestoreRect($normal, $false, $secondary)
if ($resolvedNormal.Left -ne 1100 -or $resolvedNormal.Right -ne 1600) {
  throw "ResolveNoFocusRestoreRect(normal) mismatch: $($resolvedNormal | ConvertTo-Json -Compress)"
}
[MaRectProbe]::UseSecondaryMonitor(1024, 0, 1824, 600)
$form = New-Object System.Windows.Forms.Form
$form.Text = 'ma-batch5-secondary-monitor-test'
$form.StartPosition = 'Manual'
$form.Bounds = New-Object System.Drawing.Rectangle(1100, 60, 500, 400)
$form.WindowState = 'Maximized'
$form.Show()
[System.Windows.Forms.Application]::DoEvents()
try {
  $hidden = [MaBrowserStealthWin32]::HideWindows([uint32]$PID, '*')
  if ($hidden -lt 1) { throw "expected HideWindows >= 1, got $hidden" }
  $shown = [MaBrowserStealthWin32]::ShowWindows([uint32]$PID, $false, '*')
  if ($shown[0] -lt 1) { throw "expected ShowWindows >= 1, got $($shown[0])" }
  if ($shown[1] -ne 0) { throw "expected focus=0 without --focus" }
  $rect = New-Object MaBrowserStealthWin32+RECT
  [void][MaRectProbe]::GetWindowRect($form.Handle, [ref]$rect)
  @{ Left = $rect.Left; Top = $rect.Top; Right = $rect.Right; Bottom = $rect.Bottom } | ConvertTo-Json -Compress | Set-Content -Path ${psLiteral(outFile)} -Encoding UTF8
} finally {
  [MaBrowserStealthWin32]::GetWorkAreaOverride = $null
  $form.Close()
  $form.Dispose()
}
`);
    const rect = JSON.parse(readFileSync(outFile, "utf8").replace(/^\uFEFF/, "")) as { Left: number; Top: number; Right: number; Bottom: number };
    assert.deepEqual(rect, { Left: 1024, Top: 0, Right: 1824, Bottom: 600 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
