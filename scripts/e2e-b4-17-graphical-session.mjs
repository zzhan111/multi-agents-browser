#!/usr/bin/env node
// Batch 4 item 17: a daemon that starts at login before the desktop.
//   - without WAYLAND_DISPLAY/DISPLAY it says "图形会话还没起来" and keeps trying,
//     and does not blame a missing Chrome;
//   - once the variables reach the systemd user manager (faked here, so the real
//     one is neither read nor changed), it starts the browser without a restart;
//   - a browser that ends before its debugging port opens leaves its exit code
//     and last stderr lines in daemon.log (batch 6 item 4: real Chromium on a
//     display that does not exist), and every launch logs its full command line;
//   - a running browser's end is logged with its exit code or signal, and says
//     whether the daemon closed it; its crash reports stay in its own directory.
// The unit itself is checked in e2e-b3-startup-logs.mjs. Nothing opens on the
// desktop: the browser is a wrapper that adds --headless=new and records its
// environment. Linux only.
// Usage: CHROMIUM=<chrome> [E2E_NO_DISPLAY_SECS=30] node scripts/e2e-b4-17-graphical-session.mjs [dist]
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { freePort, ownGroup, sleep } from "./lib/e2e-sessions-harness.mjs";
import { useOwnNamespaces } from "./lib/own-namespaces.mjs";

await useOwnNamespaces();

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
    // Its own port for the orange tier, never 19901.
    MA_BROWSER_ORANGE_PORT: String(await freePort()),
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
      // Only this run's browser group: every member names this run's home (ownGroup).
      if (pid && alive(pid) && ownGroup(pid, home)) {
        try { process.kill(-pid, "SIGTERM"); } catch { /* gone */ }
        for (let i = 0; i < 50 && alive(pid); i++) await sleep(100);
        if (ownGroup(pid, home)) try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
      } else if (pid && alive(pid)) console.log(`  browser-pid ${pid} is not this run's browser group (${home}); not signalled`);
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

/** A private display number (100-999) with no X server: real Chromium fails on it. */
function deadDisplay() {
  for (;;) {
    const n = 100 + Math.floor(Math.random() * 900);
    if (!existsSync(`/tmp/.X${n}-lock`) && !existsSync(`/tmp/.X11-unix/X${n}`)) return `:${n}`;
  }
}

async function earlyExit() {
  const d = await startDaemon("exit", (home) => `echo run >> ${home}/runs\nexec ${CHROMIUM} --ozone-platform=x11 "$@"`);
  // The variables are there, but no X server answers on that display.
  const display = deadDisplay();
  writeFileSync(join(d.home, "manager-env"), `DISPLAY=${display}\n`);
  try {
    for (let i = 0; i < 120 && !/exit code \d+/.test(d.log()); i++) await sleep(250);
    const log = d.log();
    const exit = /exit code (\d+)/.exec(log);
    assert.ok(exit && exit[1] !== "0", log);
    assert.match(log, /Missing X server|cannot open display/i, "the browser's own last words");
    const started = /started managed browser pid \d+: (.*)/.exec(log);
    assert.ok(started, `the full command line is logged:\n${log}`);
    for (const arg of [join(d.home, "browser.sh"), "--remote-debugging-port=", `--user-data-dir=${join(d.home, "browser", "profile")}`, "--no-first-run"]) assert.ok(started[1].includes(arg), `${arg} in ${started[1]}`);
    for (let i = 0; i < 60 && readFileSync(join(d.home, "runs"), "utf8").trim().split("\n").length < 2; i++) await sleep(250);
    const runs = readFileSync(join(d.home, "runs"), "utf8").trim().split("\n").length;
    assert.ok(runs >= 2, "it is started again, with a pause, instead of waiting out a grace period");
    return `DISPLAY=${display}: daemon.log has "exit code ${exit[1]}", Chromium's "${/Missing X server[^\n]*|cannot open display[^\n]*/i.exec(log)[0].slice(0, 60)}" and the command line; ${runs} starts so far`;
  } finally {
    await d.stop();
  }
}

async function runningExit() {
  // The browser runs with a HOME of its own, so a report that ignored CHROME_CONFIG_HOME would land in <fake home>/.config.
  const d = await startDaemon("ends", (home) => `echo "CHROME_CONFIG_HOME=$CHROME_CONFIG_HOME" > ${home}/browser-env\nexport HOME=${home}/user XDG_CONFIG_HOME=${home}/user/.config\nexec ${CHROMIUM} --headless=new "$@"`);
  writeFileSync(join(d.home, "manager-env"), "WAYLAND_DISPLAY=wayland-e2e\n");
  const connected = async (what, notPid = 0) => {
    for (let i = 0; i < 160 && (pid() === notPid || !(await d.status().catch(() => ({}))).cdpConnected); i++) await sleep(250);
    assert.equal((await d.status()).cdpConnected, true, `${what}:\n${d.log()}`);
  };
  const ended = async (count) => {
    for (let i = 0; i < 80 && (d.log().match(/managed browser pid \d+ ended/g) ?? []).length < count; i++) await sleep(250);
    const lines = d.log().match(/managed browser pid \d+ ended[^\n]*/g) ?? [];
    assert.ok(lines.length >= count, d.log());
    return lines[count - 1];
  };
  const pid = () => { try { return Number(readFileSync(join(d.home, "browser", "browser-pid"), "utf8")); } catch { return 0; } };
  try {
    await connected("first start");
    const own = join(d.home, "browser", "chrome-config");
    assert.equal(readFileSync(join(d.home, "browser-env"), "utf8").trim(), `CHROME_CONFIG_HOME=${own}`);
    const first = pid();
    process.kill(first, "SIGTERM");
    const killed = await ended(1);
    // Chromium handles SIGTERM itself and exits with code 0; the log says what happened.
    assert.match(killed, new RegExp(`pid ${first} ended \\((?:exit code \\d+|signal SIGTERM)\\); not closed by the daemon`), killed);
    await connected("started again after SIGTERM", first);

    const second = pid();
    // The daemon closes its browser and starts it again (the wrapper keeps the new one headless too).
    const switched = await d.cli(["mode", "headed"]);
    assert.equal(switched.restarted, true, JSON.stringify(switched));
    const closed = await ended(2);
    assert.match(closed, new RegExp(`pid ${second} ended \\((?:exit code \\d+|signal \\w+)\\); closed by the daemon \\(Browser\\.close\\)`), closed);
    await connected("started again after the mode switch", second);
    // Last, since headless Chromium ends on it. A renderer crash: its report goes to the browser's own directory, not ~/.config/chromium.
    const port = Number(readFileSync(join(d.home, "browser", "cdp-port"), "utf8"));
    await fetch(`http://127.0.0.1:${port}/json/new?chrome://crash`, { method: "PUT" }).catch(() => {});
    // Each build picks its own subdirectory (Chromium: chromium), so look in all of them.
    const reports = () => (existsSync(own) ? readdirSync(own) : []).find((dir) => existsSync(join(own, dir, "Crash Reports")));
    for (let i = 0; i < 40 && !reports(); i++) await sleep(250);
    const userConfig = join(d.home, "user", ".config");
    const tree = (dir, depth = 3, pre = "") => !existsSync(dir) ? [`${pre}(missing)`] : readdirSync(dir, { withFileTypes: true })
      .flatMap((e) => [pre + e.name + (e.isDirectory() ? "/" : ""), ...(e.isDirectory() && depth > 1 ? tree(join(dir, e.name), depth - 1, pre + "  ") : [])]);
    console.log(`  chrome-config/:\n${tree(own).map((l) => "    " + l).join("\n")}\n  fake ~/.config:\n${tree(userConfig).map((l) => "    " + l).join("\n")}`);
    assert.ok(reports(), `crash reports in the browser's own directory: ${own}`);
    const leaked = (existsSync(userConfig) ? readdirSync(userConfig) : []).filter((dir) => existsSync(join(userConfig, dir, "Crash Reports")));
    assert.deepEqual(leaked, [], "no crash reports under ~/.config");

    return `crash report under ${own.replace(d.home, "$BB_BROWSER_HOME")}/${reports()}; "${killed}"; "${closed}"`;
  } finally {
    await d.stop();
  }
}

if (process.platform !== "linux") {
  console.log("SKIP item 17: Linux only");
} else {
  // Independent daemons: run side by side, the first one mostly waits.
  // runningExit runs after the others: one test browser at a time.
  const results = await Promise.allSettled([lateDisplay(), earlyExit()]);
  results.push(...(await Promise.allSettled([runningExit()])));
  for (const [i, name] of ["no display at first, then WAYLAND_DISPLAY/DISPLAY arrive", "a browser that exits early leaves its reason and command line in daemon.log", "a running browser's end says how and who; its crash reports stay its own"].entries()) {
    const r = results[i];
    if (r.status === "fulfilled") console.log(`  ${r.value}\nPASS item 17: ${name}`);
    else { console.error(`FAIL item 17: ${name}: ${r.reason?.stack ?? r.reason}`); process.exitCode = 1; }
  }
}
