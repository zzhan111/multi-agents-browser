#!/usr/bin/env node
// Batch 4 item 17: a daemon that starts at login before the desktop.
//   - without WAYLAND_DISPLAY/DISPLAY it says "图形会话还没起来" and keeps trying,
//     and does not blame a missing Chrome;
//   - once the variables reach the systemd user manager (faked here, so the real
//     one is neither read nor changed), it starts the browser without a restart;
//   - a browser that ends before its debugging port opens leaves its exit code
//     and last stderr lines in daemon.log.
// The unit itself is checked in e2e-b3-startup-logs.mjs. Nothing opens on the
// desktop: the browser is a wrapper that adds --headless=new and records its
// environment. Linux only.
// Usage: CHROMIUM=<chrome> [E2E_NO_DISPLAY_SECS=30] node scripts/e2e-b4-17-graphical-session.mjs [dist]
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { freePort, sleep } from "./lib/e2e-sessions-harness.mjs";

const dist = resolve(process.argv[2] ?? "dist");
const CHROMIUM = process.env.CHROMIUM ?? "/usr/lib/chromium/chromium";
const WAIT_SECS = Number(process.env.E2E_NO_DISPLAY_SECS ?? 30);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** An orange-tier daemon with its own home, a fake systemctl and a scripted browser. */
async function startDaemon(name, browserScript) {
  const home = mkdtempSync(join(tmpdir(), `ma-e2e-b4-17-${name}-`));
  mkdirSync(join(home, "browser"), { recursive: true });
  writeFileSync(join(home, "browser", "orange"), "");
  const script = (file, text) => { writeFileSync(join(home, file), `#!/bin/sh\n${text}\n`); chmodSync(join(home, file), 0o755); return join(home, file); };
  writeFileSync(join(home, "manager-env"), "LANG=C.UTF-8\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !["WAYLAND_DISPLAY", "DISPLAY", "MA_BROWSER_NO_LAUNCH", "MA_BROWSER_HEADLESS", "MA_BROWSER_DEFAULT_MODE", "BB_BROWSER_CDP_URL", "BB_BROWSER_CDP_URLS", "BB_SESSION_ID"].includes(k)));
  Object.assign(env, {
    BB_BROWSER_HOME: home,
    MA_BROWSER_EXECUTABLE: script("browser.sh", browserScript(home)),
    MA_BROWSER_SYSTEMCTL: script("systemctl", `echo "$*" >> ${home}/systemctl-calls\ncat ${home}/manager-env`),
  });
  const port = await freePort();
  const proc = spawn(process.execPath, [join(dist, "daemon.js"), "--port", String(port)], { env, stdio: "ignore" });
  const status = async () => {
    const { token } = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"));
    return (await fetch(`http://127.0.0.1:${port}/status`, { headers: { authorization: `Bearer ${token}` } })).json();
  };
  return {
    home, proc, status,
    log: () => { try { return readFileSync(join(home, "logs", "daemon.log"), "utf8"); } catch { return ""; } },
    cli: (args) => new Promise((r) => execFile(process.execPath, [join(dist, "cli.js"), ...args, "--json"], { env: { ...env, BB_SESSION_ID: "b4-17" }, timeout: 60_000 }, (_e, so) => r(JSON.parse(so)))),
    async stop() {
      const pidFile = join(home, "browser", "browser-pid");
      const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
      proc.kill();
      await new Promise((r) => (proc.exitCode !== null || proc.signalCode !== null ? r() : proc.once("exit", r)));
      if (pid && alive(pid)) {
        try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
        for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
        try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
      }
      await sleep(200);
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

async function lateDisplay() {
  const d = await startDaemon("late", (home) => `echo "WAYLAND_DISPLAY=$WAYLAND_DISPLAY DISPLAY=$DISPLAY" > ${home}/browser-env\nexec ${CHROMIUM} --headless=new "$@"`);
  try {
    const started = Date.now();
    let answer;
    while (Date.now() - started < WAIT_SECS * 1000) {
      await sleep(500);
      // What an agent is told meanwhile (asked once, near the start).
      if (!answer && Date.now() - started > 3000) answer = await d.cli(["mode", "status"]);
    }
    const before = d.log();
    assert.match(before, /图形会话还没起来/);
    assert.doesNotMatch(before, /没找到 Chrome|no Chrome/i, "a missing display is not a missing Chrome");
    const tries = readFileSync(join(d.home, "systemctl-calls"), "utf8").trim().split("\n");
    assert.ok(tries.length >= Math.min(4, Math.floor(WAIT_SECS / 4)), `it keeps trying (${tries.length} times)`);
    assert.ok(tries.every((t) => t === "--user show-environment"), "and only ever reads the user manager");
    assert.ok(!existsSync(join(d.home, "browser-env")), "no browser is started into nothing");
    assert.equal((await d.status()).cdpConnected, false);
    assert.equal(d.proc.exitCode, null, "the daemon stays up");

    writeFileSync(join(d.home, "manager-env"), "LANG=C.UTF-8\nWAYLAND_DISPLAY=wayland-e2e\nDISPLAY=:e2e\n");
    const imported = Date.now();
    while (!(await d.status()).cdpConnected) {
      assert.ok(Date.now() - imported < 40_000, `no browser 40 s after the variables arrived:\n${d.log()}`);
      await sleep(250);
    }
    const secs = ((Date.now() - imported) / 1000).toFixed(1);
    assert.equal(readFileSync(join(d.home, "browser-env"), "utf8").trim(), "WAYLAND_DISPLAY=wayland-e2e DISPLAY=:e2e", "the browser got the variables");
    const title = await d.cli(["open", "data:text/html,<title>up</title>"]);
    assert.equal(title.success, true, JSON.stringify(title));
    return `${WAIT_SECS}s without a display: ${tries.length} tries, "${/图形会话还没起来/.exec(before)[0]}" logged ${before.match(/图形会话还没起来/g).length}x; browser up ${secs}s after the variables arrived, daemon not restarted`;
  } finally {
    await d.stop();
  }
}

async function earlyExit() {
  const d = await startDaemon("exit", (home) => `echo run >> ${home}/runs\nfor i in 1 2 3; do echo "[1225/ERROR] line $i of the browser's last words" >&2; done\nexit 21`);
  // The display is there; the browser itself fails.
  writeFileSync(join(d.home, "manager-env"), "WAYLAND_DISPLAY=wayland-e2e\n");
  try {
    for (let i = 0; i < 80 && !/exit code 21/.test(d.log()); i++) await sleep(250);
    const log = d.log();
    assert.match(log, /exit code 21/, log);
    for (const i of [1, 2, 3]) assert.ok(log.includes(`line ${i} of the browser's last words`), log);
    for (let i = 0; i < 60 && readFileSync(join(d.home, "runs"), "utf8").trim().split("\n").length < 2; i++) await sleep(250);
    const runs = readFileSync(join(d.home, "runs"), "utf8").trim().split("\n").length;
    assert.ok(runs >= 2, "it is started again, with a pause, instead of waiting out a grace period");
    return `daemon.log has "exit code 21" and the last stderr lines; ${runs} starts so far`;
  } finally {
    await d.stop();
  }
}

if (process.platform !== "linux") {
  console.log("SKIP item 17: Linux only");
} else {
  // Independent daemons: run side by side, the first one mostly waits.
  const results = await Promise.allSettled([lateDisplay(), earlyExit()]);
  for (const [i, name] of ["no display at first, then WAYLAND_DISPLAY/DISPLAY arrive", "a browser that exits early leaves its reason in daemon.log"].entries()) {
    const r = results[i];
    if (r.status === "fulfilled") console.log(`  ${r.value}\nPASS item 17: ${name}`);
    else { console.error(`FAIL item 17: ${name}: ${r.reason?.stack ?? r.reason}`); process.exitCode = 1; }
  }
}
