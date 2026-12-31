#!/usr/bin/env node
// ma-guard: test-only — test or measurement tooling: it ends only the throwaway browsers, daemons and helpers it started itself (restart-guard.mjs)
// Windows CI headless smoke test (Batch 5 item 11, #69):
// Verifies startup, mobile viewport, screenshot, --body-file/--headers-file/stdin/quoting
// via bin/ma-browser.ps1 & bin/ma-browser.cmd, and bin/ma-browser LF line endings & symlinks.
// Usage: CHROMIUM=<chrome.exe> node scripts/windows-ci-smoke.mjs [dist]
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { freePort } from "./lib/e2e-sessions-harness.mjs";
import { seedNewProfileLocalState } from "../packages/shared/src/chrome-local-state.mjs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { windowsHide: true, ...options }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
    child.stdin?.end();
  });
}

function runCmdPipelineAsync(commandLine, { env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("cmd.exe", ["/d", "/s", "/c", `"${commandLine}"`], {
      env,
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`cmd.exe pipeline timed out: ${commandLine}`));
    }, 60_000);
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`cmd.exe exited ${code}: ${stderr || stdout}`));
    });
  });
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = resolve(process.argv[2] ?? join(REPO_ROOT, "dist"));
const CHROMIUM = process.env.CHROMIUM;
const SPECIAL_JSON = '{"q":"a&b|c>d e<f"}';
const isWindows = process.platform === "win32";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findGitBash() {
  for (const p of [
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    "bash.exe",
  ]) {
    try {
      execFileSync(p, ["-c", "exit 0"], { stdio: "ignore", timeout: 10_000 });
      return p;
    } catch {}
  }
  return null;
}

const psLiteral = (s) => `'${s.replace(/'/g, "''")}'`;

function cleanPs5Env(base = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(base)) {
    if (k.toLowerCase() !== "psmodulepath") out[k] = v;
  }
  const sysRoot = base.SystemRoot ?? base.SYSTEMROOT ?? "C:\\Windows";
  out.PSModulePath = `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\Modules`;
  return out;
}

async function runPsAsync(script, { env, cwd } = {}) {
  const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'\n${script}`, "utf16le").toString("base64");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { env: cleanPs5Env(env ?? process.env), cwd, encoding: "utf8", timeout: 60_000 },
  );
  return stdout;
}

console.log("=== Windows CI headless smoke (#69)");

// 1. Launcher line endings & symlink verification (Git Bash + .ps1 + .cmd)
const shRaw = readFileSync(join(REPO_ROOT, "bin/ma-browser"));
assert.equal(shRaw.includes(0x0d), false, "bin/ma-browser must use LF only (no CR)");
const psRaw = readFileSync(join(REPO_ROOT, "bin/ma-browser.ps1"));
assert.deepEqual([...psRaw.subarray(0, 3)], [0xef, 0xbb, 0xbf], "bin/ma-browser.ps1 must have UTF-8 BOM");
assert.equal(psRaw.includes(0x0d), false, "bin/ma-browser.ps1 must use LF only (no CR)");

if (isWindows) {
  const cmdVer = execFileSync("cmd.exe", ["/c", join(REPO_ROOT, "bin/ma-browser.cmd"), "--version"], { encoding: "utf8" }).trim();
  assert.match(cmdVer, /^\d+\.\d+\.\d+/, `ma-browser.cmd --version: ${cmdVer}`);
  const psVer = (await runPsAsync(`& ${psLiteral(join(REPO_ROOT, "bin/ma-browser.ps1"))} --version`)).trim();
  assert.match(psVer, /^\d+\.\d+\.\d+/, `ma-browser.ps1 --version: ${psVer}`);

  const bash = findGitBash();
  assert.ok(bash, "Git Bash must be available on Windows runner");
  const shBinPosix = join(REPO_ROOT, "bin/ma-browser").replace(/\\/g, "/");
  const bashVer = execFileSync(bash, ["-c", `"${shBinPosix}" --version`], { encoding: "utf8" }).trim();
  assert.match(bashVer, /^\d+\.\d+\.\d+/, `Git Bash bin/ma-browser --version: ${bashVer}`);

  // Test 1-level & multi-level symlinks in directories with spaces if symlinks are permitted on this runner.
  const symDir = mkdtempSync(join(tmpdir(), "ma win sym "));
  try {
    const d1 = join(symDir, "link one");
    const d2 = join(symDir, "link two");
    mkdirSync(d1);
    mkdirSync(d2);
    const l1 = join(d1, "ma-browser");
    const l2 = join(d2, "ma-browser-chain");
    let symlinkCreated = false;
    try {
      symlinkSync(join(REPO_ROOT, "bin/ma-browser"), l1, "file");
      symlinkSync(relative(d2, l1), l2, "file");
      symlinkCreated = true;
    } catch (e) {
      console.log(`  Note: native Windows symlink skipped (${e.code ?? e.message}); testing Git Bash symlink if available`);
    }
    if (symlinkCreated) {
      for (const link of [l1, l2]) {
        const p = link.replace(/\\/g, "/");
        const v = execFileSync(bash, ["-c", `"${p}" --version`], { encoding: "utf8" }).trim();
        assert.match(v, /^\d+\.\d+\.\d+/, `symlink ${link} --version: ${v}`);
      }
      console.log("  ok: bin/ma-browser 1-level & multi-level symlinks (with spaces) passed in Git Bash");
    }
  } finally {
    rmSync(symDir, { recursive: true, force: true });
  }
}

assert.ok(CHROMIUM && existsSync(CHROMIUM), `CHROMIUM env must point to Chrome executable (got: ${CHROMIUM})`);

// 2. Loopback fixture server
const echoBodies = [];
const site = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/echo") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      echoBodies.push({ rawBody, xSpecial: req.headers["x-special"] ?? "" });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ rawBody, xSpecial: req.headers["x-special"] ?? "" }));
    });
    return;
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end(`<!doctype html><html><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>win-smoke</title></head>
    <body style="margin:0;background:#1e40af;color:#fff;font:20px sans-serif">
      <h1>Windows CI Smoke</h1>
      <button id="ok">OK</button>
    </body></html>`);
});
await new Promise((r) => site.listen(0, "127.0.0.1", r));
const sitePort = site.address().port;
const origin = `http://127.0.0.1:${sitePort}`;

const workHome = mkdtempSync(join(tmpdir(), "ma-win-smoke-"));
const profileDir = join(workHome, "chrome-profile");
const scratchCwd = join(workHome, "cwd");
// A fresh profile makes Chrome try a blank-password logon (event 4625); the seed turns that off.
seedNewProfileLocalState(profileDir);
mkdirSync(scratchCwd, { recursive: true });

const cdpPort = await freePort();
const chromeProc = spawn(
  CHROMIUM,
  [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profileDir}`,
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--window-size=900,700",
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);

let daemonProc;
try {
  // Wait for Chrome CDP
  let cdpReady = false;
  for (let i = 0; i < 100; i++) {
    const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).catch(() => null);
    if (r?.ok) { cdpReady = true; break; }
    await sleep(150);
  }
  assert.ok(cdpReady, "headless Chrome CDP became reachable");

  // Start isolated daemon
  const daemonEnv = {
    ...process.env,
    BB_BROWSER_HOME: workHome,
    MA_BROWSER_NATIVE_HEADLESS: "1",
  };
  const daemonPort = await freePort();
  daemonProc = spawn(
    process.execPath,
    [join(DIST, "daemon.js"), "--port", String(daemonPort), "--cdp-port", String(cdpPort), "--strict-cdp"],
    { env: daemonEnv, stdio: ["ignore", "pipe", "pipe"] },
  );

  let daemonReady = false;
  for (let i = 0; i < 100; i++) {
    const dj = join(workHome, "daemon.json");
    if (existsSync(dj)) {
      const info = JSON.parse(readFileSync(dj, "utf8"));
      const r = await fetch(`http://${info.host}:${info.port}/status`, {
        headers: { Authorization: `Bearer ${info.token}` },
      }).catch(() => null);
      if (r?.ok && (await r.json()).cdpConnected) {
        daemonReady = true;
        break;
      }
    }
    await sleep(150);
  }
  assert.ok(daemonReady, "daemon connected to headless Chrome");

  const cliEnv = {
    ...process.env,
    BB_BROWSER_HOME: workHome,
    MA_BROWSER_CONNECT_ONLY: "1",
    BB_SESSION_ID: "win-ci-smoke",
  };
  const runNodeCli = async (args) => {
    const { stdout } = await execFileAsync(process.execPath, [join(DIST, "cli.js"), ...args, "--json"], {
      env: cliEnv,
      cwd: scratchCwd,
      encoding: "utf8",
      timeout: 60_000,
    });
    return JSON.parse(stdout);
  };

  // 3. Startup & status
  const statusRaw = await runNodeCli(["status"]);
  const status = statusRaw.data ?? statusRaw;
  assert.equal(status.running, true, JSON.stringify(statusRaw));
  assert.equal(status.cdpConnected, true, JSON.stringify(statusRaw));
  console.log("  ok: startup & status");

  // 4. Mobile viewport
  const opened = await runNodeCli(["open", `${origin}/mobile`, "--viewport", "390x844", "--dpr", "3", "--mobile", "--touch"]);
  assert.equal(opened.success, true);
  const tab = opened.data.tab;
  const vp = await runNodeCli(["viewport", "status", "--tab", tab]);
  assert.equal(vp.data.viewport.emulated, true);
  assert.equal(vp.data.viewport.width, 390);
  assert.equal(vp.data.viewport.dpr, 3);
  assert.equal(vp.data.viewport.page.innerWidth, 390);
  console.log("  ok: viewport 390x844 dpr=3 mobile=true touch=true");

  // 5. Screenshot
  const shotPath = join(workHome, "win-smoke.png");
  const shot = await runNodeCli(["screenshot", shotPath, "--tab", tab]);
  assert.equal(shot.success, true);
  const png = readFileSync(shotPath);
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "valid PNG header");
  assert.ok(png.length > 500, `non-empty PNG (${png.length} bytes)`);
  console.log(`  ok: screenshot (${png.length} bytes)`);

  // 6. --body-file / --headers-file / stdin / .ps1 / .cmd quoting with metacharacters (#63)
  const bodyFile = join(workHome, "body.json");
  const headersFile = join(workHome, "headers.json");
  writeFileSync(bodyFile, `\uFEFF${SPECIAL_JSON}`, "utf8");
  writeFileSync(headersFile, `\uFEFF{"Content-Type":"application/json","X-Special":"a&b|c>d e<f"}`, "utf8");
  const cwdBefore = readdirSync(scratchCwd).sort();

  if (isWindows) {
    const cmdBin = join(REPO_ROOT, "bin/ma-browser.cmd");
    const psBin = join(REPO_ROOT, "bin/ma-browser.ps1");

    // 6a. cmd.exe with --body-file and --headers-file
    const rCmdFile = JSON.parse((await execFileAsync(
      "cmd.exe",
      ["/c", cmdBin, "fetch", "/echo", "--method", "POST", "--body-file", bodyFile, "--headers-file", headersFile, "--tab", tab, "--json"],
      { env: cliEnv, cwd: scratchCwd, encoding: "utf8", timeout: 60_000 },
    )).stdout);
    assert.equal(rCmdFile.rawBody, SPECIAL_JSON, JSON.stringify(rCmdFile));
    assert.equal(echoBodies.at(-1)?.rawBody, SPECIAL_JSON);
    assert.equal(echoBodies.at(-1)?.xSpecial, "a&b|c>d e<f");

    // 6b. PowerShell bin/ma-browser.ps1 direct --body with metacharacters
    const rPsDirect = JSON.parse(await runPsAsync(
      `& ${psLiteral(psBin)} fetch /echo --method POST --body '{"q":"a&b|c>d e<f"}' --headers-file ${psLiteral(headersFile)} --tab ${psLiteral(tab)} --json`,
      { env: cliEnv, cwd: scratchCwd },
    ));
    assert.equal(rPsDirect.rawBody, SPECIAL_JSON, JSON.stringify(rPsDirect));
    assert.equal(echoBodies.at(-1)?.rawBody, SPECIAL_JSON);

    // 6c. PowerShell pipeline into --body-file - (PowerShell writes piped strings as lines)
    const rPsPipe = JSON.parse(await runPsAsync(
      `'{"q":"a&b|c>d e<f"}' | & ${psLiteral(psBin)} fetch /echo --method POST --body-file - --headers-file ${psLiteral(headersFile)} --tab ${psLiteral(tab)} --json`,
      { env: cliEnv, cwd: scratchCwd },
    ));
    assert.equal(rPsPipe.rawBody.trim(), SPECIAL_JSON, JSON.stringify(rPsPipe));
    assert.equal(echoBodies.at(-1)?.rawBody.trim(), SPECIAL_JSON);

    // 6d. cmd.exe stdin pipe into --body-file -
    const rCmdPipe = JSON.parse(await runCmdPipelineAsync(
      `type "${bodyFile}" | "${cmdBin}" fetch /echo --method POST --body-file - --headers-file "${headersFile}" --tab ${tab} --json`,
      { env: cliEnv, cwd: scratchCwd },
    ));
    assert.equal(rCmdPipe.rawBody, SPECIAL_JSON, JSON.stringify(rCmdPipe));
    assert.equal(echoBodies.at(-1)?.rawBody, SPECIAL_JSON);

    // Verify no stray redirected files created in scratchCwd (e.g. file named "e" or "d")
    assert.deepEqual(readdirSync(scratchCwd).sort(), cwdBefore, "no stray redirected files in cwd");
    console.log("  ok: cmd.exe --body-file, PowerShell .ps1 --body, PowerShell pipe stdin, cmd.exe pipe stdin (0 stray files)");
  } else {
    // Allow running smoke script on Linux too for local validation.
    const rFile = await runNodeCli(["fetch", "/echo", "--method", "POST", "--body-file", bodyFile, "--headers-file", headersFile, "--tab", tab]);
    assert.equal(rFile.rawBody, SPECIAL_JSON, JSON.stringify(rFile));
    assert.equal(echoBodies.at(-1)?.rawBody, SPECIAL_JSON);
    console.log("  ok: --body-file / --headers-file (non-Windows mode)");
  }

  await runNodeCli(["tab", "close", "--id", tab]);
  console.log("=== Windows CI headless smoke: ALL PASSED");
} finally {
  if (daemonProc && daemonProc.exitCode === null) {
    daemonProc.kill();
    await Promise.race([new Promise((r) => daemonProc.once("exit", r)), sleep(3000)]);
  }
  if (chromeProc.exitCode === null) {
    chromeProc.kill();
    await Promise.race([new Promise((r) => chromeProc.once("exit", r)), sleep(3000)]);
  }
  site.close();
  site.closeAllConnections();
  rmSync(workHome, { recursive: true, force: true });
}
